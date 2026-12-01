// Settings → Edit History
//
// Reads audit_log (written by the database trigger in migration 066): every
// add / edit / delete on invoices, notes, expenses, payments, journal, TDS,
// stock adjustments, entities and parties. For edits only the changed fields
// are stored, shown here as old → new.
import { useState, useEffect, useCallback } from 'react'
import { supabase } from '../../supabaseClient'
import { C, Card, Btn, Input, MultiSelectDropdown, Toast } from '../../components/UI/index'
import { exportRows } from '../../utils/exportCsv'

const TABLE_LABELS = {
  invoices: 'Invoice', invoice_lines: 'Invoice line', proforma_invoices: 'PI', purchase_orders: 'PO',
  credit_debit_notes: 'Credit/Debit Note', expenses: 'Expense', party_payments: 'Party Payment',
  invoice_payments: 'Invoice Payment', entity_payments: 'Entity Payment', invoice_setoffs: 'Journal',
  tds_tcs_entries: 'TDS/TCS', stock_adjustments: 'Stock Adjustment',
  bill_discounting_events: 'Bill Discounting', bill_discounting_repayments: 'BD Repayment',
  entities: 'Entity', parties: 'Party',
}
const ACTIONS = [{ value: 'insert', label: 'Added' }, { value: 'update', label: 'Edited' }, { value: 'delete', label: 'Deleted' }]
const ACTION_COLOR = { insert: C.success, update: C.info, delete: C.danger }
// noise that isn't worth showing in the change list
const HIDDEN = new Set(['id', 'created_at', 'updated_at', 'created_by', 'updated_by'])
const PAGE = 200

function show(v) {
  if (v === null || v === undefined || v === '') return '—'
  if (typeof v === 'object') return JSON.stringify(v)
  return String(v)
}
function changeLines(row) {
  const c = row.changes || {}
  if (row.action === 'update') {
    return Object.entries(c).filter(([k]) => !HIDDEN.has(k)).map(([k, v]) => `${k}: ${show(v?.old)} → ${show(v?.new)}`)
  }
  // insert / hard delete: the whole row — show only the fields that carry a value
  return Object.entries(c).filter(([k, v]) => !HIDDEN.has(k) && v !== null && v !== '' && v !== false).slice(0, 12).map(([k, v]) => `${k}: ${show(v)}`)
}

export default function EditHistory() {
  const [rows, setRows]         = useState([])
  const [users, setUsers]       = useState({})
  const [loading, setLoading]   = useState(true)
  const [more, setMore]         = useState(false)
  const [tables, setTables]     = useState([])
  const [actions, setActions]   = useState([])
  const [search, setSearch]     = useState('')
  const [dateFrom, setDateFrom] = useState('')
  const [dateTo, setDateTo]     = useState('')
  const [toast, setToast]       = useState(null)

  const load = useCallback(async (offset = 0) => {
    setLoading(true)
    let q = supabase.from('audit_log')
      .select('id,created_at,user_id,action,table_name,record_id,record_no,changes,entity:entity_id(name,short_name)')
      .order('created_at', { ascending: false }).range(offset, offset + PAGE - 1)
    if (tables.length)  q = q.in('table_name', tables)
    if (actions.length) q = q.in('action', actions)
    if (dateFrom)       q = q.gte('created_at', dateFrom)
    if (dateTo)         q = q.lte('created_at', `${dateTo}T23:59:59`)
    if (search.trim())  q = q.ilike('record_no', `%${search.trim()}%`)
    const { data, error } = await q
    if (error) { setToast({ message: error.message, type: 'error' }); setLoading(false); return }
    setRows(r => offset === 0 ? (data || []) : [...r, ...(data || [])])
    setMore((data || []).length === PAGE)
    const ids = [...new Set((data || []).map(d => d.user_id).filter(Boolean))]
    if (ids.length) {
      const { data: ps } = await supabase.from('profiles').select('id,full_name,email').in('id', ids)
      setUsers(u => ({ ...u, ...Object.fromEntries((ps || []).map(p => [p.id, p.full_name || p.email])) }))
    }
    setLoading(false)
  }, [tables, actions, dateFrom, dateTo, search])
  useEffect(() => { load(0) }, [load])

  const th = { padding: '8px 12px', fontSize: '11px', fontWeight: 700, color: C.textSoft, textTransform: 'uppercase', textAlign: 'left', borderBottom: `1px solid ${C.border}`, background: C.bg, whiteSpace: 'nowrap' }
  const td = { padding: '8px 12px', fontSize: '12px', borderBottom: `1px solid ${C.border}`, verticalAlign: 'top' }

  function exportCsv() {
    const out = rows.map(r => ({
      when: new Date(r.created_at).toLocaleString('en-IN'), user: users[r.user_id] || '', action: r.action,
      record_type: TABLE_LABELS[r.table_name] || r.table_name, record_no: r.record_no || '',
      entity: r.entity?.short_name || r.entity?.name || '', changes: changeLines(r).join(' | '),
    }))
    if (!exportRows('edit_history', out)) setToast({ message: 'Nothing to export', type: 'error' })
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
      <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'center' }}>
        <Input value={search} onChange={e => setSearch(e.target.value)} placeholder='Document / invoice no…' style={{ maxWidth: '220px' }} />
        <MultiSelectDropdown options={Object.entries(TABLE_LABELS).map(([value, label]) => ({ value, label }))} selected={tables} onChange={setTables} placeholder='All record types' capitalize={false} />
        <MultiSelectDropdown options={ACTIONS} selected={actions} onChange={setActions} placeholder='All actions' capitalize={false} />
        <Input type='date' value={dateFrom} onChange={e => setDateFrom(e.target.value)} style={{ maxWidth: '160px' }} />
        <Input type='date' value={dateTo} onChange={e => setDateTo(e.target.value)} style={{ maxWidth: '160px' }} />
        <div style={{ flex: 1 }} />
        <Btn variant='ghost' onClick={exportCsv}>↓ Export CSV</Btn>
      </div>
      <Card>
        {!loading && rows.length === 0 ? (
          <div style={{ padding: '40px', textAlign: 'center', color: C.textMuted, fontSize: '13px' }}>No changes recorded yet. History starts from the day migration 066 is run.</div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead><tr>{['When', 'User', 'Action', 'Record', 'Entity', 'What changed'].map(h => <th key={h} style={th}>{h}</th>)}</tr></thead>
              <tbody>
                {rows.map(r => (
                  <tr key={r.id}>
                    <td style={{ ...td, whiteSpace: 'nowrap' }}>{new Date(r.created_at).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })}</td>
                    <td style={td}>{users[r.user_id] || <span style={{ color: C.textMuted }}>System</span>}</td>
                    <td style={{ ...td, fontWeight: 600, color: ACTION_COLOR[r.action] }}>{ACTIONS.find(a => a.value === r.action)?.label || r.action}</td>
                    <td style={td}><div>{TABLE_LABELS[r.table_name] || r.table_name}</div><div style={{ color: C.textSoft, fontFamily: 'monospace', fontSize: '11px' }}>{r.record_no || ''}</div></td>
                    <td style={td}>{r.entity?.short_name || r.entity?.name || '—'}</td>
                    <td style={{ ...td, fontSize: '11px', color: C.textSoft, lineHeight: 1.5 }}>
                      {changeLines(r).map((l, i) => <div key={i}>{l}</div>)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {loading && <div style={{ padding: '20px', textAlign: 'center', color: C.textMuted }}>Loading…</div>}
        {!loading && more && <div style={{ padding: '12px', textAlign: 'center' }}><Btn variant='ghost' onClick={() => load(rows.length)}>Load more</Btn></div>}
      </Card>
      {toast && <Toast message={toast.message} type={toast.type} onClose={() => setToast(null)} />}
    </div>
  )
}
