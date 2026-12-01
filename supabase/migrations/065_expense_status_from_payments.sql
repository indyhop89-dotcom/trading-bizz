-- ============================================================================
-- 065_expense_status_from_payments.sql
--
-- Why: the Expenses list showed Paid/Unpaid from a hand-set dropdown, while
-- the Party Ledger reads party_payments. Recording a payment never changed
-- the expense, so the two screens drifted (e.g. Saket Road Carriers).
--
-- What this does:
--   1. expenses.settled_amount  — cash paid + TDS withheld, from party_payments.
--      Same rule the Party Ledger uses, so both screens agree.
--   2. expenses.paid_override   — the old manual "Paid". Kept as an override
--      (decision 2026-12-01). Existing rows marked Paid get it set, so nothing
--      that is Paid today flips.
--   3. expenses.status          — now kept by the database:
--        paid_override              → 'paid'
--        settled >= total (±₹0.50)  → 'paid'
--        settled > 0                → 'partial'
--        otherwise                  → 'unpaid'
--      'cancelled' is left alone. 'partial' is added to the allowed values.
--   4. Triggers on party_payments and expenses keep it current.
--
-- Safe to re-run. No rows are deleted. No amounts are changed.
--
-- RUN THE PREVIEW (065_preview.sql) FIRST to see which expenses change status.
-- ============================================================================

ALTER TABLE expenses
  ADD COLUMN IF NOT EXISTS settled_amount numeric(15,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS paid_override  boolean       NOT NULL DEFAULT false;

-- Allow 'partial'. The old CHECK name may differ on the live DB, so drop
-- whichever CHECK constraint on expenses mentions status.
DO $$
DECLARE c record;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'public.expenses'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%status%'
  LOOP
    EXECUTE format('ALTER TABLE expenses DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;

ALTER TABLE expenses ADD CONSTRAINT expenses_status_check
  CHECK (status IN ('unpaid','partial','paid','cancelled'));

-- Keep every manual "Paid" exactly as it is today.
UPDATE expenses SET paid_override = true
WHERE status = 'paid' AND paid_override = false;

-- ── Recompute one expense ──────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION recompute_expense_settlement(p_expense_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_settled numeric(15,2);
BEGIN
  IF p_expense_id IS NULL THEN RETURN; END IF;
  SELECT COALESCE(SUM(COALESCE(amount,0) + COALESCE(tds_amount,0)), 0)
    INTO v_settled
    FROM party_payments
   WHERE expense_id = p_expense_id AND is_deleted = false;

  UPDATE expenses e SET
    settled_amount = v_settled,
    status = CASE
      WHEN e.status = 'cancelled'                                  THEN 'cancelled'
      WHEN e.paid_override                                          THEN 'paid'
      WHEN COALESCE(e.total_amount,0) > 0
       AND v_settled >= COALESCE(e.total_amount,0) - 0.5            THEN 'paid'
      WHEN v_settled > 0                                            THEN 'partial'
      ELSE 'unpaid' END
  WHERE e.id = p_expense_id;
END $$;

-- ── Trigger: any change to a party payment ─────────────────────────────────
CREATE OR REPLACE FUNCTION trg_party_payments_settle()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF TG_OP IN ('UPDATE','DELETE') THEN PERFORM recompute_expense_settlement(OLD.expense_id); END IF;
  IF TG_OP IN ('INSERT','UPDATE') THEN PERFORM recompute_expense_settlement(NEW.expense_id); END IF;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS party_payments_settle ON party_payments;
CREATE TRIGGER party_payments_settle
  AFTER INSERT OR UPDATE OR DELETE ON party_payments
  FOR EACH ROW EXECUTE FUNCTION trg_party_payments_settle();

-- ── Trigger: expense total or override edited ──────────────────────────────
-- BEFORE trigger works on NEW directly, so no recursive UPDATE.
CREATE OR REPLACE FUNCTION trg_expenses_status()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NEW.status = 'cancelled' THEN RETURN NEW; END IF;
  NEW.status := CASE
    WHEN NEW.paid_override                                         THEN 'paid'
    WHEN COALESCE(NEW.total_amount,0) > 0
     AND COALESCE(NEW.settled_amount,0) >= COALESCE(NEW.total_amount,0) - 0.5 THEN 'paid'
    WHEN COALESCE(NEW.settled_amount,0) > 0                        THEN 'partial'
    ELSE 'unpaid' END;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS expenses_status ON expenses;
CREATE TRIGGER expenses_status
  BEFORE INSERT OR UPDATE OF total_amount, paid_override, settled_amount, status ON expenses
  FOR EACH ROW EXECUTE FUNCTION trg_expenses_status();

-- ── Backfill every expense once ────────────────────────────────────────────
UPDATE expenses e SET settled_amount = COALESCE(p.s, 0)
FROM (
  SELECT x.id, (SELECT SUM(COALESCE(amount,0) + COALESCE(tds_amount,0))
                  FROM party_payments pp WHERE pp.expense_id = x.id AND pp.is_deleted = false) AS s
  FROM expenses x
) p
WHERE p.id = e.id;

NOTIFY pgrst, 'reload schema';
