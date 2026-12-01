// Stock → Clean-up (decision 2026-12-01). Three tools:
//   1. Look-alike names — groups like "Polo T-Shirt" / "Polo Tshirt"; pick the
//      name to keep and merge the rest into it (product_merge, migration 069).
//   2. Rename — change a product's name everywhere (product_rename).
//   3. Lines with no product — PI / PO / invoice lines missing a product;
//      pick one so stock and reports can see them.
// Merge and rename are master/admin only (checked again in the database).
import { useState, useEffect, useCallback, useMemo } from 'react'
import { supabase } from '../../supabaseClient'
import { C, Card, Btn, Input, Toast, ConfirmModal } from '../../components/UI/index'
import { ProductPicker } from '../../components/LineItemsEditor'
import { fetchAllPages } from '../../utils/query'
import { fmtDate } from '../../utils/dates'
import { formatQty } from '../../utils/money'
import { useAuth } from '../../hooks/useAuth'
import { hasFullAccess } from '../../utils/roles'
import { lookAlikeGroups } from '../../utils/productCleanup'

const LINE_SOURCES = [
  { key: 'invoice', table: 'invoice_lines', label: 'Invoice', doc: 'invoice:invoice_id(invoice_no,invoice_date,status,is_deleted)', no: d => d?.invoice_no, date: d => d?.invoice_date, rel: 'invoice' },
  { key: 'pi', table: 'proforma_invoice_lines', label: 'PI', doc: 'pi:pi_id(pi_no,pi_date,status,is_deleted)', no: d => d?.pi_no, date: d => d?.pi_date, rel: 'pi' },
  { key: 'po', table: 'purchase_order_lines', label: 'PO', doc: 'po:po_id(po_no,po_date,status,is_deleted)', no: d => d?.po_no, date: d => d?.po_date, rel: 'po' },
]

const th = { padding: '8px 12px', fontSize: '11px', fontWeight: 700, color: C.textSoft, textTransform: 'uppercase', textAlign: 'left', borderBottom: `1px solid ${C.border}`, background: C.bg, whiteSpace: 'nowrap' }
const td = { padding: '8px 12px', fontSize: '13px', borderBottom: `1px solid ${C.border}`, verticalAlign: 'middle' }
const section = { fontWeight: 700, fontSize: '14px', margin: '4px 0 2px' }
const hint = { fontSize: '12px', color: C.textSoft, marginBottom: '8px' }

export default function ProductCleanup() {
  const { profile } = useAuth()
  const canEdit = hasFullAccess(profile)
  const [products, setProducts] = useState([])
  const [usage, setUsage]       = useState({})
  const [loading, setLoading]   = useState(true)
  const [keep, setKeep]         = useState({})        // group index → name to keep
  const [confirmMerge, setConfirmMerge] = useState(null)
  const [renameFrom, setRenameFrom] = useState('')
  const [renameTo, setRenameTo]     = useState('')
  const [missing, setMissing]   = useState([])
  const [pick, setPick]         = useState({})        // `${table}|${id}` → product name
  const [busy, setBusy]         = useState('')
  const [toast, setToast]       = useState(null)

  const groups = useMemo(() => lookAlikeGroups(products), [products])

  const load = useCallback(async () => {
    setLoading(true)
    const { data: ps } = await fetchAllPages(() => supabase.from('products').select('name,hsn_code,gst_rate,unit,is_active').order('name'))
    const list = ps || []
    setProducts(list)
    // how often each look-alike is used, to help pick the one to keep
    const names = lookAlikeGroups(list).flat().map(p => p.name)
    const count = {}
    for (const t of ['invoice_lines', 'proforma_invoice_lines', 'purchase_order_lines', 'stock_opening_balance', 'stock_adjustments']) {
      for (let i = 0; i < names.length; i += 100) {
        const { data } = await fetchAllPages(() => supabase.from(t).select('product_name').in('product_name', names.slice(i, i + 100)))
        for (const r of data || []) count[r.product_name] = (count[r.product_name] || 0) + 1
      }
    }
    setUsage(count)
    // lines with no product (qty > 0, live documents only)
    const rows = []
    for (const src of LINE_SOURCES) {
      const { data } = await fetchAllPages(() => supabase.from(src.table).select(`id,description,hsn_code,qty,unit,${src.doc}`).is('product_name', null).gt('qty', 0))
      for (const l of data || []) {
        const d = l[src.rel]
        if (!d || d.is_deleted || d.status === 'cancelled') continue
        rows.push({ ...l, src, docNo: src.no(d), docDate: src.date(d) })
      }
    }
    rows.sort((a, b) => (b.docDate || '').localeCompare(a.docDate || ''))
    setMissing(rows)
    setLoading(false)
  }, [])
  useEffect(() => { load() }, [load])

  async function doMerge() {
    const { keepName, dups } = confirmMerge
    setConfirmMerge(null); setBusy('merge')
    const { error } = await supabase.rpc('product_merge', { p_keep: keepName, p_dups: dups })
    setBusy('')
    if (error) return setToast({ message: error.message, type: 'error' })
    setToast({ message: `Merged ${dups.length} into "${keepName}"`, type: 'success' }); load()
  }
  async function doRename() {
    if (!renameFrom || !renameTo.trim()) return
    setBusy('rename')
    const { error } = await supabase.rpc('product_rename', { p_old: renameFrom, p_new: renameTo })
    setBusy('')
    if (error) return setToast({ message: error.message, type: 'error' })
    setToast({ message: `Renamed to "${renameTo.trim()}" everywhere`, type: 'success' })
    setRenameFrom(''); setRenameTo(''); load()
  }
  async function saveLine(row) {
    const k = `${row.src.table}|${row.id}`
    const name = pick[k]
    if (!name) return
    setBusy(k)
    const { error } = await supabase.from(row.src.table).update({ product_name: name }).eq('id', row.id)
    setBusy('')
    if (error) return setToast({ message: error.message, type: 'error' })
    setMissing(m => m.filter(x => !(x.src.table === row.src.table && x.id === row.id)))
    setToast({ message: `${row.src.label} ${row.docNo || ''} line set to "${name}"`, type: 'success' })
  }

  if (loading) return <div style={{ padding: '48px', textAlign: 'center', color: C.textMuted }}>Checking products…</div>

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '22px' }}>
      {!canEdit && <div style={{ padding: '10px 14px', background: '#fdf3e1', borderRadius: '6px', fontSize: '13px' }}>View only — merging and renaming need a master or admin user.</div>}

      {/* 1. look-alikes */}
      <div>
        <div style={section}>1. Look-alike names ({groups.length})</div>
        <div style={hint}>Pick the name to keep. Merging moves every PI, PO, invoice and note line, stock movement, adjustment and opening stock to it, then removes the others. Check HSN and GST before merging.</div>
        {groups.length === 0 ? <Card><div style={{ padding: '20px', color: C.textMuted, fontSize: '13px' }}>No look-alike product names found.</div></Card> : groups.map((g, gi) => {
          const chosen = keep[gi] || [...g].sort((a, b) => (usage[b.name] || 0) - (usage[a.name] || 0))[0].name
          const hsnDiffers = new Set(g.map(p => p.hsn_code)).size > 1 || new Set(g.map(p => Number(p.gst_rate))).size > 1
          return (
            <Card key={gi} style={{ marginBottom: '10px' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                <thead><tr>{['Keep', 'Product name', 'HSN', 'GST %', 'Unit', 'Used in'].map(h => <th key={h} style={th}>{h}</th>)}</tr></thead>
                <tbody>
                  {g.map(p => (
                    <tr key={p.name} style={{ background: p.name === chosen ? '#eef6ee' : undefined }}>
                      <td style={td}><input type='radio' name={`keep-${gi}`} checked={p.name === chosen} onChange={() => setKeep(k => ({ ...k, [gi]: p.name }))} disabled={!canEdit} /></td>
                      <td style={{ ...td, fontWeight: p.name === chosen ? 700 : 400 }}>{p.name}{p.is_active === false && <span style={{ color: C.textMuted, fontSize: '11px' }}> (inactive)</span>}</td>
                      <td style={{ ...td, fontFamily: 'monospace' }}>{p.hsn_code || '—'}</td>
                      <td style={td}>{p.gst_rate ?? '—'}</td>
                      <td style={td}>{p.unit || '—'}</td>
                      <td style={td}>{usage[p.name] || 0} record(s)</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '10px 12px' }}>
                <span style={{ fontSize: '12px', color: hsnDiffers ? C.danger : C.textSoft }}>{hsnDiffers ? 'HSN or GST differs between these — make sure they really are the same product.' : ''}</span>
                {canEdit && <Btn size='sm' onClick={() => setConfirmMerge({ keepName: chosen, dups: g.map(p => p.name).filter(n => n !== chosen) })} disabled={busy === 'merge'}>Merge into &ldquo;{chosen}&rdquo;</Btn>}
              </div>
            </Card>
          )
        })}
      </div>

      {/* 2. rename */}
      <div>
        <div style={section}>2. Rename a product</div>
        <div style={hint}>Changes the name on every PI, PO, invoice, note, stock movement, adjustment and opening stock. If the new name already exists, use Merge instead.</div>
        <Card style={{ padding: '14px' }}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr auto', gap: '12px', alignItems: 'end' }}>
            <div><div style={{ fontSize: '12px', fontWeight: 600, marginBottom: '4px' }}>Product</div>
              <ProductPicker products={products} value={renameFrom} onSelect={n => { setRenameFrom(n); setRenameTo(n) }} /></div>
            <div><div style={{ fontSize: '12px', fontWeight: 600, marginBottom: '4px' }}>New name</div>
              <Input value={renameTo} onChange={e => setRenameTo(e.target.value)} disabled={!renameFrom || !canEdit} /></div>
            <Btn onClick={doRename} disabled={!canEdit || !renameFrom || !renameTo.trim() || renameTo.trim() === renameFrom || busy === 'rename'}>{busy === 'rename' ? 'Renaming…' : 'Rename'}</Btn>
          </div>
        </Card>
      </div>

      {/* 3. lines without a product */}
      <div>
        <div style={section}>3. Lines with no product ({missing.length})</div>
        <div style={hint}>These lines are invisible to stock and margin reports. Pick the product for each one. If it doesn&apos;t exist yet, add it under Products first.</div>
        <Card>
          {missing.length === 0 ? <div style={{ padding: '20px', color: C.textMuted, fontSize: '13px' }}>Every line has a product.</div> : (
            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: '900px' }}>
                <thead><tr>{['Document', 'Date', 'Description on the line', 'HSN', 'Qty', 'Product', ''].map(h => <th key={h} style={th}>{h}</th>)}</tr></thead>
                <tbody>
                  {missing.map(r => {
                    const k = `${r.src.table}|${r.id}`
                    return (
                      <tr key={k}>
                        <td style={{ ...td, whiteSpace: 'nowrap' }}>{r.src.label} <span style={{ fontFamily: 'monospace' }}>{r.docNo || '(no number)'}</span></td>
                        <td style={{ ...td, whiteSpace: 'nowrap' }}>{fmtDate(r.docDate)}</td>
                        <td style={td}>{r.description || '—'}</td>
                        <td style={{ ...td, fontFamily: 'monospace' }}>{r.hsn_code || '—'}</td>
                        <td style={{ ...td, whiteSpace: 'nowrap' }}>{formatQty(r.qty)} {r.unit || ''}</td>
                        <td style={{ ...td, minWidth: '240px' }}><ProductPicker products={products} value={pick[k] || ''} onSelect={n => setPick(p => ({ ...p, [k]: n }))} /></td>
                        <td style={td}><Btn size='sm' onClick={() => saveLine(r)} disabled={!pick[k] || busy === k}>{busy === k ? 'Saving…' : 'Save'}</Btn></td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>

      <ConfirmModal open={!!confirmMerge} onClose={() => setConfirmMerge(null)} onConfirm={doMerge}
        title='Merge products' danger
        message={confirmMerge ? `Move everything from ${confirmMerge.dups.map(d => `"${d}"`).join(', ')} into "${confirmMerge.keepName}" and remove ${confirmMerge.dups.length > 1 ? 'them' : 'it'}? This can't be undone from the screen.` : ''} />
      {toast && <Toast message={toast.message} type={toast.type} onClose={() => setToast(null)} />}
    </div>
  )
}
