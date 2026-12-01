import { describe, it, expect } from 'vitest'
import { trialBalance, profitAndLoss, balanceSheet, statement, makeNamer, accountGroup } from '../gl'

const A = 'ent-a', B = 'ent-b', P = 'party-saket', BANK1 = 'acc-hdfc'
const namer = makeNamer({
  entities: [{ id: A, short_name: 'Anugan' }, { id: B, short_name: 'Siddhi' }],
  parties: [{ id: P, name: 'Saket Road Carriers' }],
  moneyAccounts: [{ id: BANK1, name: 'HDFC 4417' }],
})
let id = 0
const L = (account, dr, cr, extra = {}) => ({ id: ++id, entity_id: A, entry_date: '2026-11-01', account, dr, cr, source_table: 'x', source_id: extra.src || 's', ...extra })

// sale 11,800.40 to Siddhi, freight expense 22,000 from Saket, paid 20,000 + 200 TDS
const lines = [
  L('PARTY', 11800.40, 0, { cp_entity_id: B, src: 'inv1' }), L('SALES', 0, 10000, { src: 'inv1' }),
  L('GST_OUT_CGST', 0, 900, { src: 'inv1' }), L('GST_OUT_SGST', 0, 900, { src: 'inv1' }), L('ROUND_OFF', 0, 0.40, { src: 'inv1' }),
  L('EXP:Freight', 22000, 0, { src: 'exp1', entry_date: '2026-10-14' }), L('PARTY', 0, 22000, { cp_party_id: P, src: 'exp1', entry_date: '2026-10-14' }),
  L('PARTY', 20200, 0, { cp_party_id: P, src: 'pay1', entry_date: '2026-11-16' }), L('TDS_PAYABLE', 0, 200, { src: 'pay1', entry_date: '2026-11-16' }),
  L('BANK', 0, 20000, { money_account_id: BANK1, src: 'pay1', entry_date: '2026-11-16' }),
]

describe('general ledger', () => {
  it('groups accounts', () => {
    expect(accountGroup('EXP:Freight')).toBe('Expenses')
    expect(accountGroup('GST_IN_EXP')).toBe('Taxes Receivable')
  })
  it('trial balance balances and names accounts', () => {
    const tb = trialBalance(lines, namer)
    expect(tb.totalDr).toBe(tb.totalCr)
    expect(tb.rows.find(r => r.name === 'Saket Road Carriers').cr).toBe(1800)
    expect(tb.rows.find(r => r.name === 'HDFC 4417').cr).toBe(20000)
  })
  it('P&L', () => {
    const pl = profitAndLoss(lines, namer)
    expect(pl.sales).toBe(10000)
    expect(pl.expenses).toBe(21999.6) // freight 22,000 less 0.40 round-off income
    expect(pl.netProfit).toBe(-11999.6)
  })
  it('balance sheet balances (profit carried to capital side)', () => {
    const bs = balanceSheet(lines, namer)
    expect(bs.totalAssets).toBe(bs.totalLiabilities)
  })
  it('statement: opening, rows and contra names', () => {
    const party = lines.filter(l => l.account === 'PARTY' && l.cp_party_id === P)
    const contra = new Map([
      [`${A}|x|exp1`, lines.filter(l => l.source_id === 'exp1' && l.account !== 'PARTY')],
      [`${A}|x|pay1`, lines.filter(l => l.source_id === 'pay1' && l.account !== 'PARTY')],
    ])
    const st = statement({ lines: party, start: '2026-11-01', namer, contraByVoucher: contra })
    expect(st.opening).toBe(-22000)
    expect(st.rows).toHaveLength(1)
    expect(st.rows[0].particulars).toBe('HDFC 4417 (as per details)')
    const all = statement({ lines: party, start: null, namer, contraByVoucher: contra })
    expect(all.rows[0].particulars).toBe('Freight')
  })
})
