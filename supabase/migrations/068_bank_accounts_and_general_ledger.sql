-- ============================================================================
-- 068_bank_accounts_and_general_ledger.sql
--
-- PART A — Bank & cash accounts (decision 2026-12-01)
--   money_accounts: each entity's bank / cash accounts. Payments get an
--   optional account_id ("Paid from / Received in"). Old payments, and the
--   other side of an inter-entity payment, use the entity's default account,
--   or "Bank (unassigned)" when it has none.
--
-- PART B — General ledger (decision 2026-12-01: replaces report maths directly)
--   gl_entries: double-entry lines (Dr / Cr) for every entity, posted by the
--   database from the source records. Each source keeps its lines in step
--   through a trigger — add, edit, cancel or delete a record and its lines
--   are rebuilt. Reports read gl_entries instead of adding up raw tables.
--
--   Posted:
--     invoices (sales / service / purchase)  both sides when both are ours
--     credit / debit notes                    both sides when both are ours
--     expenses (incl. RCM self-assessed GST)
--     party payments (cash + TDS deducted + TCS paid)
--     invoice payments (cash + adjustments + old TCS)
--     entity payments (advances, loans, transfers…)
--     TDS register entries (TDS only — TCS stays a record)
--     journal set-offs
--   Not posted: drafts, cancelled and deleted records; auto-created purchase
--   mirrors (the buyer side is already posted from the sales invoice);
--   bill discounting (financing — still on its own screen); opening balances
--   (the ledger starts from the first record in the system).
--
--   Counterparty accounts are one running account per party (debtor and
--   creditor together, like a Tally party ledger): account 'PARTY' with
--   cp_entity_id / cp_party_id / cp_name.
--
-- Safe to re-run: rebuilds every ledger line from the source records.
-- ============================================================================

-- ── PART A ─────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS money_accounts (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id   uuid NOT NULL REFERENCES entities,
  name        text NOT NULL,                       -- e.g. "HDFC Current 4417", "Cash"
  kind        text NOT NULL DEFAULT 'bank' CHECK (kind IN ('bank','cash')),
  bank_name   text,
  account_no  text,
  is_default  boolean NOT NULL DEFAULT false,
  is_active   boolean NOT NULL DEFAULT true,
  is_deleted  boolean NOT NULL DEFAULT false,
  created_at  timestamptz DEFAULT now(),
  created_by  uuid REFERENCES profiles(id)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_money_accounts_default
  ON money_accounts (entity_id) WHERE is_default AND NOT is_deleted;
CREATE INDEX IF NOT EXISTS idx_money_accounts_entity ON money_accounts (entity_id) WHERE NOT is_deleted;

ALTER TABLE money_accounts ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS money_accounts_select ON money_accounts;
CREATE POLICY money_accounts_select ON money_accounts FOR SELECT USING (is_super_admin() OR has_entity_grant(entity_id));
DROP POLICY IF EXISTS money_accounts_write ON money_accounts;
CREATE POLICY money_accounts_write ON money_accounts FOR ALL
  USING (is_super_admin() OR has_entity_grant(entity_id))
  WITH CHECK (is_super_admin() OR has_entity_grant(entity_id));

ALTER TABLE party_payments   ADD COLUMN IF NOT EXISTS account_id uuid REFERENCES money_accounts;
ALTER TABLE invoice_payments ADD COLUMN IF NOT EXISTS account_id uuid REFERENCES money_accounts;
ALTER TABLE entity_payments  ADD COLUMN IF NOT EXISTS account_id uuid REFERENCES money_accounts;

-- ── PART B ─────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS gl_entries (
  id                bigserial PRIMARY KEY,
  entity_id         uuid NOT NULL REFERENCES entities,
  entry_date        date NOT NULL,
  account           text NOT NULL,             -- see gl_account_label()
  cp_entity_id      uuid REFERENCES entities,  -- counterparty (account PARTY)
  cp_party_id       uuid REFERENCES parties,
  cp_name           text,
  money_account_id  uuid REFERENCES money_accounts,  -- account BANK
  dr                numeric(15,2) NOT NULL DEFAULT 0,
  cr                numeric(15,2) NOT NULL DEFAULT 0,
  source_table      text NOT NULL,
  source_id         uuid NOT NULL,
  voucher_type      text NOT NULL,
  voucher_no        text,
  narration         text
);
CREATE INDEX IF NOT EXISTS idx_gl_entity_acct ON gl_entries (entity_id, account, entry_date);
CREATE INDEX IF NOT EXISTS idx_gl_source      ON gl_entries (source_table, source_id);
CREATE INDEX IF NOT EXISTS idx_gl_cp_entity   ON gl_entries (cp_entity_id) WHERE cp_entity_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_gl_cp_party    ON gl_entries (cp_party_id)  WHERE cp_party_id  IS NOT NULL;

ALTER TABLE gl_entries ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS gl_select ON gl_entries;
CREATE POLICY gl_select ON gl_entries FOR SELECT USING (is_super_admin() OR has_entity_grant(entity_id));
-- no write policy: only the SECURITY DEFINER posting functions below write here

-- ours = any entity not marked external
CREATE OR REPLACE FUNCTION gl_is_ours(p uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM entities WHERE id = p AND COALESCE(type,'') <> 'external' AND COALESCE(is_deleted,false) = false)
$$;

CREATE OR REPLACE FUNCTION gl_default_account(p_entity uuid) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT id FROM money_accounts WHERE entity_id = p_entity AND is_default AND NOT is_deleted LIMIT 1
$$;

-- one ledger line; amounts below zero swap side, zero lines are skipped
CREATE OR REPLACE FUNCTION gl_add(
  p_entity uuid, p_date date, p_account text, p_dr numeric, p_cr numeric,
  p_src text, p_src_id uuid, p_vtype text, p_vno text, p_narr text,
  p_cp_entity uuid DEFAULT NULL, p_cp_party uuid DEFAULT NULL, p_cp_name text DEFAULT NULL,
  p_money uuid DEFAULT NULL
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE d numeric := round(COALESCE(p_dr,0) - COALESCE(p_cr,0), 2);
BEGIN
  IF p_entity IS NULL OR p_date IS NULL OR d = 0 THEN RETURN; END IF;
  INSERT INTO gl_entries (entity_id, entry_date, account, cp_entity_id, cp_party_id, cp_name, money_account_id,
                          dr, cr, source_table, source_id, voucher_type, voucher_no, narration)
  VALUES (p_entity, p_date, p_account, p_cp_entity, p_cp_party, p_cp_name, p_money,
          GREATEST(d,0), GREATEST(-d,0), p_src, p_src_id, p_vtype, p_vno, p_narr);
END $$;

-- ── posting rules, one function per source ──────────────────────────────────
CREATE OR REPLACE FUNCTION gl_post_invoice(p_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE i record; tax numeric; diff numeric; vt text; sales_acc text; buy_acc text;
BEGIN
  DELETE FROM gl_entries WHERE source_table = 'invoices' AND source_id = p_id;
  SELECT * INTO i FROM invoices WHERE id = p_id;
  IF NOT FOUND OR COALESCE(i.is_deleted,false) OR i.status IN ('draft','cancelled') THEN RETURN; END IF;
  -- auto-created buyer-side mirror of a sales invoice: already posted from the sale
  IF i.invoice_type = 'purchase' AND i.source_invoice_id IS NOT NULL THEN RETURN; END IF;

  tax  := COALESCE(i.cgst_amount,0) + COALESCE(i.sgst_amount,0) + COALESCE(i.igst_amount,0);
  diff := COALESCE(i.total_amount,0) - COALESCE(i.taxable_amount,0) - tax;   -- round-off (and anything else on the total)
  vt   := CASE i.invoice_type WHEN 'service' THEN 'Service Invoice' WHEN 'purchase' THEN 'Purchase' ELSE 'Sales' END;
  sales_acc := CASE WHEN i.invoice_type = 'service' THEN 'SALES_SERVICE' ELSE 'SALES' END;
  buy_acc   := CASE WHEN i.invoice_type = 'service' THEN 'PURCHASES_SERVICE' ELSE 'PURCHASES' END;

  IF gl_is_ours(i.seller_entity_id) THEN
    PERFORM gl_add(i.seller_entity_id, i.invoice_date, 'PARTY', i.total_amount, 0, 'invoices', i.id, vt, i.invoice_no, 'Sale', i.buyer_entity_id);
    PERFORM gl_add(i.seller_entity_id, i.invoice_date, sales_acc, 0, i.taxable_amount, 'invoices', i.id, vt, i.invoice_no, NULL, i.buyer_entity_id);
    PERFORM gl_add(i.seller_entity_id, i.invoice_date, 'GST_OUT_CGST', 0, i.cgst_amount, 'invoices', i.id, vt, i.invoice_no, NULL);
    PERFORM gl_add(i.seller_entity_id, i.invoice_date, 'GST_OUT_SGST', 0, i.sgst_amount, 'invoices', i.id, vt, i.invoice_no, NULL);
    PERFORM gl_add(i.seller_entity_id, i.invoice_date, 'GST_OUT_IGST', 0, i.igst_amount, 'invoices', i.id, vt, i.invoice_no, NULL);
    PERFORM gl_add(i.seller_entity_id, i.invoice_date, 'ROUND_OFF', 0, diff, 'invoices', i.id, vt, i.invoice_no, NULL);
  END IF;
  IF gl_is_ours(i.buyer_entity_id) THEN
    PERFORM gl_add(i.buyer_entity_id, i.invoice_date, buy_acc, i.taxable_amount, 0, 'invoices', i.id, 'Purchase', i.invoice_no, NULL, i.seller_entity_id);
    PERFORM gl_add(i.buyer_entity_id, i.invoice_date, 'GST_IN_CGST', i.cgst_amount, 0, 'invoices', i.id, 'Purchase', i.invoice_no, NULL);
    PERFORM gl_add(i.buyer_entity_id, i.invoice_date, 'GST_IN_SGST', i.sgst_amount, 0, 'invoices', i.id, 'Purchase', i.invoice_no, NULL);
    PERFORM gl_add(i.buyer_entity_id, i.invoice_date, 'GST_IN_IGST', i.igst_amount, 0, 'invoices', i.id, 'Purchase', i.invoice_no, NULL);
    PERFORM gl_add(i.buyer_entity_id, i.invoice_date, 'ROUND_OFF', diff, 0, 'invoices', i.id, 'Purchase', i.invoice_no, NULL);
    PERFORM gl_add(i.buyer_entity_id, i.invoice_date, 'PARTY', 0, i.total_amount, 'invoices', i.id, 'Purchase', i.invoice_no, 'Purchase', i.seller_entity_id);
  END IF;
END $$;

-- credit note: seller gives value back (reverses part of the sale);
-- debit note: seller charges more. issuer = seller, receiver = buyer.
CREATE OR REPLACE FUNCTION gl_post_note(p_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE n record; s int; tax numeric; diff numeric; vt text;
BEGIN
  DELETE FROM gl_entries WHERE source_table = 'credit_debit_notes' AND source_id = p_id;
  SELECT * INTO n FROM credit_debit_notes WHERE id = p_id;
  IF NOT FOUND OR COALESCE(n.is_deleted,false) OR COALESCE(n.status,'') IN ('draft','cancelled') THEN RETURN; END IF;
  s  := CASE WHEN n.note_type = 'debit_note' THEN 1 ELSE -1 END;   -- +1 adds to the sale, -1 takes away
  vt := CASE WHEN n.note_type = 'debit_note' THEN 'Debit Note' ELSE 'Credit Note' END;
  tax  := COALESCE(n.cgst_amount,0) + COALESCE(n.sgst_amount,0) + COALESCE(n.igst_amount,0);
  diff := COALESCE(n.total_amount,0) - COALESCE(n.taxable_amount,0) - tax;

  IF gl_is_ours(n.issuer_entity_id) THEN
    PERFORM gl_add(n.issuer_entity_id, n.note_date, 'PARTY', s*n.total_amount, 0, 'credit_debit_notes', n.id, vt, n.note_no, NULL, n.receiver_entity_id);
    PERFORM gl_add(n.issuer_entity_id, n.note_date, CASE WHEN s < 0 THEN 'SALES_RETURNS' ELSE 'SALES' END, 0, s*n.taxable_amount, 'credit_debit_notes', n.id, vt, n.note_no, NULL, n.receiver_entity_id);
    PERFORM gl_add(n.issuer_entity_id, n.note_date, 'GST_OUT_CGST', 0, s*n.cgst_amount, 'credit_debit_notes', n.id, vt, n.note_no, NULL);
    PERFORM gl_add(n.issuer_entity_id, n.note_date, 'GST_OUT_SGST', 0, s*n.sgst_amount, 'credit_debit_notes', n.id, vt, n.note_no, NULL);
    PERFORM gl_add(n.issuer_entity_id, n.note_date, 'GST_OUT_IGST', 0, s*n.igst_amount, 'credit_debit_notes', n.id, vt, n.note_no, NULL);
    PERFORM gl_add(n.issuer_entity_id, n.note_date, 'ROUND_OFF', 0, s*diff, 'credit_debit_notes', n.id, vt, n.note_no, NULL);
  END IF;
  IF gl_is_ours(n.receiver_entity_id) THEN
    PERFORM gl_add(n.receiver_entity_id, n.note_date, CASE WHEN s < 0 THEN 'PURCHASE_RETURNS' ELSE 'PURCHASES' END, s*n.taxable_amount, 0, 'credit_debit_notes', n.id, vt, n.note_no, NULL, n.issuer_entity_id);
    PERFORM gl_add(n.receiver_entity_id, n.note_date, 'GST_IN_CGST', s*n.cgst_amount, 0, 'credit_debit_notes', n.id, vt, n.note_no, NULL);
    PERFORM gl_add(n.receiver_entity_id, n.note_date, 'GST_IN_SGST', s*n.sgst_amount, 0, 'credit_debit_notes', n.id, vt, n.note_no, NULL);
    PERFORM gl_add(n.receiver_entity_id, n.note_date, 'GST_IN_IGST', s*n.igst_amount, 0, 'credit_debit_notes', n.id, vt, n.note_no, NULL);
    PERFORM gl_add(n.receiver_entity_id, n.note_date, 'ROUND_OFF', s*diff, 0, 'credit_debit_notes', n.id, vt, n.note_no, NULL);
    PERFORM gl_add(n.receiver_entity_id, n.note_date, 'PARTY', 0, s*n.total_amount, 'credit_debit_notes', n.id, vt, n.note_no, NULL, n.issuer_entity_id);
  END IF;
END $$;

CREATE OR REPLACE FUNCTION gl_post_expense(p_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE e record; vno text; diff numeric; cp_e uuid; cp_p uuid; cp_n text;
BEGIN
  DELETE FROM gl_entries WHERE source_table = 'expenses' AND source_id = p_id;
  SELECT * INTO e FROM expenses WHERE id = p_id;
  IF NOT FOUND OR COALESCE(e.is_deleted,false) OR e.status = 'cancelled' OR NOT gl_is_ours(e.entity_id) THEN RETURN; END IF;
  vno  := COALESCE(e.vendor_invoice_no, e.expense_no);
  diff := COALESCE(e.total_amount,0) - COALESCE(e.amount,0) - COALESCE(e.gst_amount,0);
  cp_p := e.party_id;
  cp_e := CASE WHEN e.party_id IS NULL THEN e.vendor_entity_id END;
  cp_n := CASE WHEN e.party_id IS NULL AND e.vendor_entity_id IS NULL THEN COALESCE(NULLIF(trim(e.vendor_name),''), 'Unnamed vendor') END;

  PERFORM gl_add(e.entity_id, e.expense_date, 'EXP:' || COALESCE(NULLIF(to_jsonb(e)->>'expense_type',''), NULLIF(to_jsonb(e)->>'category',''), 'Other'), e.amount, 0, 'expenses', e.id, 'Expense', vno, e.description, cp_e, cp_p, cp_n);
  PERFORM gl_add(e.entity_id, e.expense_date, 'GST_IN_EXP', e.gst_amount, 0, 'expenses', e.id, 'Expense', vno, NULL);
  PERFORM gl_add(e.entity_id, e.expense_date, 'ROUND_OFF', diff, 0, 'expenses', e.id, 'Expense', vno, NULL);
  PERFORM gl_add(e.entity_id, e.expense_date, 'PARTY', 0, e.total_amount, 'expenses', e.id, 'Expense', vno, e.description, cp_e, cp_p, cp_n);
  -- RCM: we owe the GST to the government and can claim it back
  IF COALESCE(e.is_rcm,false) AND COALESCE(e.rcm_gst_amount,0) <> 0 THEN
    PERFORM gl_add(e.entity_id, e.expense_date, 'RCM_ITC', e.rcm_gst_amount, 0, 'expenses', e.id, 'Expense (RCM)', vno, 'RCM GST self-assessed');
    PERFORM gl_add(e.entity_id, e.expense_date, 'RCM_PAYABLE', 0, e.rcm_gst_amount, 'expenses', e.id, 'Expense (RCM)', vno, 'RCM GST self-assessed');
    IF e.rcm_paid_date IS NOT NULL THEN
      PERFORM gl_add(e.entity_id, e.rcm_paid_date, 'RCM_PAYABLE', e.rcm_gst_amount, 0, 'expenses', e.id, 'RCM Paid', COALESCE(e.rcm_paid_ref, vno), 'RCM GST paid to government');
      PERFORM gl_add(e.entity_id, e.rcm_paid_date, 'BANK', 0, e.rcm_gst_amount, 'expenses', e.id, 'RCM Paid', COALESCE(e.rcm_paid_ref, vno), 'RCM GST paid to government', NULL, NULL, NULL, gl_default_account(e.entity_id));
    END IF;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION gl_post_party_payment(p_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE p record; vno text; acc uuid;
BEGIN
  DELETE FROM gl_entries WHERE source_table = 'party_payments' AND source_id = p_id;
  SELECT * INTO p FROM party_payments WHERE id = p_id;
  IF NOT FOUND OR COALESCE(p.is_deleted,false) OR NOT gl_is_ours(p.entity_id) THEN RETURN; END IF;
  SELECT COALESCE(e.vendor_invoice_no, e.expense_no) INTO vno FROM expenses e WHERE e.id = p.expense_id;
  vno := COALESCE(p.reference, vno);
  acc := COALESCE(p.account_id, gl_default_account(p.entity_id));
  -- the bill is settled by cash + TDS withheld; TCS is extra cash we pay on top
  PERFORM gl_add(p.entity_id, p.payment_date, 'PARTY', COALESCE(p.amount,0) + COALESCE(p.tds_amount,0), 0, 'party_payments', p.id, 'Payment', vno, p.mode, NULL, p.party_id);
  PERFORM gl_add(p.entity_id, p.payment_date, 'TCS_RECEIVABLE', p.tcs_amount, 0, 'party_payments', p.id, 'Payment', vno, NULL);
  PERFORM gl_add(p.entity_id, p.payment_date, 'TDS_PAYABLE', 0, p.tds_amount, 'party_payments', p.id, 'Payment', vno, p.tds_section);
  PERFORM gl_add(p.entity_id, p.payment_date, 'BANK', 0, COALESCE(p.amount,0) + COALESCE(p.tcs_amount,0), 'party_payments', p.id, 'Payment', vno, p.mode, NULL, p.party_id, NULL, acc);
END $$;

-- entity_id pays party_entity_id against an invoice
CREATE OR REPLACE FUNCTION gl_post_invoice_payment(p_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE p record; vno text; cash numeric; adj numeric; tcs numeric;
BEGIN
  DELETE FROM gl_entries WHERE source_table = 'invoice_payments' AND source_id = p_id;
  SELECT * INTO p FROM invoice_payments WHERE id = p_id;
  IF NOT FOUND OR COALESCE(p.is_deleted,false) OR p.actual_payment_date IS NULL THEN RETURN; END IF;
  vno  := COALESCE(p.payment_ref, p.invoice_no);
  cash := COALESCE(p.amount,0); adj := COALESCE(p.adjustments,0); tcs := COALESCE(p.tcs_amount,0);
  IF gl_is_ours(p.entity_id) THEN
    PERFORM gl_add(p.entity_id, p.actual_payment_date, 'PARTY', cash + adj, 0, 'invoice_payments', p.id, 'Payment', vno, p.invoice_no, p.party_entity_id, NULL, CASE WHEN p.party_entity_id IS NULL THEN p.party_name END);
    PERFORM gl_add(p.entity_id, p.actual_payment_date, 'TCS_RECEIVABLE', tcs, 0, 'invoice_payments', p.id, 'Payment', vno, NULL);
    PERFORM gl_add(p.entity_id, p.actual_payment_date, 'DISCOUNT_RECEIVED', 0, adj, 'invoice_payments', p.id, 'Payment', vno, p.adjustment_notes);
    PERFORM gl_add(p.entity_id, p.actual_payment_date, 'BANK', 0, cash + tcs, 'invoice_payments', p.id, 'Payment', vno, p.invoice_no, p.party_entity_id, NULL, NULL, COALESCE(p.account_id, gl_default_account(p.entity_id)));
  END IF;
  IF gl_is_ours(p.party_entity_id) THEN
    PERFORM gl_add(p.party_entity_id, p.actual_payment_date, 'BANK', cash + tcs, 0, 'invoice_payments', p.id, 'Receipt', vno, p.invoice_no, p.entity_id, NULL, NULL, gl_default_account(p.party_entity_id));
    PERFORM gl_add(p.party_entity_id, p.actual_payment_date, 'DISCOUNT_ALLOWED', adj, 0, 'invoice_payments', p.id, 'Receipt', vno, p.adjustment_notes);
    PERFORM gl_add(p.party_entity_id, p.actual_payment_date, 'TCS_PAYABLE', 0, tcs, 'invoice_payments', p.id, 'Receipt', vno, NULL);
    PERFORM gl_add(p.party_entity_id, p.actual_payment_date, 'PARTY', 0, cash + adj, 'invoice_payments', p.id, 'Receipt', vno, p.invoice_no, p.entity_id);
  END IF;
END $$;

-- direction 'paid': entity_id sent money to the counterparty; 'received': got money from it
CREATE OR REPLACE FUNCTION gl_post_entity_payment(p_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE p record; s int; vt text; other_vt text;
BEGIN
  DELETE FROM gl_entries WHERE source_table = 'entity_payments' AND source_id = p_id;
  SELECT * INTO p FROM entity_payments WHERE id = p_id;
  IF NOT FOUND OR COALESCE(p.is_deleted,false) OR p.actual_payment_date IS NULL THEN RETURN; END IF;
  s := CASE WHEN p.direction = 'received' THEN -1 ELSE 1 END;
  vt := CASE WHEN s > 0 THEN 'Payment' ELSE 'Receipt' END;
  other_vt := CASE WHEN s > 0 THEN 'Receipt' ELSE 'Payment' END;
  IF gl_is_ours(p.entity_id) THEN
    PERFORM gl_add(p.entity_id, p.actual_payment_date, 'PARTY', s*p.amount, 0, 'entity_payments', p.id, vt, p.reference_no, COALESCE(p.category, p.notes), p.party_entity_id, NULL, CASE WHEN p.party_entity_id IS NULL THEN COALESCE(p.party_name,'Unnamed party') END);
    PERFORM gl_add(p.entity_id, p.actual_payment_date, 'BANK', 0, s*p.amount, 'entity_payments', p.id, vt, p.reference_no, p.category, p.party_entity_id, NULL, NULL, COALESCE(p.account_id, gl_default_account(p.entity_id)));
  END IF;
  IF gl_is_ours(p.party_entity_id) THEN
    PERFORM gl_add(p.party_entity_id, p.actual_payment_date, 'BANK', s*p.amount, 0, 'entity_payments', p.id, other_vt, p.reference_no, p.category, p.entity_id, NULL, NULL, gl_default_account(p.party_entity_id));
    PERFORM gl_add(p.party_entity_id, p.actual_payment_date, 'PARTY', 0, s*p.amount, 'entity_payments', p.id, other_vt, p.reference_no, COALESCE(p.category, p.notes), p.entity_id);
  END IF;
END $$;

-- TDS register: buyer (deductor) withholds TDS from the seller (deductee).
-- TCS entries are a record only and are not posted.
CREATE OR REPLACE FUNCTION gl_post_tds(p_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE t record; d date; vno text;
BEGIN
  DELETE FROM gl_entries WHERE source_table = 'tds_tcs_entries' AND source_id = p_id;
  SELECT * INTO t FROM tds_tcs_entries WHERE id = p_id;
  IF NOT FOUND OR COALESCE(t.is_deleted,false) OR t.entry_type <> 'tds' THEN RETURN; END IF;
  SELECT invoice_no, COALESCE(t.entry_date, invoice_date) INTO vno, d FROM invoices WHERE id = t.invoice_id;
  d := COALESCE(d, t.entry_date);
  IF gl_is_ours(t.deducted_by_entity_id) THEN
    PERFORM gl_add(t.deducted_by_entity_id, d, 'PARTY', t.amount, 0, 'tds_tcs_entries', t.id, 'TDS', vno, t.section_code, t.deductee_entity_id);
    PERFORM gl_add(t.deducted_by_entity_id, d, 'TDS_PAYABLE', 0, t.amount, 'tds_tcs_entries', t.id, 'TDS', vno, t.section_code);
  END IF;
  IF gl_is_ours(t.deductee_entity_id) THEN
    PERFORM gl_add(t.deductee_entity_id, d, 'TDS_RECEIVABLE', t.amount, 0, 'tds_tcs_entries', t.id, 'TDS', vno, t.section_code);
    PERFORM gl_add(t.deductee_entity_id, d, 'PARTY', 0, t.amount, 'tds_tcs_entries', t.id, 'TDS', vno, t.section_code, t.deducted_by_entity_id);
  END IF;
END $$;

-- set-off: our sale to the party is knocked off against our purchase from it.
-- Both lines sit on the same party account, so the balance is unchanged; the
-- lines are kept so the statement shows the journal.
CREATE OR REPLACE FUNCTION gl_post_setoff(p_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE j record;
BEGIN
  DELETE FROM gl_entries WHERE source_table = 'invoice_setoffs' AND source_id = p_id;
  SELECT * INTO j FROM invoice_setoffs WHERE id = p_id;
  IF NOT FOUND OR COALESCE(j.is_deleted,false) THEN RETURN; END IF;
  IF gl_is_ours(j.entity_id) THEN
    PERFORM gl_add(j.entity_id, j.journal_date, 'PARTY', j.amount, 0, 'invoice_setoffs', j.id, 'Journal', j.journal_no, 'Set-off: purchase side', j.party_entity_id);
    PERFORM gl_add(j.entity_id, j.journal_date, 'PARTY', 0, j.amount, 'invoice_setoffs', j.id, 'Journal', j.journal_no, 'Set-off: sales side', j.party_entity_id);
  END IF;
  IF gl_is_ours(j.party_entity_id) THEN
    PERFORM gl_add(j.party_entity_id, j.journal_date, 'PARTY', j.amount, 0, 'invoice_setoffs', j.id, 'Journal', j.journal_no, 'Set-off: purchase side', j.entity_id);
    PERFORM gl_add(j.party_entity_id, j.journal_date, 'PARTY', 0, j.amount, 'invoice_setoffs', j.id, 'Journal', j.journal_no, 'Set-off: sales side', j.entity_id);
  END IF;
END $$;

CREATE OR REPLACE FUNCTION gl_repost(p_table text, p_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  CASE p_table
    WHEN 'invoices'           THEN PERFORM gl_post_invoice(p_id);
    WHEN 'credit_debit_notes' THEN PERFORM gl_post_note(p_id);
    WHEN 'expenses'           THEN PERFORM gl_post_expense(p_id);
    WHEN 'party_payments'     THEN PERFORM gl_post_party_payment(p_id);
    WHEN 'invoice_payments'   THEN PERFORM gl_post_invoice_payment(p_id);
    WHEN 'entity_payments'    THEN PERFORM gl_post_entity_payment(p_id);
    WHEN 'tds_tcs_entries'    THEN PERFORM gl_post_tds(p_id);
    WHEN 'invoice_setoffs'    THEN PERFORM gl_post_setoff(p_id);
  END CASE;
END $$;

CREATE OR REPLACE FUNCTION trg_gl_sync() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    DELETE FROM gl_entries WHERE source_table = TG_TABLE_NAME AND source_id = OLD.id;
  ELSE
    PERFORM gl_repost(TG_TABLE_NAME, NEW.id);
  END IF;
  RETURN NULL;
END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['invoices','credit_debit_notes','expenses','party_payments','invoice_payments','entity_payments','tds_tcs_entries','invoice_setoffs'] LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      EXECUTE format('DROP TRIGGER IF EXISTS gl_sync ON %I', t);
      EXECUTE format('CREATE TRIGGER gl_sync AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION trg_gl_sync()', t);
    END IF;
  END LOOP;
END $$;

-- an entity's default bank changing moves its unassigned/default bank lines
-- only on the next re-post; rebuild everything for that entity right away
CREATE OR REPLACE FUNCTION gl_rebuild(p_entity uuid DEFAULT NULL) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE r record; n int := 0;
BEGIN
  IF p_entity IS NULL THEN DELETE FROM gl_entries; ELSE DELETE FROM gl_entries WHERE entity_id = p_entity; END IF;
  FOR r IN
    SELECT 'invoices' t, id FROM invoices WHERE p_entity IS NULL OR p_entity IN (seller_entity_id, buyer_entity_id)
    UNION ALL SELECT 'credit_debit_notes', id FROM credit_debit_notes WHERE p_entity IS NULL OR p_entity IN (issuer_entity_id, receiver_entity_id)
    UNION ALL SELECT 'expenses', id FROM expenses WHERE p_entity IS NULL OR entity_id = p_entity
    UNION ALL SELECT 'party_payments', id FROM party_payments WHERE p_entity IS NULL OR entity_id = p_entity
    UNION ALL SELECT 'invoice_payments', id FROM invoice_payments WHERE p_entity IS NULL OR p_entity IN (entity_id, party_entity_id)
    UNION ALL SELECT 'entity_payments', id FROM entity_payments WHERE p_entity IS NULL OR p_entity IN (entity_id, party_entity_id)
    UNION ALL SELECT 'tds_tcs_entries', id FROM tds_tcs_entries WHERE p_entity IS NULL OR p_entity IN (deducted_by_entity_id, deductee_entity_id)
    UNION ALL SELECT 'invoice_setoffs', id FROM invoice_setoffs WHERE p_entity IS NULL OR p_entity IN (entity_id, party_entity_id)
  LOOP
    -- per-entity rebuild: the source's other side was deleted above only if it
    -- belongs to p_entity, so remove and re-post the whole source cleanly
    DELETE FROM gl_entries WHERE source_table = r.t AND source_id = r.id;
    PERFORM gl_repost(r.t, r.id);
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;

CREATE OR REPLACE FUNCTION trg_money_accounts_rebuild() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF TG_OP = 'INSERT' AND NOT NEW.is_default THEN RETURN NULL; END IF;
  IF TG_OP = 'UPDATE' AND NEW.is_default IS NOT DISTINCT FROM OLD.is_default AND NEW.is_deleted IS NOT DISTINCT FROM OLD.is_deleted THEN RETURN NULL; END IF;
  PERFORM gl_rebuild(COALESCE(NEW.entity_id, OLD.entity_id));
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS money_accounts_rebuild ON money_accounts;
CREATE TRIGGER money_accounts_rebuild AFTER INSERT OR UPDATE ON money_accounts
  FOR EACH ROW EXECUTE FUNCTION trg_money_accounts_rebuild();

-- ── Trial balance helper (reports call this) ───────────────────────────────
CREATE OR REPLACE FUNCTION gl_account_group(p_account text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN p_account IN ('SALES','SALES_SERVICE','SALES_RETURNS','DISCOUNT_RECEIVED') THEN 'Income'
    WHEN p_account IN ('PURCHASES','PURCHASES_SERVICE','PURCHASE_RETURNS') THEN 'Purchases'
    WHEN p_account LIKE 'EXP:%' OR p_account IN ('DISCOUNT_ALLOWED','ROUND_OFF') THEN 'Expenses'
    WHEN p_account IN ('BANK') THEN 'Bank & Cash'
    WHEN p_account IN ('GST_IN_CGST','GST_IN_SGST','GST_IN_IGST','GST_IN_EXP','RCM_ITC','TDS_RECEIVABLE','TCS_RECEIVABLE') THEN 'Taxes Receivable'
    WHEN p_account IN ('GST_OUT_CGST','GST_OUT_SGST','GST_OUT_IGST','RCM_PAYABLE','TDS_PAYABLE','TCS_PAYABLE') THEN 'Taxes Payable'
    WHEN p_account = 'PARTY' THEN 'Parties'
    ELSE 'Other' END
$$;

-- ── Build the ledger from everything already in the system ─────────────────
SELECT gl_rebuild();

NOTIFY pgrst, 'reload schema';
