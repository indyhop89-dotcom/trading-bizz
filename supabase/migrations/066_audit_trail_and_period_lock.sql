-- ============================================================================
-- 066_audit_trail_and_period_lock.sql
--
-- PART A — Edit history
--   audit_log has existed since 001 but nothing wrote to it. A trigger now
--   records every insert / update / delete on the money tables:
--   who, when, which record, and for updates only the fields that changed
--   ({"field": {"old": .., "new": ..}}).
--
-- PART B — Period lock
--   entities.books_locked_until (date). When set, nothing dated on or before
--   it can be added, edited or deleted for that entity. Moving the date back
--   (Settings → Period Lock, master/admin only) reopens the period.
--   Payment-driven fields (paid/outstanding/settled amounts, and status
--   changes other than cancelling) are still allowed, so a payment made today
--   against an old bill keeps working.
--
-- Both use to_jsonb(row)->>'column', so a column missing on the live DB is
-- just skipped instead of failing. Safe to re-run. No data changed.
-- ============================================================================

-- ── PART A ─────────────────────────────────────────────────────────────────
ALTER TABLE audit_log ALTER COLUMN user_id DROP NOT NULL;  -- system/trigger writes have no user

CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log (created_at DESC);

CREATE OR REPLACE FUNCTION trg_audit_row()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  o jsonb := CASE WHEN TG_OP IN ('UPDATE','DELETE') THEN to_jsonb(OLD) END;
  n jsonb := CASE WHEN TG_OP IN ('INSERT','UPDATE') THEN to_jsonb(NEW) END;
  r jsonb := COALESCE(n, o);
  diff jsonb := '{}'::jsonb;
  k text;
  v_action text := lower(TG_OP);
  v_entity uuid;
  v_no text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    FOR k IN SELECT jsonb_object_keys(n) LOOP
      IF k IN ('updated_at') THEN CONTINUE; END IF;
      IF (o -> k) IS DISTINCT FROM (n -> k) THEN
        diff := diff || jsonb_build_object(k, jsonb_build_object('old', o -> k, 'new', n -> k));
      END IF;
    END LOOP;
    IF diff = '{}'::jsonb THEN RETURN NULL; END IF;
    -- a soft delete reads better as "delete" in the history
    IF (n ->> 'is_deleted') = 'true' AND COALESCE(o ->> 'is_deleted', 'false') = 'false' THEN v_action := 'delete'; END IF;
  ELSIF TG_OP = 'INSERT' THEN
    diff := n;
  ELSE
    diff := o;
  END IF;

  v_entity := COALESCE(r ->> 'entity_id', r ->> 'seller_entity_id', r ->> 'from_entity_id',
                       r ->> 'issuer_entity_id', r ->> 'deducted_by_entity_id')::uuid;
  v_no := COALESCE(r ->> 'invoice_no', r ->> 'vendor_invoice_no', r ->> 'expense_no', r ->> 'note_no',
                   r ->> 'pi_no', r ->> 'po_no', r ->> 'reference', r ->> 'payment_ref', r ->> 'name');

  -- History must never block a real save: unknown user → NULL, any failure → warning only.
  BEGIN
    INSERT INTO audit_log (entity_id, user_id, action, table_name, record_id, record_no, changes)
    VALUES ((SELECT id FROM entities WHERE id = v_entity),
            (SELECT id FROM profiles WHERE id = auth.uid()),
            v_action, TG_TABLE_NAME, (r ->> 'id')::uuid, v_no, diff);
  EXCEPTION WHEN others THEN
    RAISE WARNING 'audit_log write skipped for %.%: %', TG_TABLE_NAME, r ->> 'id', SQLERRM;
  END;
  RETURN NULL;
END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'invoices','invoice_lines','proforma_invoices','purchase_orders',
    'credit_debit_notes','expenses','party_payments','invoice_payments',
    'entity_payments','invoice_setoffs','tds_tcs_entries','stock_adjustments',
    'bill_discounting_events','bill_discounting_repayments','entities','parties'
  ] LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      EXECUTE format('DROP TRIGGER IF EXISTS audit_row ON %I', t);
      EXECUTE format('CREATE TRIGGER audit_row AFTER INSERT OR UPDATE OR DELETE ON %I
                      FOR EACH ROW EXECUTE FUNCTION trg_audit_row()', t);
    END IF;
  END LOOP;
END $$;

-- Who can read history: super admins see all; others see rows for entities
-- they have a grant on, plus their own changes.
DROP POLICY IF EXISTS "audit_select" ON audit_log;
CREATE POLICY "audit_select" ON audit_log FOR SELECT USING (
  is_super_admin() OR user_id = auth.uid() OR (entity_id IS NOT NULL AND has_entity_grant(entity_id))
);
-- Inserts come only from the trigger (SECURITY DEFINER). Nobody edits history.
DROP POLICY IF EXISTS "audit_insert" ON audit_log;

-- ── PART B ─────────────────────────────────────────────────────────────────
ALTER TABLE entities ADD COLUMN IF NOT EXISTS books_locked_until date;

-- TG_ARGV[0] = date column, TG_ARGV[1..] = entity columns to check
CREATE OR REPLACE FUNCTION trg_period_lock()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  date_col text := TG_ARGV[0];
  i int;
  rec jsonb;
  o jsonb; n jsonb; k text;
  v_date date; v_ent uuid; v_lock date; v_name text;
  -- fields that payments/settlement may still update on a locked record
  free_cols text[] := ARRAY['paid_amount','outstanding_amount','settled_amount','updated_at','updated_by','status'];
  only_free boolean := true;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    o := to_jsonb(OLD); n := to_jsonb(NEW);
    FOR k IN SELECT jsonb_object_keys(n) LOOP
      IF (o -> k) IS DISTINCT FROM (n -> k) AND NOT (k = ANY(free_cols)) THEN only_free := false; END IF;
    END LOOP;
    -- cancelling (or un-cancelling) is a real change, not a payment side-effect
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

DO $$
DECLARE
  spec text[];
  specs text[][] := ARRAY[
    ARRAY['invoices',               'invoice_date',        'seller_entity_id', 'buyer_entity_id'],
    ARRAY['credit_debit_notes',     'note_date',           'issuer_entity_id', 'receiver_entity_id'],
    ARRAY['expenses',               'expense_date',        'entity_id',        'entity_id'],
    ARRAY['party_payments',         'payment_date',        'entity_id',        'entity_id'],
    ARRAY['invoice_payments',       'actual_payment_date', 'entity_id',        'party_entity_id'],
    ARRAY['entity_payments',        'actual_payment_date', 'entity_id',        'party_entity_id'],
    ARRAY['invoice_setoffs',        'journal_date',        'entity_id',        'party_entity_id'],
    ARRAY['tds_tcs_entries',        'payment_date',        'deducted_by_entity_id', 'deductee_entity_id'],
    ARRAY['stock_adjustments',      'adjustment_date',     'entity_id',        'entity_id']
  ];
BEGIN
  FOREACH spec SLICE 1 IN ARRAY specs LOOP
    IF to_regclass('public.' || spec[1]) IS NOT NULL THEN
      EXECUTE format('DROP TRIGGER IF EXISTS period_lock ON %I', spec[1]);
      EXECUTE format('CREATE TRIGGER period_lock BEFORE INSERT OR UPDATE OR DELETE ON %I
                      FOR EACH ROW EXECUTE FUNCTION trg_period_lock(%L, %L, %L)',
                     spec[1], spec[2], spec[3], spec[4]);
    END IF;
  END LOOP;
END $$;

-- invoice_lines follow their invoice's lock
CREATE OR REPLACE FUNCTION trg_period_lock_invoice_lines()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_inv uuid := COALESCE((to_jsonb(NEW) ->> 'invoice_id'), (to_jsonb(OLD) ->> 'invoice_id'))::uuid;
        v_date date; v_lock date; v_name text; e uuid;
BEGIN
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
DO $$ BEGIN
  IF to_regclass('public.invoice_lines') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS period_lock ON invoice_lines;
    CREATE TRIGGER period_lock BEFORE INSERT OR UPDATE OR DELETE ON invoice_lines
      FOR EACH ROW EXECUTE FUNCTION trg_period_lock_invoice_lines();
  END IF;
END $$;

-- Only master/admin may move a lock date. Other entity edits are untouched.
CREATE OR REPLACE FUNCTION trg_entities_lock_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NEW.books_locked_until IS DISTINCT FROM OLD.books_locked_until AND NOT is_super_admin()
     AND NOT EXISTS (SELECT 1 FROM profiles WHERE id = auth.uid() AND role IN ('master','admin')) THEN
    RAISE EXCEPTION 'Only master or admin users can change the period lock date.' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS entities_lock_guard ON entities;
CREATE TRIGGER entities_lock_guard BEFORE UPDATE OF books_locked_until ON entities
  FOR EACH ROW EXECUTE FUNCTION trg_entities_lock_guard();

NOTIFY pgrst, 'reload schema';
