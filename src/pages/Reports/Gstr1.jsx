// Reports → Compliance → GSTR-1
//
// One seller entity, one month (or any date range): builds the GSTR-1 tables
// (b2b, b2cl, b2cs, cdnr, hsn b2b/b2c, docs) from that entity's sales and
// service invoices and its credit/debit notes, shows the totals, and
// downloads an Excel workbook laid out like the GST offline tool.
// Auto-created purchase mirrors are excluded (they are the buyer's copy).
import { useState, useEffect } from 'react'
import { supabase } from '../../supabaseClient'
import { fetchAllPages, excludeAutoPurchaseMirrors } from '../../utils/query'
import { C, Card, FormRow, Select, StatCard, Btn } from '../../components/UI/index'
import { formatINR } from '../../utils/money'
import { today, fmtDate } from '../../utils/dates'
import { buildGstr1, gstr1WorkbookXML, GSTR1_HEADERS, GSTR1_SHEETS, B2CL_LIMIT } from '../../utils/gstr1'

function monthRange(ym) {
  const [y, m] = ym.split('-').map(Number)
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate()
  return { start: `${ym}-01`, end: `${ym}-${String(last).padStart(2, '0')}` }
}
function lastMonth() {
  const d = new Date(); d.setDate(1); d.setMonth(d.getMonth() - 1)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}
const sum = (rows, k) => rows.reduce((s, r) => s + (Number(r[k]) || 0), 0)

export default function Gstr1({ entities, defaultEntityId }) {
  const [entityId, setEntityId] = useState('')
  useEffect(() => { if (defaultEntityId && !entityId) setEntityId(defaultEntityId) }, [defaultEntityId]) // eslint-disable-line react-hooks/exhaustive-deps
  const [month, setMonth]     = useState(lastMonth())
  const [data, setData]       = useState(null)
  const [loading, setLoading] = useState(false)
  const [error, setError]     = useState('')

  async function runReport() {
    if (!entityId || !month) return
    setLoading(true); setError('')
    const { start, end } = monthRange(month)
    const [{ data: seller }, invRes, noteRes] = await Promise.all([
      supabase.from('entities').select('id,name,short_name,gstin,state_code').eq('id', entityId).single(),
      fetchAllPages(() => excludeAutoPurchaseMirrors(supabase.from('invoices')
        .select('id,invoice_no,invoice_date,invoice_type,total_amount,is_interstate,status,buyer:buyer_entity_id(name,gstin,state_code)')
        .eq('seller_entity_id', entityId).eq('is_deleted', false).in('invoice_type', ['sales', 'service'])
        .gte('invoice_date', start).lte('invoice_date', end)).order('invoice_date').order('invoice_no')),
      fetchAllPages(() => supabase.from('credit_debit_notes')
        .select('id,note_no,note_date,note_type,total_amount,taxable_amount,status,receiver:receiver_entity_id(name,gstin,state_code)')
        .eq('issuer_entity_id', entityId).eq('is_deleted', false)
        .gte('note_date', start).lte('note_date', end).order('note_date')),
    ])
    const err = invRes.error || noteRes.error
    if (err) { setError(err.message); setData(null); setLoading(false); return }
    const invs = invRes.data || [], notes = noteRes.data || []

    // lines, in batches of 100 ids
    const linesBy = async (table, fk, ids, extra = '') => {
      const out = {}
      for (let i = 0; i < ids.length; i += 100) {
        const { data: ls, error: e } = await supabase.from(table)
          .select(`${fk},hsn_code,description,${extra}qty,unit,gst_rate,taxable_amount,cgst_amount,sgst_amount,igst_amount,total_amount`)
          .in(fk, ids.slice(i, i + 100))
        if (e) throw e
        for (const l of ls || []) (out[l[fk]] ||= []).push(l)
      }
      return out
    }
    let invLines, noteLines
    try {
      invLines  = await linesBy('invoice_lines', 'invoice_id', invs.map(i => i.id), 'product_name,')
      noteLines = notes.length ? await linesBy('credit_debit_note_lines', 'note_id', notes.map(n => n.id)).catch(() => ({})) : {}
    } catch (e) { setError(e.message); setLoading(false); return }

    const built = buildGstr1({
      seller: seller || {},
      invoices: invs.map(i => ({ ...i, lines: invLines[i.id] || [] })),
      notes: notes.map(n => ({ ...n, lines: noteLines[n.id] || [] })),
    })
    // invoices with no lines would silently vanish from b2b/b2cs — list them
    for (const i of invs) if (i.status !== 'cancelled' && i.status !== 'draft' && !(invLines[i.id] || []).length) {
      built.skipped.push({ type: 'Invoice has no line items', no: i.invoice_no, date: i.invoice_date, value: i.total_amount })
    }
    for (const i of invs) if (i.status === 'draft') built.skipped.push({ type: 'Draft invoice — not reported', no: i.invoice_no, date: i.invoice_date, value: i.total_amount })
    setData({ ...built, seller, month, start, end, invoiceCount: invs.length })
    setLoading(false)
  }

  function download() {
    if (!data) return
    const xml = gstr1WorkbookXML(data, GSTR1_HEADERS)
    const url = URL.createObjectURL(new Blob([xml], { type: 'application/vnd.ms-excel' }))
    const a = document.createElement('a')
    a.href = url
    a.download = `GSTR1_${(data.seller?.gstin || data.seller?.short_name || 'entity').replace(/[^A-Z0-9]+/gi, '')}_${data.month}_${today()}.xls`
    document.body.appendChild(a); a.click(); a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  const th = { padding: '8px 12px', fontSize: '11px', fontWeight: 700, color: C.textSoft, textTransform: 'uppercase', textAlign: 'left', borderBottom: `1px solid ${C.border}`, background: C.bg }
  const td = { padding: '8px 12px', fontSize: '13px', borderBottom: `1px solid ${C.border}` }
  const tdr = { ...td, textAlign: 'right' }

  const summary = data ? [
    ['B2B (registered)', data.b2b, 'Taxable Value', new Set(data.b2b.map(r => r['Invoice Number'])).size],
    [`B2CL (unregistered, inter-state > ${formatINR(B2CL_LIMIT)})`, data.b2cl, 'Taxable Value', new Set(data.b2cl.map(r => r['Invoice Number'])).size],
    ['B2CS (other unregistered)', data.b2cs, 'Taxable Value', null],
    ['CDNR (notes to registered)', data.cdnr, 'Taxable Value', new Set(data.cdnr.map(r => r['Note Number'])).size],
    ['HSN — B2B', data.hsnB2b, 'Taxable Value', null],
    ['HSN — B2C', data.hsnB2c, 'Taxable Value', null],
  ] : []

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
      <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap', alignItems: 'flex-end' }}>
        <FormRow label='Seller Entity'>
          <Select value={entityId} onChange={e => setEntityId(e.target.value)} style={{ minWidth: '200px' }}>
            <option value=''>Select entity</option>
            {entities.map(e => <option key={e.id} value={e.id}>{e.short_name || e.name}</option>)}
          </Select>
        </FormRow>
        <FormRow label='Return Period'>
          <input type='month' value={month} onChange={e => setMonth(e.target.value)}
            style={{ padding: '8px 10px', border: `1.5px solid ${C.border}`, borderRadius: '6px', background: C.surface, fontSize: '13px', fontFamily: 'inherit' }} />
        </FormRow>
        <button data-ctrl-enter='' title='Ctrl+Enter' onClick={runReport} disabled={loading || !entityId}
          style={{ padding: '8px 18px', background: C.accent, color: '#f5f0e8', border: 'none', borderRadius: '6px', fontWeight: 600, fontSize: '13px', cursor: loading || !entityId ? 'not-allowed' : 'pointer', opacity: loading || !entityId ? 0.5 : 1 }}>
          {loading ? 'Building…' : 'Build GSTR-1'}
        </button>
        <Btn variant='ghost' onClick={download} disabled={!data}>↓ Excel (offline tool layout)</Btn>
      </div>

      {error && <div style={{ padding: '12px 14px', background: '#fbeaea', color: C.danger, borderRadius: '6px', fontSize: '13px' }}>GSTR-1 could not be built: {error}</div>}

      {data && (
        <>
          <div style={{ fontSize: '12px', color: C.textSoft }}>
            {data.seller?.short_name || data.seller?.name} · GSTIN {data.seller?.gstin || '— (not set on the entity)'} · {fmtDate(data.start)} to {fmtDate(data.end)} · {data.invoiceCount} invoice(s) in period
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(160px,1fr))', gap: '12px' }}>
            <StatCard label='Taxable (B2B+B2CL+B2CS)' value={formatINR(sum(data.b2b, 'Taxable Value') + sum(data.b2cl, 'Taxable Value') + sum(data.b2cs, 'Taxable Value'))} />
            <StatCard label='IGST' value={formatINR(sum(data.hsnB2b, 'Integrated Tax Amount') + sum(data.hsnB2c, 'Integrated Tax Amount'))} />
            <StatCard label='CGST' value={formatINR(sum(data.hsnB2b, 'Central Tax Amount') + sum(data.hsnB2c, 'Central Tax Amount'))} />
            <StatCard label='SGST' value={formatINR(sum(data.hsnB2b, 'State/UT Tax Amount') + sum(data.hsnB2c, 'State/UT Tax Amount'))} />
          </div>
          <Card>
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead><tr><th style={th}>Table</th><th style={{ ...th, textAlign: 'right' }}>Documents</th><th style={{ ...th, textAlign: 'right' }}>Rows</th><th style={{ ...th, textAlign: 'right' }}>Taxable Value</th></tr></thead>
              <tbody>
                {summary.map(([label, rows, k, docs]) => (
                  <tr key={label}><td style={td}>{label}</td><td style={tdr}>{docs ?? '—'}</td><td style={tdr}>{rows.length}</td><td style={tdr}>{formatINR(sum(rows, k))}</td></tr>
                ))}
                <tr><td style={td}>Docs issued</td><td style={tdr}>{data.docs.reduce((s, d) => s + d['Total Number'], 0)}</td><td style={tdr}>{data.docs.length}</td><td style={tdr}>—</td></tr>
              </tbody>
            </table>
          </Card>
          {data.skipped.length > 0 && (
            <Card>
              <div style={{ padding: '10px 12px', fontWeight: 700, fontSize: '13px', color: C.warning }}>Check these — not in the export ({data.skipped.length})</div>
              <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                <tbody>
                  {data.skipped.map((s, i) => (
                    <tr key={i}><td style={td}>{s.type}</td><td style={{ ...td, fontFamily: 'monospace' }}>{s.no || '(no number)'}</td><td style={td}>{fmtDate(s.date)}</td><td style={tdr}>{formatINR(s.value)}</td></tr>
                  ))}
                </tbody>
              </table>
            </Card>
          )}
          <div style={{ fontSize: '12px', color: C.textMuted }}>
            Sheets in the workbook: {GSTR1_SHEETS.map(s => s[0]).join(', ')}. Paste each into the matching sheet of the GST offline tool and check before filing.
          </div>
        </>
      )}
      {!loading && !error && !data && (
        <div style={{ textAlign: 'center', padding: '48px', color: C.textMuted, fontSize: '13px' }}>Pick the seller entity and month, then Build GSTR-1.</div>
      )}
    </div>
  )
}
