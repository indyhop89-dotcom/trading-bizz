-- ============================================================================
-- 067_service_invoices.sql
--
-- Service Invoices live in the existing invoices table as invoice_type =
-- 'service' (requested 2026-10-09): same screens, print formats, payments,
-- ledgers and reports as sales invoices. Lines carry the SAC code in hsn_code
-- and no product, so they never move stock and never get an E-way Bill.
-- Numbering uses the entity's "Service Invoice" format (063) when set.
--
-- Only widens the allowed invoice_type values. Safe to re-run.
-- ============================================================================

DO $$
DECLARE c record;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'public.invoices'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%invoice_type%'
  LOOP
    EXECUTE format('ALTER TABLE invoices DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;

ALTER TABLE invoices ADD CONSTRAINT invoices_invoice_type_check
  CHECK (invoice_type IN ('sales','service','purchase','intercompany'));

NOTIFY pgrst, 'reload schema';
