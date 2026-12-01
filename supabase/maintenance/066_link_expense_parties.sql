-- Links old expenses that only have a typed vendor name to the party master,
-- so the Party Ledger picks them up.
--
-- STEP 1 (read-only): run this SELECT and check the matches.
-- STEP 2: run the UPDATE at the bottom.
-- Match rule: vendor_name equals a party name, ignoring case, extra spaces,
-- dots and "Pvt Ltd"/"Private Limited" differences. Only exact single matches
-- are linked; anything ambiguous or unmatched is listed and left alone.

WITH norm AS (
  SELECT id, name,
         regexp_replace(regexp_replace(lower(name), '\m(private|pvt)\.?\s*(limited|ltd)\.?', 'pvt ltd', 'g'), '[^a-z0-9]+', '', 'g') AS k
  FROM parties WHERE is_deleted = false
),
exp AS (
  SELECT e.id, e.vendor_name, e.total_amount, e.expense_date,
         regexp_replace(regexp_replace(lower(e.vendor_name), '\m(private|pvt)\.?\s*(limited|ltd)\.?', 'pvt ltd', 'g'), '[^a-z0-9]+', '', 'g') AS k
  FROM expenses e
  WHERE e.is_deleted = false AND e.party_id IS NULL AND COALESCE(trim(e.vendor_name), '') <> ''
)
SELECT exp.vendor_name, count(DISTINCT exp.id) AS expenses, sum(exp.total_amount) AS total,
       string_agg(DISTINCT norm.name, ' | ') AS matched_party,
       CASE WHEN count(DISTINCT norm.id) = 1 THEN 'will link'
            WHEN count(DISTINCT norm.id) > 1 THEN 'ambiguous — fix by hand'
            ELSE 'no party found — add party first' END AS outcome
FROM exp LEFT JOIN norm ON norm.k = exp.k
GROUP BY exp.vendor_name
ORDER BY outcome, exp.vendor_name;

-- ── STEP 2 ─────────────────────────────────────────────────────────────────
-- BEGIN;
-- WITH norm AS (
--   SELECT id, regexp_replace(regexp_replace(lower(name), '\m(private|pvt)\.?\s*(limited|ltd)\.?', 'pvt ltd', 'g'), '[^a-z0-9]+', '', 'g') AS k
--   FROM parties WHERE is_deleted = false
-- ), uniq AS (
--   SELECT k, min(id::text)::uuid AS party_id FROM norm GROUP BY k HAVING count(*) = 1
-- )
-- UPDATE expenses e SET party_id = u.party_id
-- FROM uniq u
-- WHERE e.party_id IS NULL AND e.is_deleted = false
--   AND regexp_replace(regexp_replace(lower(e.vendor_name), '\m(private|pvt)\.?\s*(limited|ltd)\.?', 'pvt ltd', 'g'), '[^a-z0-9]+', '', 'g') = u.k;
-- COMMIT;
