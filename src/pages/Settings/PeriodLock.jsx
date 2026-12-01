// Settings → Period Lock
//
// One "books locked up to" date per entity (entities.books_locked_until,
// migration 066). The database refuses any add / edit / delete of invoices,
// notes, expenses, payments, journal entries, TDS entries and stock
// adjustments dated on or before that date. Payments made today against an
// old bill still work. Only master/admin can change a date.
import { useState, useEffect, useCallback } from 'react'
import { supabase } from '../../supabaseClient'
import { C, Card, Btn, Input, Toast } from '../../components/UI/index'
import { useAuth } from '../../hooks/useAuth'
import { hasFullAccess } from '../../utils/roles'
import { fmtDate } from '../../utils/dates'

export default function PeriodLock() {
  const { profile } = useAuth()
  const canEdit = hasFullAccess(profile)
  const [rows, setRows]       = useState([])
  const [draft, setDraft]     = useState({})
  const [loading, setLoading] = useState(true)
  const [saving, setSaving]   = useState(null)
  const [toast, setToast]     = useState(null)

  const load = useCallback(async () => {
    setLoading(true)
    const { data, error } = await supabase.from('entities')
      .select('id,name,short_name,books_locked_until')
      .eq('is_deleted', false).eq('is_active', true).order('name')
    if (error) setToast({ message: error.message, type: 'error' })
    setRows(data || [])
    setDraft(Object.fromEntries((data || []).map(e => [e.id, e.books_locked_until || ''])))
    setLoading(false)
  }, [])
  useEffect(() => { load() }, [load])

  async function save(e) {
    setSaving(e.id)
    const { error } = await supabase.from('entities').update({ books_locked_until: draft[e.id] || null }).eq('id', e.id)
    setSaving(null)
    if (error) return setToast({ message: error.message, type: 'error' })
    setToast({ message: draft[e.id] ? `${e.short_name || e.name} locked up to ${fmtDate(draft[e.id])}` : `${e.short_name || e.name} unlocked`, type: 'success' })
    load()
  }

  const th = { padding: '8px 12px', fontSize: '11px', fontWeight: 700, color: C.textSoft, textTransform: 'uppercase', textAlign: 'left', borderBottom: `1px solid ${C.border}`, background: C.bg }
  const td = { padding: '8px 12px', fontSize: '13px', borderBottom: `1px solid ${C.border}`, verticalAlign: 'middle' }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      <div style={{ fontSize: '13px', color: C.textSoft, lineHeight: 1.6 }}>
        Nothing dated on or before an entity&apos;s lock date can be added, edited or deleted: invoices, credit/debit notes,
        expenses, payments, journal entries, TDS/TCS entries and stock adjustments. Payments made today against an older
        bill still work. Clear the date to reopen.
        {!canEdit && <div style={{ marginTop: '6px', color: C.warning }}>Only master or admin users can change lock dates.</div>}
      </div>
      <Card>
        {loading ? <div style={{ padding: '32px', textAlign: 'center', color: C.textMuted }}>Loading…</div> : (
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead><tr><th style={th}>Entity</th><th style={th}>Locked up to</th><th style={th}>Change</th><th style={th}></th></tr></thead>
            <tbody>
              {rows.map(e => {
                const changed = (draft[e.id] || '') !== (e.books_locked_until || '')
                return (
                  <tr key={e.id}>
                    <td style={td}><strong>{e.short_name || e.name}</strong>{e.short_name && <span style={{ color: C.textMuted, marginLeft: '6px', fontSize: '12px' }}>{e.name}</span>}</td>
                    <td style={td}>{e.books_locked_until ? fmtDate(e.books_locked_until) : <span style={{ color: C.textMuted }}>Open</span>}</td>
                    <td style={td}>
                      <Input type='date' value={draft[e.id] || ''} disabled={!canEdit}
                        onChange={ev => setDraft(d => ({ ...d, [e.id]: ev.target.value }))} style={{ maxWidth: '170px' }} />
                    </td>
                    <td style={{ ...td, textAlign: 'right', whiteSpace: 'nowrap' }}>
                      {canEdit && changed && <Btn size='sm' onClick={() => save(e)} disabled={saving === e.id}>{saving === e.id ? 'Saving…' : 'Save'}</Btn>}
                      {canEdit && !changed && e.books_locked_until && (
                        <Btn size='sm' variant='ghost' onClick={() => setDraft(d => ({ ...d, [e.id]: '' }))}>Clear</Btn>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
      </Card>
      {toast && <Toast message={toast.message} type={toast.type} onClose={() => setToast(null)} />}
    </div>
  )
}
