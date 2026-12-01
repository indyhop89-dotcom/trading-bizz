-- READ-ONLY. Run before 065. Lists every expense whose status will change,
-- and every manual "Paid" where the recorded payments don't cover the bill
-- (these stay Paid because of the override, but differ from the ledger).

WITH s AS (
  SELECT e.id, e.expense_no, e.vendor_invoice_no, e.expense_date, e.vendor_name,
         en.short_name AS entity, e.total_amount, e.status AS status_now,
         COALESCE((SELECT SUM(COALESCE(amount,0) + COALESCE(tds_amount,0))
                     FROM party_payments pp
                    WHERE pp.expense_id = e.id AND pp.is_deleted = false), 0) AS settled
  FROM expenses e
  LEFT JOIN entities en ON en.id = e.entity_id
  WHERE e.is_deleted = false AND e.status <> 'cancelled'
)
SELECT *,
  CASE WHEN status_now = 'paid'                         THEN 'paid (override kept)'
       WHEN total_amount > 0 AND settled >= total_amount - 0.5 THEN 'paid'
       WHEN settled > 0                                 THEN 'partial'
       ELSE 'unpaid' END                                AS status_after,
  CASE WHEN status_now = 'paid' AND settled < total_amount - 0.5
       THEN total_amount - settled END                  AS marked_paid_but_short_by
FROM s
WHERE (status_now = 'unpaid' AND settled > 0)
   OR (status_now = 'paid'   AND settled < total_amount - 0.5)
ORDER BY vendor_name, expense_date;
