-- ============================================================================
-- 069_product_cleanup.sql
--
-- Backs the Stock → Clean-up screen (decision 2026-12-01):
--   * product_rename(old, new)   — renames a product everywhere. Product names
--     are the key (046) with ON UPDATE CASCADE, so every line, stock record
--     and adjustment follows.
--   * product_merge(keep, dups)  — folds look-alike products into one: every
--     line / movement / adjustment is moved to `keep`; opening stock for the
--     same entity + financial year is added together (rate = qty-weighted);
--     the duplicate products are then removed.
--   Lines with no product are fixed from the screen with ordinary updates.
--
-- Also: the period lock (066) now ignores a change that only touches
-- product_name, so renames and merges work on locked months. Amounts, dates
-- and quantities on locked records stay locked.
--
-- Master/admin only. Safe to re-run.
-- ============================================================================

CREATE OR REPLACE FUNCTION is_master_or_admin() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM profiles WHERE id = auth.uid() AND role IN ('master','admin') AND COALESCE(is_active, true))
$$;

-- ── period lock: allow product-name-only changes ───────────────────────────
CREATE OR REPLACE FUNCTION trg_period_lock()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  date_col text := TG_ARGV[0];
  i int;
  rec jsonb;
  o jsonb; n jsonb; k text;
  v_date date; v_ent uuid; v_lock date; v_name text;
  free_cols text[] := ARRAY['paid_amount','outstanding_amount','settled_amount','updated_at','updated_by','status','product_name'];
  only_free boolean := true;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    o := to_jsonb(OLD); n := to_jsonb(NEW);
    FOR k IN SELECT jsonb_object_keys(n) LOOP
      IF (o -> k) IS DISTINCT FROM (n -> k) AND NOT (k = ANY(free_cols)) THEN only_free := false; END IF;
    END LOOP;
    IF (n ->> 'status') IS DISTINCT FROM (o ->> 'status')
       AND ('cancelled' IN (COALESCE(n ->> 'status',''), COALESCE(o ->> 'status','')) OR (n ->> 'status') = 'draft') THEN
      only_free := false;
    END IF;
    IF only_free THEN RETURN NEW; END IF;
  END IF;

  FOREACH rec IN ARRAY (CASE TG_OP
      WHEN 'INSERT' THEN ARRAY[to_jsonb(NEW)]
      WHEN 'DELETE' THEN ARRAY[to_jsonb(OLD)]
      ELSE ARRAY[to_jsonb(OLD), to_jsonb(NEW)] END) LOOP
    v_date := NULLIF(rec ->> date_col, '')::date;
    CONTINUE WHEN v_date IS NULL;
    FOR i IN 1 .. TG_NARGS - 1 LOOP
      v_ent := NULLIF(rec ->> TG_ARGV[i], '')::uuid;
      CONTINUE WHEN v_ent IS NULL;
      SELECT books_locked_until, COALESCE(short_name, name) INTO v_lock, v_name FROM entities WHERE id = v_ent;
      IF v_lock IS NOT NULL AND v_date <= v_lock THEN
        RAISE EXCEPTION 'Books for % are locked up to %. This % is dated %. Ask an admin to move the lock date (Settings → Period Lock).',
          v_name, to_char(v_lock, 'DD Mon YYYY'),
          CASE TG_TABLE_NAME WHEN 'invoices' THEN 'invoice' WHEN 'credit_debit_notes' THEN 'credit/debit note'
            WHEN 'expenses' THEN 'expense' WHEN 'party_payments' THEN 'party payment' WHEN 'invoice_payments' THEN 'invoice payment'
            WHEN 'entity_payments' THEN 'payment' WHEN 'invoice_setoffs' THEN 'journal entry' WHEN 'tds_tcs_entries' THEN 'TDS/TCS entry'
            WHEN 'stock_adjustments' THEN 'stock adjustment' ELSE TG_TABLE_NAME END,
          to_char(v_date, 'DD Mon YYYY')
          USING ERRCODE = 'check_violation';
      END IF;
    END LOOP;
  END LOOP;
  RETURN COALESCE(NEW, OLD);
END $$;

CREATE OR REPLACE FUNCTION trg_period_lock_invoice_lines()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_inv uuid := COALESCE((to_jsonb(NEW) ->> 'invoice_id'), (to_jsonb(OLD) ->> 'invoice_id'))::uuid;
        v_date date; v_lock date; v_name text; e uuid;
BEGIN
  IF TG_OP = 'UPDATE' AND (to_jsonb(OLD) - 'product_name') = (to_jsonb(NEW) - 'product_name') THEN
    RETURN NEW;   -- product rename / merge / fill-in only
  END IF;
  SELECT invoice_date INTO v_date FROM invoices WHERE id = v_inv;
  IF v_date IS NULL THEN RETURN COALESCE(NEW, OLD); END IF;
  FOR e IN SELECT unnest(ARRAY[seller_entity_id, buyer_entity_id]) FROM invoices WHERE id = v_inv LOOP
    SELECT books_locked_until, COALESCE(short_name, name) INTO v_lock, v_name FROM entities WHERE id = e;
    IF v_lock IS NOT NULL AND v_date <= v_lock THEN
      RAISE EXCEPTION 'Books for % are locked up to %. This invoice is dated %.', v_name, to_char(v_lock,'DD Mon YYYY'), to_char(v_date,'DD Mon YYYY')
        USING ERRCODE = 'check_violation';
    END IF;
  END LOOP;
  RETURN COALESCE(NEW, OLD);
END $$;

-- ── rename ─────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION product_rename(p_old text, p_new text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_new text := btrim(regexp_replace(COALESCE(p_new,''), '\s+', ' ', 'g'));
BEGIN
  IF NOT is_master_or_admin() THEN RAISE EXCEPTION 'Only master or admin users can rename products.'; END IF;
  IF v_new = '' THEN RAISE EXCEPTION 'New name is empty.'; END IF;
  IF NOT EXISTS (SELECT 1 FROM products WHERE name = p_old) THEN RAISE EXCEPTION 'Product "%" not found.', p_old; END IF;
  IF EXISTS (SELECT 1 FROM products WHERE lower(name) = lower(v_new) AND name <> p_old) THEN
    RAISE EXCEPTION 'A product called "%" already exists. Use Merge to combine them.', v_new;
  END IF;
  UPDATE products SET name = v_new WHERE name = p_old;   -- cascades to every table using the name
  RETURN jsonb_build_object('old', p_old, 'new', v_new);
END $$;

-- ── merge ──────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION product_merge(p_keep text, p_dups text[]) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE d text; t text; n int; moved jsonb := '{}'::jsonb; total int;
BEGIN
  IF NOT is_master_or_admin() THEN RAISE EXCEPTION 'Only master or admin users can merge products.'; END IF;
  IF NOT EXISTS (SELECT 1 FROM products WHERE name = p_keep) THEN RAISE EXCEPTION 'Product "%" not found.', p_keep; END IF;

  FOREACH d IN ARRAY p_dups LOOP
    CONTINUE WHEN d IS NULL OR d = p_keep;
    IF NOT EXISTS (SELECT 1 FROM products WHERE name = d) THEN RAISE EXCEPTION 'Product "%" not found.', d; END IF;
    total := 0;

    FOREACH t IN ARRAY ARRAY['invoice_lines','proforma_invoice_lines','purchase_order_lines','credit_debit_note_lines',
                             'stock_movements','leg_stock_items','stock_adjustments'] LOOP
      IF to_regclass('public.' || t) IS NOT NULL THEN
        EXECUTE format('UPDATE %I SET product_name = $1 WHERE product_name = $2', t) USING p_keep, d;
        GET DIAGNOSTICS n = ROW_COUNT; total := total + n;
      END IF;
    END LOOP;

    -- opening stock: same entity + FY → add into the keeper's row
    UPDATE stock_opening_balance k SET
      rate = CASE WHEN COALESCE(k.qty,0) + COALESCE(s.qty,0) = 0 THEN k.rate
                  ELSE round((COALESCE(k.qty,0)*COALESCE(k.rate,0) + COALESCE(s.qty,0)*COALESCE(s.rate,0)) / (COALESCE(k.qty,0) + COALESCE(s.qty,0)), 2) END,
      qty  = COALESCE(k.qty,0) + COALESCE(s.qty,0)
    FROM stock_opening_balance s
    WHERE s.product_name = d AND k.product_name = p_keep
      AND k.entity_id = s.entity_id AND k.financial_year_id IS NOT DISTINCT FROM s.financial_year_id;
    DELETE FROM stock_opening_balance s
    WHERE s.product_name = d AND EXISTS (
      SELECT 1 FROM stock_opening_balance k WHERE k.product_name = p_keep
        AND k.entity_id = s.entity_id AND k.financial_year_id IS NOT DISTINCT FROM s.financial_year_id);
    UPDATE stock_opening_balance SET product_name = p_keep WHERE product_name = d;
    GET DIAGNOSTICS n = ROW_COUNT; total := total + n;

    DELETE FROM products WHERE name = d;
    moved := moved || jsonb_build_object(d, total);
  END LOOP;
  RETURN jsonb_build_object('kept', p_keep, 'merged', moved);
END $$;

REVOKE ALL ON FUNCTION product_rename(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION product_merge(text, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION product_rename(text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION product_merge(text, text[]) TO authenticated;

NOTIFY pgrst, 'reload schema';
