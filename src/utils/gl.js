// General ledger helpers (migration 068). gl_entries holds Dr/Cr lines the
// database posts from invoices, notes, expenses, payments, TDS and journals.
// These pure functions turn those lines into the reports: account labels,
// trial balance, P&L, balance sheet and Tally-style statements.
import { supabase } from '../supabaseClient'
import { fetchAllPages } from './query'

const n = v => Number(v) || 0
const r2 = v => Math.round(n(v) * 100) / 100

export const ACCOUNT_LABELS = {
  SALES: 'Sales', SALES_SERVICE: 'Service Income', SALES_RETURNS: 'Sales Returns',
  PURCHASES: 'Purchases', PURCHASES_SERVICE: 'Services Purchased', PURCHASE_RETURNS: 'Purchase Returns',
  GST_OUT_CGST: 'Output CGST', GST_OUT_SGST: 'Output SGST', GST_OUT_IGST: 'Output IGST',
  GST_IN_CGST: 'Input CGST', GST_IN_SGST: 'Input SGST', GST_IN_IGST: 'Input IGST', GST_IN_EXP: 'Input GST on Expenses',
  RCM_ITC: 'RCM Input Credit', RCM_PAYABLE: 'RCM GST Payable',
  TDS_PAYABLE: 'TDS Payable', TDS_RECEIVABLE: 'TDS Receivable', TCS_PAYABLE: 'TCS Payable', TCS_RECEIVABLE: 'TCS Receivable',
  DISCOUNT_ALLOWED: 'Discount Allowed', DISCOUNT_RECEIVED: 'Discount Received', ROUND_OFF: 'Round Off',
  BANK: 'Bank', PARTY: 'Party',
}

// Same grouping as gl_account_group() in SQL.
export function accountGroup(account) {
  if (['SALES', 'SALES_SERVICE', 'SALES_RETURNS', 'DISCOUNT_RECEIVED'].includes(account)) return 'Income'
  if (['PURCHASES', 'PURCHASES_SERVICE', 'PURCHASE_RETURNS'].includes(account)) return 'Purchases'
  if (account?.startsWith('EXP:') || ['DISCOUNT_ALLOWED', 'ROUND_OFF'].includes(account)) return 'Expenses'
  if (account === 'BANK') return 'Bank & Cash'
  if (['GST_IN_CGST', 'GST_IN_SGST', 'GST_IN_IGST', 'GST_IN_EXP', 'RCM_ITC', 'TDS_RECEIVABLE', 'TCS_RECEIVABLE'].includes(account)) return 'Taxes Receivable'
  if (['GST_OUT_CGST', 'GST_OUT_SGST', 'GST_OUT_IGST', 'RCM_PAYABLE', 'TDS_PAYABLE', 'TCS_PAYABLE'].includes(account)) return 'Taxes Payable'
  if (account === 'PARTY') return 'Parties'
  return 'Other'
}
export const PL_GROUPS = ['Income', 'Purchases', 'Expenses']

// lookups: { entities, parties, moneyAccounts } — arrays with id + name/short_name
export function makeNamer({ entities = [], parties = [], moneyAccounts = [] } = {}) {
  const en = Object.fromEntries(entities.map(e => [e.id, e.short_name || e.name]))
  const pa = Object.fromEntries(parties.map(p => [p.id, p.name]))
  const ma = Object.fromEntries(moneyAccounts.map(m => [m.id, m.name]))
  return {
    entity: id => en[id] || '—',
    counterparty: l => (l.cp_party_id && pa[l.cp_party_id]) || (l.cp_entity_id && en[l.cp_entity_id]) || l.cp_name || 'Unknown party',
    // a line's own account, as a Tally ledger name
    account: l => {
      if (l.account === 'PARTY') return (l.cp_party_id && pa[l.cp_party_id]) || (l.cp_entity_id && en[l.cp_entity_id]) || l.cp_name || 'Unknown party'
      if (l.account === 'BANK') return (l.money_account_id && ma[l.money_account_id]) || 'Bank (unassigned)'
      if (l.account?.startsWith('EXP:')) return l.account.slice(4).replace(/^\w/, c => c.toUpperCase())
      return ACCOUNT_LABELS[l.account] || l.account
    },
  }
}

// key that identifies one ledger account within an entity
export function accountKey(l) {
  if (l.account === 'PARTY') return `PARTY|${l.cp_party_id || ''}|${l.cp_entity_id || ''}|${l.cp_party_id || l.cp_entity_id ? '' : (l.cp_name || '')}`
  if (l.account === 'BANK') return `BANK|${l.money_account_id || ''}`
  return l.account
}

/** Trial balance rows: one per account, net Dr/Cr, grouped. */
export function trialBalance(lines, namer) {
  const m = new Map()
  for (const l of lines) {
    const k = accountKey(l)
    const cur = m.get(k) || { key: k, account: l.account, name: namer.account(l), group: accountGroup(l.account), dr: 0, cr: 0 }
    cur.dr += n(l.dr); cur.cr += n(l.cr)
    m.set(k, cur)
  }
  const rows = [...m.values()].map(r => {
    const net = r2(r.dr - r.cr)
    return { ...r, dr: net > 0 ? net : 0, cr: net < 0 ? -net : 0 }
  }).filter(r => r.dr || r.cr)
  const order = ['Income', 'Purchases', 'Expenses', 'Bank & Cash', 'Parties', 'Taxes Receivable', 'Taxes Payable', 'Other']
  rows.sort((a, b) => order.indexOf(a.group) - order.indexOf(b.group) || a.name.localeCompare(b.name))
  return { rows, totalDr: r2(rows.reduce((s, r) => s + r.dr, 0)), totalCr: r2(rows.reduce((s, r) => s + r.cr, 0)) }
}

/** P&L from the period's lines. Credit-positive for income. */
export function profitAndLoss(lines, namer) {
  const sum = (filter) => r2(lines.filter(filter).reduce((s, l) => s + n(l.cr) - n(l.dr), 0))
  const sales     = sum(l => ['SALES', 'SALES_SERVICE', 'SALES_RETURNS'].includes(l.account))
  const purchases = -sum(l => ['PURCHASES', 'PURCHASES_SERVICE', 'PURCHASE_RETURNS'].includes(l.account))
  const otherIncome = sum(l => l.account === 'DISCOUNT_RECEIVED')
  const expenseBy = {}
  for (const l of lines.filter(x => accountGroup(x.account) === 'Expenses')) {
    const k = namer.account(l)
    expenseBy[k] = r2((expenseBy[k] || 0) + n(l.dr) - n(l.cr))
  }
  const expenses = r2(Object.values(expenseBy).reduce((s, v) => s + v, 0))
  const grossProfit = r2(sales - purchases)
  const netProfit = r2(grossProfit + otherIncome - expenses)
  return {
    sales, purchases, otherIncome, expenses, grossProfit, netProfit,
    salesDetail: {
      Sales: sum(l => l.account === 'SALES'), 'Service Income': sum(l => l.account === 'SALES_SERVICE'),
      'Sales Returns': sum(l => l.account === 'SALES_RETURNS'),
    },
    expenseByType: Object.fromEntries(Object.entries(expenseBy).filter(([, v]) => v)),
  }
}

/** Balance sheet as at the end date (all lines up to then). Profit to date goes to capital side. */
export function balanceSheet(lines, namer) {
  const tb = trialBalance(lines, namer)
  const profit = profitAndLoss(lines, namer).netProfit
  const assets = [], liabilities = []
  for (const r of tb.rows) {
    if (PL_GROUPS.includes(r.group)) continue
    const bal = r2(r.dr - r.cr)
    if (bal > 0) assets.push({ ...r, amount: bal }); else if (bal < 0) liabilities.push({ ...r, amount: -bal })
  }
  const label = r => r.group === 'Parties' ? (r.dr > 0 ? 'Debtors (owe us)' : 'Creditors (we owe)') : r.group
  const group = list => {
    const m = new Map()
    for (const r of list) { const g = label(r); (m.get(g) || m.set(g, []).get(g)).push(r) }
    return [...m.entries()].map(([g, rows]) => ({ group: g, rows, total: r2(rows.reduce((s, r) => s + r.amount, 0)) }))
  }
  const totalAssets = r2(assets.reduce((s, r) => s + r.amount, 0))
  const totalLiab = r2(liabilities.reduce((s, r) => s + r.amount, 0))
  return { assets: group(assets), liabilities: group(liabilities), profit, totalAssets, totalLiabilities: r2(totalLiab + profit) }
}

/**
 * Tally-style statement for one account (lines already filtered to it, any date).
 * contraByVoucher: Map(`${entity}|${source_table}|${source_id}`) → array of the voucher's OTHER lines.
 */
export function statement({ lines, start, namer, contraByVoucher, showEntity }) {
  let opening = 0
  const rows = []
  const sorted = [...lines].sort((a, b) => (a.entry_date || '').localeCompare(b.entry_date || '') || n(a.id) - n(b.id))
  for (const l of sorted) {
    if (start && l.entry_date < start) { opening += n(l.dr) - n(l.cr); continue }
    const others = contraByVoucher?.get(`${l.entity_id}|${l.source_table}|${l.source_id}`) || []
    // the biggest opposite-side line names the voucher, like Tally's "By Sales" / "To HDFC"
    const opp = others.filter(o => (n(l.dr) > 0 ? n(o.cr) > 0 : n(o.dr) > 0)).sort((a, b) => (n(b.dr) + n(b.cr)) - (n(a.dr) + n(a.cr)))
    const particulars = opp.length ? namer.account(opp[0]) + (opp.length > 1 ? ' (as per details)' : '') : (l.voucher_type || '')
    rows.push({
      date: l.entry_date, particulars, vchType: l.voucher_type, vchNo: l.voucher_no || '',
      note: [showEntity ? namer.entity(l.entity_id) : '', l.narration].filter(Boolean).join(' · '),
      dr: n(l.dr), cr: n(l.cr), line: l,
    })
  }
  return { opening: r2(opening), rows }
}

// ── data access ───────────────────────────────────────────────────────────────
const GL_COLS = 'id,entity_id,entry_date,account,cp_entity_id,cp_party_id,cp_name,money_account_id,dr,cr,source_table,source_id,voucher_type,voucher_no,narration'

export async function fetchGL({ entityIds = [], start, end, account, cpEntityIds, cpPartyIds, moneyAccountId } = {}) {
  return fetchAllPages(() => {
    let q = supabase.from('gl_entries').select(GL_COLS)
    if (entityIds.length) q = q.in('entity_id', entityIds)
    if (start) q = q.gte('entry_date', start)
    if (end)   q = q.lte('entry_date', end)
    if (account) q = q.eq('account', account)
    if (cpEntityIds?.length) q = q.in('cp_entity_id', cpEntityIds)
    if (cpPartyIds?.length)  q = q.in('cp_party_id', cpPartyIds)
    if (moneyAccountId === 'unassigned') q = q.is('money_account_id', null)
    else if (moneyAccountId) q = q.eq('money_account_id', moneyAccountId)
    return q.order('entry_date').order('id')
  })
}

// every line of the given vouchers (to name the contra account on a statement)
export async function fetchContra(lines) {
  const ids = [...new Set(lines.map(l => l.source_id))]
  const out = new Map()
  for (let i = 0; i < ids.length; i += 150) {
    const { data, error } = await supabase.from('gl_entries').select(GL_COLS).in('source_id', ids.slice(i, i + 150))
    if (error) return { map: out, error }
    for (const l of data || []) {
      const k = `${l.entity_id}|${l.source_table}|${l.source_id}`
      ;(out.get(k) || out.set(k, []).get(k)).push(l)
    }
  }
  // drop the line itself from its own voucher list
  const map = new Map()
  for (const l of lines) {
    const k = `${l.entity_id}|${l.source_table}|${l.source_id}`
    map.set(k, (out.get(k) || []).filter(o => accountKey(o) !== accountKey(l)))
  }
  return { map }
}

export async function fetchMoneyAccounts() {
  const { data } = await supabase.from('money_accounts').select('id,entity_id,name,kind,is_default,is_active').eq('is_deleted', false).order('name')
  return data || []
}
