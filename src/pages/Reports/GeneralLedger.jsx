// Reports built on the general ledger (gl_entries, migration 068).
// Replaces the old P&L, Party Ledger and entity Ledger maths (decision
// 2026-12-01) and adds Trial Balance, Balance Sheet and Account Statement.
// Drafts, cancelled and deleted records are never in the ledger.
import { useState, useEffect } from 'react'
import { supabase } from '../../supabaseClient'
import { C, Card, FormRow, Select, StatCard, Btn, MultiSelectDropdown } from '../../components/UI/index'
import { formatINR } from '../../utils/money'
import { fmtDate, today } from '../../utils/dates'
import { downloadCSV } from '../../utils/csvTemplate'
import { ledgerTotals } from '../../utils/ledgerExport'
import TallyLedgerTable, { LedgerExportButtons } from './TallyLedger'
import { fetchGL, fetchContra, fetchMoneyAccounts, makeNamer, trialBalance, profitAndLoss, balanceSheet, statement, accountKey } from '../../utils/gl'

// ── small shared bits ────────────────────────────────────────────────────────
function rangeOf(fy, dateFrom, dateTo) {
  if (dateFrom || dateTo) return { start: dateFrom || null, end: dateTo || null }
  return fy ? { start: fy.start_date, end: fy.end_date } : { start: null, end: null }
}
function periodText({ start, end }) {
  if (!start && !end) return 'All dates'
  if (start && end) return `${fmtDate(start)} to ${fmtDate(end)}`
  return start ? `From ${fmtDate(start)}` : `Up to ${fmtDate(end)}`
}
const dateInput = { padding: '8px 10px', border: `1.5px solid ${C.border}`, borderRadius: '6px', background: C.surface, fontSize: '13px', outline: 'none', fontFamily: 'inherit' }
const th = { padding: '8px 12px', fontSize: '11px', fontWeight: 700, color: C.textSoft, textTransform: 'uppercase', textAlign: 'left', borderBottom: `1px solid ${C.border}`, background: C.bg, whiteSpace: 'nowrap' }
const td = { padding: '7px 12px', fontSize: '13px', borderBottom: '1px solid #f0e8d8' }
const tdr = { ...td, textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }
const grp = { ...td, fontWeight: 700, background: '#f0ebe0' }

function RunButton({ onClick, loading, disabled }) {
  return (
    <button data-ctrl-enter='' title='Ctrl+Enter' onClick={onClick} disabled={disabled || loading}
      style={{ padding: '8px 18px', background: C.accent, color: '#f5f0e8', border: 'none', borderRadius: '6px', fontWeight: 600, fontSize: '13px', cursor: disabled || loading ? 'not-allowed' : 'pointer', opacity: disabled || loading ? 0.5 : 1, fontFamily: 'inherit' }}>
      {loading ? 'Running…' : 'Run Report'}
    </button>
  )
}
function EntityPicker({ entities, value, onChange }) {
  return (
    <FormRow label='Entity'>
      <MultiSelectDropdown options={entities.map(e => ({ value: e.id, label: e.short_name || e.name }))} selected={value} onChange={onChange} placeholder='All entities' capitalize={false} style={{ minWidth: '180px' }} />
    </FormRow>
  )
}
function PeriodPicker({ fys, fyId, setFyId, dateFrom, setDateFrom, dateTo, setDateTo, asAt }) {
  return (
    <>
      {!asAt && (
        <FormRow label='Financial Year'>
          <Select value={fyId} onChange={e => setFyId(e.target.value)} style={{ minWidth: '150px' }}>
            <option value=''>All time</option>
            {fys.map(f => <option key={f.id} value={f.id}>{f.name}</option>)}
          </Select>
        </FormRow>
      )}
      {!asAt && <FormRow label='From Date'><input type='date' value={dateFrom} onChange={e => setDateFrom(e.target.value)} style={dateInput} /></FormRow>}
      <FormRow label={asAt ? 'As at' : 'To Date'}><input type='date' value={dateTo} onChange={e => setDateTo(e.target.value)} style={dateInput} /></FormRow>
    </>
  )
}
function ErrorBox({ error }) {
  return error ? <div style={{ padding: '12px 14px', background: '#fbeaea', color: C.danger, borderRadius: '6px', fontSize: '13px' }}>Report could not be loaded: {error}</div> : null
}
function Empty({ children }) {
  return <div style={{ textAlign: 'center', padding: '48px', color: C.textMuted, fontSize: '13px' }}>{children}</div>
}
// default entity pre-selected once (same behaviour as the old single-entity reports)
function useEntityDefault(defaultEntityId) {
  const [ids, setIds] = useState([])
  const [done, setDone] = useState(false)
  useEffect(() => { if (defaultEntityId && !done) { setIds([defaultEntityId]); setDone(true) } }, [defaultEntityId]) // eslint-disable-line react-hooks/exhaustive-deps
  return [ids, setIds]
}
async function lookups() {
  const [{ data: parties }, moneyAccounts] = await Promise.all([
    supabase.from('parties').select('id,name').eq('is_deleted', false),
    fetchMoneyAccounts(),
  ])
  return { parties: parties || [], moneyAccounts }
}
const entityTitle = (ids, entities) => ids.length === 0 ? 'All entities'
  : ids.length <= 3 ? ids.map(id => { const e = entities.find(x => x.id === id); return e ? (e.short_name || e.name) : '' }).join(', ') : `${ids.length} entities`

// ── P&L ───────────────────────────────────────────────────────────────────────
export function GLProfitLoss({ entities, fys, defaultEntityId }) {
  const [entityIds, setEntityIds] = useEntityDefault(defaultEntityId)
  const [fyId, setFyId] = useState(''); const [dateFrom, setDateFrom] = useState(''); const [dateTo, setDateTo] = useState('')
  const [data, setData] = useState(null); const [loading, setLoading] = useState(false); const [error, setError] = useState('')

  async function run() {
    setLoading(true); setError('')
    const range = rangeOf(fys.find(f => f.id === fyId), dateFrom, dateTo)
    const [{ data: lines, error: e }, lk] = await Promise.all([fetchGL({ entityIds, ...range }), lookups()])
    if (e) { setError(e.message); setData(null); setLoading(false); return }
    const pl = profitAndLoss(lines || [], makeNamer({ entities, ...lk }))
    setData({ ...pl, range }); setLoading(false)
  }
  function exportCsv() {
    if (!data) return
    downloadCSV(`pl_${today()}.csv`, ['line', 'amount'], [
      ...Object.entries(data.salesDetail).map(([k, v]) => ({ line: k, amount: v })),
      { line: 'Net Sales', amount: data.sales }, { line: 'Purchases', amount: data.purchases },
      { line: 'Gross Profit', amount: data.grossProfit }, { line: 'Other Income (discounts received)', amount: data.otherIncome },
      ...Object.entries(data.expenseByType).map(([k, v]) => ({ line: `Expense: ${k}`, amount: v })),
      { line: 'Total Expenses', amount: data.expenses }, { line: 'Net Profit', amount: data.netProfit },
    ])
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
      <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap', alignItems: 'flex-end' }}>
        <EntityPicker entities={entities} value={entityIds} onChange={setEntityIds} />
        <PeriodPicker {...{ fys, fyId, setFyId, dateFrom, setDateFrom, dateTo, setDateTo }} />
        <RunButton onClick={run} loading={loading} />
        <Btn variant='ghost' onClick={exportCsv} disabled={!data}>↓ Export CSV</Btn>
      </div>
      <ErrorBox error={error} />
      {data && (
        <>
          <div style={{ fontSize: '12px', color: C.textSoft }}>{entityTitle(entityIds, entities)} · {periodText(data.range)} · from the ledger (drafts and cancelled excluded)</div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px,1fr))', gap: '12px' }}>
            <StatCard label='Net Sales' value={formatINR(data.sales)} />
            <StatCard label='Purchases' value={formatINR(data.purchases)} />
            <StatCard label='Gross Profit' value={formatINR(data.grossProfit)} color={data.grossProfit >= 0 ? C.success : C.danger} />
            <StatCard label='Expenses' value={formatINR(data.expenses)} color={C.warning} sub={data.otherIncome ? `Other income ${formatINR(data.otherIncome)}` : undefined} />
            <StatCard label='Net Profit' value={formatINR(data.netProfit)} color={data.netProfit >= 0 ? C.success : C.danger} sub={data.sales > 0 ? `${((data.netProfit / data.sales) * 100).toFixed(1)}% margin` : undefined} />
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px,1fr))', gap: '16px' }}>
            <Card style={{ padding: '16px' }}>
              <div style={{ fontWeight: 700, fontSize: '13px', marginBottom: '12px' }}>Sales</div>
              {Object.entries(data.salesDetail).filter(([, v]) => v).map(([k, v]) => (
                <div key={k} style={{ display: 'flex', justifyContent: 'space-between', padding: '6px 0', borderBottom: `1px solid ${C.border}`, fontSize: '13px' }}>
                  <span style={{ color: C.textMid }}>{k}</span><span style={{ fontWeight: 600 }}>{formatINR(v)}</span>
                </div>
              ))}
            </Card>
            {Object.keys(data.expenseByType).length > 0 && (
              <Card style={{ padding: '16px' }}>
                <div style={{ fontWeight: 700, fontSize: '13px', marginBottom: '12px' }}>Expense Breakdown</div>
                {Object.entries(data.expenseByType).sort((a, b) => b[1] - a[1]).map(([type, amount]) => (
                  <div key={type} style={{ display: 'flex', justifyContent: 'space-between', padding: '6px 0', borderBottom: `1px solid ${C.border}`, fontSize: '13px' }}>
                    <span style={{ color: C.textMid }}>{type}</span><span style={{ fontWeight: 600 }}>{formatINR(amount)}</span>
                  </div>
                ))}
              </Card>
            )}
          </div>
        </>
      )}
      {!loading && !error && !data && <Empty>Pick entities and a period, then Run Report.</Empty>}
    </div>
  )
}

// ── Trial Balance ───────────────────────────────────────────────────────────────
export function TrialBalanceReport({ entities, fys, defaultEntityId }) {
  const [entityIds, setEntityIds] = useEntityDefault(defaultEntityId)
  const [fyId, setFyId] = useState(''); const [dateFrom, setDateFrom] = useState(''); const [dateTo, setDateTo] = useState('')
  const [data, setData] = useState(null); const [loading, setLoading] = useState(false); const [error, setError] = useState('')

  async function run() {
    setLoading(true); setError('')
    const range = rangeOf(fys.find(f => f.id === fyId), dateFrom, dateTo)
    // P&L accounts cover the period; balance-sheet accounts are as at the end date
    const [{ data: lines, error: e }, lk] = await Promise.all([fetchGL({ entityIds, end: range.end }), lookups()])
    if (e) { setError(e.message); setData(null); setLoading(false); return }
    const namer = makeNamer({ entities, ...lk })
    const inPeriod = l => !range.start || l.entry_date >= range.start
    const tb = trialBalance((lines || []).filter(l => ['SALES', 'SALES_SERVICE', 'SALES_RETURNS', 'DISCOUNT_RECEIVED', 'PURCHASES', 'PURCHASES_SERVICE', 'PURCHASE_RETURNS', 'DISCOUNT_ALLOWED', 'ROUND_OFF'].includes(l.account) || l.account.startsWith('EXP:') ? inPeriod(l) : true), namer)
    // earlier years' profit, when a period start is set, sits in one line
    const before = range.start ? profitAndLoss((lines || []).filter(l => l.entry_date < range.start), namer).netProfit : 0
    if (before) { tb.rows.push({ key: 'PRIOR', name: 'Profit & Loss b/f (before period)', group: 'Other', dr: before < 0 ? -before : 0, cr: before > 0 ? before : 0 }); tb.totalDr += before < 0 ? -before : 0; tb.totalCr += before > 0 ? before : 0 }
    setData({ ...tb, range }); setLoading(false)
  }
  function exportCsv() {
    if (!data) return
    downloadCSV(`trial_balance_${today()}.csv`, ['group', 'account', 'debit', 'credit'], [
      ...data.rows.map(r => ({ group: r.group, account: r.name, debit: r.dr || '', credit: r.cr || '' })),
      { group: '', account: 'Total', debit: data.totalDr, credit: data.totalCr },
    ])
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
      <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap', alignItems: 'flex-end' }}>
        <EntityPicker entities={entities} value={entityIds} onChange={setEntityIds} />
        <PeriodPicker {...{ fys, fyId, setFyId, dateFrom, setDateFrom, dateTo, setDateTo }} />
        <RunButton onClick={run} loading={loading} />
        <Btn variant='ghost' onClick={exportCsv} disabled={!data}>↓ Export CSV</Btn>
      </div>
      <ErrorBox error={error} />
      {data && (
        <Card>
          <div style={{ textAlign: 'center', padding: '12px' }}>
            <div style={{ fontWeight: 700 }}>{entityTitle(entityIds, entities)}</div>
            <div style={{ fontSize: '12px', color: C.textSoft }}>Trial Balance · {periodText(data.range)}</div>
          </div>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead><tr><th style={th}>Particulars</th><th style={{ ...th, textAlign: 'right' }}>Debit</th><th style={{ ...th, textAlign: 'right' }}>Credit</th></tr></thead>
            <tbody>
              {data.rows.map((r, i) => {
                const head = r.group !== data.rows[i - 1]?.group ? <tr key={`g-${r.group}`}><td style={grp} colSpan={3}>{r.group}</td></tr> : null
                return [head, (
                  <tr key={r.key}><td style={{ ...td, paddingLeft: '28px' }}>{r.name}</td><td style={tdr}>{r.dr ? formatINR(r.dr) : ''}</td><td style={tdr}>{r.cr ? formatINR(r.cr) : ''}</td></tr>
                )]
              })}
              <tr><td style={grp}>Total</td><td style={{ ...grp, textAlign: 'right' }}>{formatINR(data.totalDr)}</td><td style={{ ...grp, textAlign: 'right' }}>{formatINR(data.totalCr)}</td></tr>
            </tbody>
          </table>
          {Math.abs(data.totalDr - data.totalCr) > 0.5 && <div style={{ padding: '10px 12px', color: C.danger, fontSize: '12px' }}>Debit and credit differ by {formatINR(Math.abs(data.totalDr - data.totalCr))} — tell Claude/admin, the ledger should always balance.</div>}
        </Card>
      )}
      {!loading && !error && !data && <Empty>Pick entities and a period, then Run Report.</Empty>}
    </div>
  )
}

// ── Balance Sheet ─────────────────────────────────────────────────────────────
function BalanceSide({ title, groups, extra, total }) {
  return (
    <Card>
      <table style={{ width: '100%', borderCollapse: 'collapse' }}>
        <thead><tr><th style={th}>{title}</th><th style={{ ...th, textAlign: 'right' }}>Amount</th></tr></thead>
        <tbody>
          {groups.map(g => [
            <tr key={g.group}><td style={grp}>{g.group}</td><td style={{ ...grp, textAlign: 'right' }}>{formatINR(g.total)}</td></tr>,
            ...g.rows.map(r => <tr key={r.key}><td style={{ ...td, paddingLeft: '28px', color: C.textMid }}>{r.name}</td><td style={tdr}>{formatINR(r.amount)}</td></tr>),
          ])}
          {extra}
          <tr><td style={grp}>Total</td><td style={{ ...grp, textAlign: 'right' }}>{formatINR(total)}</td></tr>
        </tbody>
      </table>
    </Card>
  )
}

export function BalanceSheetReport({ entities, defaultEntityId }) {
  const [entityIds, setEntityIds] = useEntityDefault(defaultEntityId)
  const [dateTo, setDateTo] = useState(today())
  const [data, setData] = useState(null); const [loading, setLoading] = useState(false); const [error, setError] = useState('')

  async function run() {
    setLoading(true); setError('')
    const [{ data: lines, error: e }, lk] = await Promise.all([fetchGL({ entityIds, end: dateTo || null }), lookups()])
    if (e) { setError(e.message); setData(null); setLoading(false); return }
    setData(balanceSheet(lines || [], makeNamer({ entities, ...lk }))); setLoading(false)
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
      <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap', alignItems: 'flex-end' }}>
        <EntityPicker entities={entities} value={entityIds} onChange={setEntityIds} />
        <PeriodPicker asAt dateTo={dateTo} setDateTo={setDateTo} />
        <RunButton onClick={run} loading={loading} />
      </div>
      <ErrorBox error={error} />
      {data && (
        <>
          <div style={{ fontSize: '12px', color: C.textSoft }}>
            {entityTitle(entityIds, entities)} · as at {dateTo ? fmtDate(dateTo) : 'today'} · stock is not valued in the ledger yet, and there are no opening balances — figures start from the first record in the system.
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(340px,1fr))', gap: '16px', alignItems: 'start' }}>
            <BalanceSide title='Liabilities' groups={data.liabilities} total={data.totalLiabilities}
              extra={<tr><td style={grp}>Profit & Loss (to date)</td><td style={{ ...grp, textAlign: 'right', color: data.profit < 0 ? C.danger : undefined }}>{formatINR(data.profit)}</td></tr>} />
            <BalanceSide title='Assets' groups={data.assets} total={data.totalAssets} />
          </div>
        </>
      )}
      {!loading && !error && !data && <Empty>Pick entities and a date, then Run Report.</Empty>}
    </div>
  )
}

// ── Party / entity ledger (Tally statement of the PARTY account) ────────────────
// mode 'party': counterparties from the parties master (vendors like Saket)
// mode 'entity': counterparties that are entities (intercompany, customers)
export function GLPartyLedger({ entities, parties, fys, mode = 'party', defaultEntityId }) {
  const [entityIds, setEntityIds] = useState([])
  const [defaulted, setDefaulted] = useState(false)
  useEffect(() => { if (mode === 'entity' && defaultEntityId && !defaulted) { setEntityIds([defaultEntityId]); setDefaulted(true) } }, [defaultEntityId]) // eslint-disable-line react-hooks/exhaustive-deps
  const [cpIds, setCpIds] = useState([])
  const [fyId, setFyId] = useState(''); const [dateFrom, setDateFrom] = useState(''); const [dateTo, setDateTo] = useState('')
  const [ledger, setLedger] = useState(null); const [loading, setLoading] = useState(false); const [error, setError] = useState('')
  const cpList = mode === 'party' ? parties.map(p => ({ value: p.id, label: p.name })) : entities.map(e => ({ value: e.id, label: e.short_name || e.name }))

  async function run() {
    setLoading(true); setError('')
    const range = rangeOf(fys.find(f => f.id === fyId), dateFrom, dateTo)
    const [{ data: lines, error: e }, lk] = await Promise.all([
      fetchGL({ entityIds, end: range.end, account: 'PARTY', ...(mode === 'party' ? { cpPartyIds: cpIds } : { cpEntityIds: cpIds }) }),
      lookups(),
    ])
    if (e) { setError(e.message); setLedger(null); setLoading(false); return }
    const mine = (lines || []).filter(l => mode === 'party' ? !!l.cp_party_id : !!l.cp_entity_id)
    const { map, error: ce } = await fetchContra(mine.filter(l => !range.start || l.entry_date >= range.start))
    if (ce) { setError(ce.message); setLedger(null); setLoading(false); return }
    const namer = makeNamer({ entities, ...lk })
    const st = statement({ lines: mine, start: range.start, namer, contraByVoucher: map, showEntity: entityIds.length !== 1 })
    // with several counterparties, say whose line it is
    if (cpIds.length !== 1) st.rows.forEach(r => { r.note = [namer.counterparty(r.line), r.note].filter(Boolean).join(' · ') })
    const label = cpIds.length === 0 ? (mode === 'party' ? 'All parties' : 'All entities')
      : cpIds.length <= 3 ? cpIds.map(id => cpList.find(c => c.value === id)?.label).filter(Boolean).join(', ') : `${cpIds.length} selected`
    setLedger({ title: entityTitle(entityIds, entities), account: label, period: periodText(range), opening: st.opening, rows: st.rows })
    setLoading(false)
  }
  function exportCsv() {
    if (!ledger) return
    const t = ledgerTotals(ledger)
    downloadCSV(`${mode}_ledger_${today()}.csv`, ['date', 'particulars', 'note', 'vch_type', 'vch_no', 'debit', 'credit'], [
      { date: '', particulars: 'Opening Balance', debit: t.opening > 0 ? t.opening : '', credit: t.opening < 0 ? -t.opening : '' },
      ...ledger.rows.map(r => ({ date: r.date, particulars: r.particulars, note: r.note, vch_type: r.vchType, vch_no: r.vchNo, debit: r.dr || '', credit: r.cr || '' })),
      { date: '', particulars: 'Current Total', debit: t.totalDr, credit: t.totalCr },
      { date: '', particulars: `Closing Balance (${t.closing >= 0 ? 'Dr' : 'Cr'})`, debit: t.closing >= 0 ? t.closing : '', credit: t.closing < 0 ? -t.closing : '' },
    ])
  }
  const closing = ledger ? ledgerTotals(ledger).closing : 0
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
      <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap', alignItems: 'flex-end' }}>
        <EntityPicker entities={entities} value={entityIds} onChange={setEntityIds} />
        <FormRow label={mode === 'party' ? 'Party' : 'Counterparty Entity'}>
          <MultiSelectDropdown options={cpList} selected={cpIds} onChange={setCpIds} placeholder={mode === 'party' ? 'All parties' : 'All entities'} capitalize={false} style={{ minWidth: '200px' }} />
        </FormRow>
        <PeriodPicker {...{ fys, fyId, setFyId, dateFrom, setDateFrom, dateTo, setDateTo }} />
        <RunButton onClick={run} loading={loading} />
        <LedgerExportButtons ledger={ledger} onError={setError} />
        <Btn variant='ghost' onClick={exportCsv} disabled={!ledger}>↓ CSV</Btn>
      </div>
      <ErrorBox error={error} />
      {ledger && (
        <>
          <div style={{ fontSize: '12px', color: C.textSoft }}>
            {closing < 0 ? `Credit closing balance — ${formatINR(-closing)} we owe.` : closing > 0 ? `Debit closing balance — ${formatINR(closing)} owed to us / paid in advance.` : 'Settled — nothing outstanding.'}
          </div>
          <TallyLedgerTable ledger={ledger} />
        </>
      )}
      {!loading && !error && !ledger && <Empty>Pick entities and {mode === 'party' ? 'parties' : 'counterparties'} (leave blank for all), then Run Report.</Empty>}
    </div>
  )
}

// ── Any account (bank, GST, TDS, expense head…) ──────────────────────────────────
export function AccountStatement({ entities, fys, defaultEntityId }) {
  const [entityId, setEntityId] = useState('')
  useEffect(() => { if (defaultEntityId && !entityId) setEntityId(defaultEntityId) }, [defaultEntityId]) // eslint-disable-line react-hooks/exhaustive-deps
  const [accounts, setAccounts] = useState([])
  const [accKey, setAccKey] = useState('')
  const [fyId, setFyId] = useState(''); const [dateFrom, setDateFrom] = useState(''); const [dateTo, setDateTo] = useState('')
  const [ledger, setLedger] = useState(null); const [loading, setLoading] = useState(false); const [error, setError] = useState('')
  const [names, setNames] = useState(null)

  // accounts this entity has used (from its trial balance), excluding parties — use Party Ledger for those
  useEffect(() => {
    if (!entityId) { setAccounts([]); return }
    let cancelled = false
    Promise.all([fetchGL({ entityIds: [entityId] }), lookups()]).then(([{ data: lines }, lk]) => {
      if (cancelled) return
      const namer = makeNamer({ entities, ...lk })
      setNames(namer)
      const seen = new Map()
      for (const l of lines || []) if (l.account !== 'PARTY') { const k = accountKey(l); if (!seen.has(k)) seen.set(k, { key: k, sample: l, name: namer.account(l) }) }
      setAccounts([...seen.values()].sort((a, b) => a.name.localeCompare(b.name)))
    })
    return () => { cancelled = true }
  }, [entityId]) // eslint-disable-line react-hooks/exhaustive-deps

  async function run() {
    const acc = accounts.find(a => a.key === accKey)
    if (!acc || !names) return
    setLoading(true); setError('')
    const range = rangeOf(fys.find(f => f.id === fyId), dateFrom, dateTo)
    const s = acc.sample
    const { data: lines, error: e } = await fetchGL({ entityIds: [entityId], end: range.end, account: s.account,
      ...(s.account === 'BANK' ? { moneyAccountId: s.money_account_id || 'unassigned' } : {}) })
    if (e) { setError(e.message); setLedger(null); setLoading(false); return }
    const { map } = await fetchContra((lines || []).filter(l => !range.start || l.entry_date >= range.start))
    const st = statement({ lines: lines || [], start: range.start, namer: names, contraByVoucher: map })
    setLedger({ title: entityTitle([entityId], entities), account: acc.name, period: periodText(range), opening: st.opening, rows: st.rows })
    setLoading(false)
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
      <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap', alignItems: 'flex-end' }}>
        <FormRow label='Entity'>
          <Select value={entityId} onChange={e => { setEntityId(e.target.value); setAccKey(''); setLedger(null) }} style={{ minWidth: '170px' }}>
            <option value=''>Select entity</option>
            {entities.map(e => <option key={e.id} value={e.id}>{e.short_name || e.name}</option>)}
          </Select>
        </FormRow>
        <FormRow label='Account'>
          <Select value={accKey} onChange={e => setAccKey(e.target.value)} style={{ minWidth: '220px' }} disabled={!accounts.length}>
            <option value=''>{entityId ? (accounts.length ? 'Select account' : 'No entries yet') : 'Pick an entity first'}</option>
            {accounts.map(a => <option key={a.key} value={a.key}>{a.name}</option>)}
          </Select>
        </FormRow>
        <PeriodPicker {...{ fys, fyId, setFyId, dateFrom, setDateFrom, dateTo, setDateTo }} />
        <RunButton onClick={run} loading={loading} disabled={!accKey} />
        <LedgerExportButtons ledger={ledger} onError={setError} />
      </div>
      <ErrorBox error={error} />
      {ledger && <TallyLedgerTable ledger={ledger} />}
      {!loading && !error && !ledger && <Empty>Pick an entity and an account (bank, GST, TDS, an expense head…), then Run Report. For parties use Party Ledger.</Empty>}
    </div>
  )
}
