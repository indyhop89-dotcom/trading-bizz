// Orders → "All legs" view
//
// Flat table: one row per leg per invoice (tranche). A leg with several
// invoices gets one row each (Tranche 1/3, 2/3…); a leg with none gets one
// row with blanks. Follows the Orders list filters (search / status / dates),
// because it is given the already-filtered orders. Auto-created purchase
// mirrors are left out so a tranche is never counted twice.
import { useState, useEffect, useMemo } from 'react'
import { useNavigate } from 'react-router-dom'
import { supabase } from '../../supabaseClient'
import { C, Badge, Btn } from '../../components/UI/index'
import { fmtDate } from '../../utils/dates'
import { formatINR, formatQty } from '../../utils/money'
import { fetchAllPages, isAutoPurchaseMirror } from '../../utils/query'
import { exportRows } from '../../utils/exportCsv'

export default function LegsFlat({ orders, onToast }) {
  const navigate = useNavigate()
  const [legs, setLegs]         = useState([])
  const [invoices, setInvoices] = useState([])
  const [loading, setLoading]   = useState(true)

  const orderIds = useMemo(() => orders.map(o => o.id), [orders])
  const key = orderIds.join(',')

  useEffect(() => {
    let cancelled = false
    async function load() {
      setLoading(true)
      if (!orderIds.length) { setLegs([]); setInvoices([]); setLoading(false); return }
      const legRows = [], invRows = []
      for (let i = 0; i < orderIds.length; i += 100) {
        const ids = orderIds.slice(i, i + 100)
        const [{ data: ls }, { data: ivs }] = await Promise.all([
          fetchAllPages(() => supabase.from('order_legs')
            .select('id,order_id,leg_no,leg_type,movement_status,dispatch_date,delivery_date,from_entity:from_entity_id(name,short_name),to_entity:to_entity_id(name,short_name)')
            .in('order_id', ids).order('leg_no')),
          fetchAllPages(() => supabase.from('invoices')
            .select('id,order_id,order_leg_id,invoice_no,invoice_date,invoice_type,source_invoice_id,status,eway_bill_no,total_qty,taxable_amount,total_amount,outstanding_amount')
            .in('order_id', ids).eq('is_deleted', false).order('invoice_date')),
        ])
        legRows.push(...(ls || [])); invRows.push(...(ivs || []))
      }
      if (cancelled) return
      setLegs(legRows)
      setInvoices(invRows.filter(i => !isAutoPurchaseMirror(i)))
      setLoading(false)
    }
    load()
    return () => { cancelled = true }
  }, [key]) // eslint-disable-line react-hooks/exhaustive-deps

  const rows = useMemo(() => {
    const byLeg = {}
    for (const inv of invoices) if (inv.order_leg_id) (byLeg[inv.order_leg_id] ||= []).push(inv)
    const orderById = Object.fromEntries(orders.map(o => [o.id, o]))
    const out = []
    for (const o of orders) {
      const oLegs = legs.filter(l => l.order_id === o.id).sort((a, b) => a.leg_no - b.leg_no)
      for (const l of oLegs) {
        const invs = byLeg[l.id] || []
        if (!invs.length) out.push({ key: l.id, order: orderById[o.id], leg: l, inv: null, tranche: '' })
        invs.forEach((inv, i) => out.push({ key: `${l.id}-${inv.id}`, order: orderById[o.id], leg: l, inv, tranche: `${i + 1}/${invs.length}` }))
      }
    }
    return out
  }, [orders, legs, invoices])

  function exportCsv() {
    const flat = rows.map(r => ({
      order: r.order.name, order_no: r.order.order_no || '', description: r.order.description || '',
      leg: r.leg.leg_no, from: r.leg.from_entity?.short_name || r.leg.from_entity?.name || '', to: r.leg.to_entity?.short_name || r.leg.to_entity?.name || '',
      leg_type: r.leg.leg_type || '', movement: r.leg.movement_status || '', tranche: r.tranche,
      invoice_no: r.inv?.invoice_no || '', invoice_date: r.inv?.invoice_date || '', invoice_status: r.inv?.status || '',
      eway_bill_no: r.inv?.eway_bill_no || '', qty: r.inv?.total_qty ?? '', taxable: r.inv?.taxable_amount ?? '',
      total: r.inv?.total_amount ?? '', outstanding: r.inv?.outstanding_amount ?? '',
    }))
    if (!exportRows('order_legs_flat', flat)) onToast?.({ message: 'Nothing to export', type: 'error' })
  }

  const th = { padding: '8px 12px', textAlign: 'left', fontSize: '11px', fontWeight: 700, color: C.textSoft, textTransform: 'uppercase', letterSpacing: '0.05em', background: C.bg, borderBottom: `1px solid ${C.border}`, borderTop: `1px solid ${C.border}`, whiteSpace: 'nowrap' }
  const td = { padding: '8px 12px', borderBottom: `1px solid ${C.border}`, fontSize: '13px', verticalAlign: 'middle' }
  const tdr = { ...td, textAlign: 'right', whiteSpace: 'nowrap' }

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
        <span style={{ fontSize: '12px', color: C.textSoft }}>{loading ? 'Loading legs…' : `${rows.length} row(s) across ${new Set(rows.map(r => r.leg.id)).size} leg(s)`}</span>
        <Btn size='sm' variant='ghost' onClick={exportCsv} disabled={loading || !rows.length}>↓ Export CSV</Btn>
      </div>
      <div style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: '8px', overflow: 'hidden' }}>
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: '1200px' }}>
            <thead><tr>
              {['Order', 'Description', 'Leg', 'From → To', 'Movement', 'Tranche', 'Invoice', 'Date', 'Status', 'E-way Bill', 'Qty', 'Taxable', 'Total', 'Outstanding'].map((h, i) => (
                <th key={h} style={{ ...th, textAlign: i >= 10 ? 'right' : 'left' }}>{h}</th>
              ))}
            </tr></thead>
            <tbody>
              {!loading && rows.length === 0 && <tr><td colSpan={14} style={{ padding: '48px', textAlign: 'center', color: C.textMuted }}>No legs for these orders.</td></tr>}
              {rows.map((r, i) => (
                <tr key={r.key} style={{ background: i % 2 === 0 ? C.surface : '#faf6ed', cursor: 'pointer' }} onClick={() => navigate(r.inv ? `/invoices/${r.inv.id}` : `/orders/${r.order.id}`)}>
                  <td style={td}><div style={{ fontWeight: 600 }}>{r.order.name}</div>{r.order.order_no && <div style={{ fontSize: '11px', color: C.textMuted, fontFamily: 'monospace' }}>{r.order.order_no}</div>}</td>
                  <td style={{ ...td, color: C.textSoft, maxWidth: '220px' }}>{r.order.description || '—'}</td>
                  <td style={td}>{r.leg.leg_no}</td>
                  <td style={{ ...td, whiteSpace: 'nowrap' }}>{r.leg.from_entity?.short_name || r.leg.from_entity?.name || '—'} → {r.leg.to_entity?.short_name || r.leg.to_entity?.name || '—'}</td>
                  <td style={td}>{r.leg.movement_status ? <Badge status={r.leg.movement_status} /> : '—'}</td>
                  <td style={{ ...td, color: C.textSoft }}>{r.tranche || '—'}</td>
                  <td style={{ ...td, fontFamily: 'monospace', fontSize: '12px', color: r.inv ? C.info : C.textMuted }}>{r.inv?.invoice_no || 'Not invoiced'}</td>
                  <td style={{ ...td, whiteSpace: 'nowrap' }}>{r.inv ? fmtDate(r.inv.invoice_date) : ''}</td>
                  <td style={td}>{r.inv ? <Badge status={r.inv.status} /> : ''}</td>
                  <td style={{ ...td, fontFamily: 'monospace', fontSize: '12px' }}>{r.inv?.eway_bill_no || ''}</td>
                  <td style={tdr}>{r.inv?.total_qty != null ? formatQty(r.inv.total_qty) : ''}</td>
                  <td style={tdr}>{r.inv ? formatINR(r.inv.taxable_amount) : ''}</td>
                  <td style={tdr}>{r.inv ? formatINR(r.inv.total_amount) : ''}</td>
                  <td style={{ ...tdr, color: (r.inv?.outstanding_amount || 0) > 0 ? C.warning : C.textSoft }}>{r.inv ? formatINR(r.inv.outstanding_amount) : ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  )
}
