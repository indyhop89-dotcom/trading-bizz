// Settings → Bank & Cash
//
// Each entity's bank and cash accounts (money_accounts, migration 068).
// Payments pick one as "Paid from / Received in"; the default account is
// used when none is picked and for older payments. Changing the default
// rebuilds that entity's ledger lines so bank balances follow.
import { useState, useEffect, useCallback } from 'react'
import { supabase } from '../../supabaseClient'
import { C, Card, Btn, Modal, FormRow, Input, Select, Toast, ConfirmModal } from '../../components/UI/index'
import { useEntityAccess } from '../../hooks/useEntityAccess'

const EMPTY = { entity_id: '', name: '', kind: 'bank', bank_name: '', account_no: '', is_default: false }

export default function MoneyAccounts() {
  const { entities } = useEntityAccess()
  const [rows, setRows]       = useState([])
  const [loading, setLoading] = useState(true)
  const [modal, setModal]     = useState(false)
  const [editing, setEditing] = useState(null)
  const [form, setForm]       = useState(EMPTY)
  const [saving, setSaving]   = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(null)
  const [toast, setToast]     = useState(null)

  const load = useCallback(async () => {
    setLoading(true)
    const { data, error } = await supabase.from('money_accounts')
      .select('*, entity:entity_id(name,short_name)').eq('is_deleted', false).order('name')
    if (error) setToast({ message: error.message, type: 'error' })
    setRows(data || []); setLoading(false)
  }, [])
  useEffect(() => { load() }, [load])

  function openNew() { setEditing(null); setForm({ ...EMPTY, entity_id: entities.length === 1 ? entities[0].id : '' }); setModal(true) }
  function openEdit(r) { setEditing(r); setForm({ entity_id: r.entity_id, name: r.name, kind: r.kind, bank_name: r.bank_name || '', account_no: r.account_no || '', is_default: r.is_default }); setModal(true) }
  const setF = (k, v) => setForm(f => ({ ...f, [k]: v }))

  async function save() {
    if (!form.entity_id || !form.name.trim()) return setToast({ message: 'Entity and account name are required', type: 'error' })
    setSaving(true)
    // only one default per entity: clear the old one first
    if (form.is_default) {
      const q = supabase.from('money_accounts').update({ is_default: false }).eq('entity_id', form.entity_id).eq('is_default', true)
      const { error } = editing ? await q.neq('id', editing.id) : await q
      if (error) { setSaving(false); return setToast({ message: error.message, type: 'error' }) }
    }
    const payload = { entity_id: form.entity_id, name: form.name.trim(), kind: form.kind, bank_name: form.bank_name || null, account_no: form.account_no || null, is_default: form.is_default }
    const { error } = editing
      ? await supabase.from('money_accounts').update(payload).eq('id', editing.id)
      : await supabase.from('money_accounts').insert(payload)
    setSaving(false)
    if (error) return setToast({ message: error.message, type: 'error' })
    setModal(false); setToast({ message: editing ? 'Account updated' : 'Account added', type: 'success' }); load()
  }
  async function remove() {
    const { error } = await supabase.from('money_accounts').update({ is_deleted: true, is_default: false }).eq('id', confirmDelete.id)
    setConfirmDelete(null)
    if (error) return setToast({ message: error.message, type: 'error' })
    setToast({ message: 'Account removed', type: 'success' }); load()
  }

  const th = { padding: '8px 12px', fontSize: '11px', fontWeight: 700, color: C.textSoft, textTransform: 'uppercase', textAlign: 'left', borderBottom: `1px solid ${C.border}`, background: C.bg }
  const td = { padding: '8px 12px', fontSize: '13px', borderBottom: `1px solid ${C.border}` }
  const byEntity = [...rows].sort((a, b) => (a.entity?.short_name || a.entity?.name || '').localeCompare(b.entity?.short_name || b.entity?.name || '') || (b.is_default - a.is_default))

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px' }}>
        <div style={{ fontSize: '13px', color: C.textSoft }}>Bank and cash accounts per entity. Payments choose one as &ldquo;Paid from / Received in&rdquo;. The default is used when none is picked.</div>
        <Btn onClick={openNew}>+ Add Account</Btn>
      </div>
      <Card>
        {loading ? <div style={{ padding: '32px', textAlign: 'center', color: C.textMuted }}>Loading…</div>
        : rows.length === 0 ? <div style={{ padding: '32px', textAlign: 'center', color: C.textMuted, fontSize: '13px' }}>No accounts yet. Until you add one, payments show as &ldquo;Bank (unassigned)&rdquo; in the ledger.</div>
        : (
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead><tr>{['Entity', 'Account', 'Type', 'Bank', 'Account No', 'Default', ''].map(h => <th key={h} style={th}>{h}</th>)}</tr></thead>
            <tbody>
              {byEntity.map(r => (
                <tr key={r.id}>
                  <td style={td}>{r.entity?.short_name || r.entity?.name}</td>
                  <td style={{ ...td, fontWeight: 600 }}>{r.name}</td>
                  <td style={td}>{r.kind === 'cash' ? 'Cash' : 'Bank'}</td>
                  <td style={td}>{r.bank_name || '—'}</td>
                  <td style={{ ...td, fontFamily: 'monospace' }}>{r.account_no || '—'}</td>
                  <td style={td}>{r.is_default ? '✓' : ''}</td>
                  <td style={{ ...td, textAlign: 'right', whiteSpace: 'nowrap' }}>
                    <Btn size='sm' variant='ghost' onClick={() => openEdit(r)}>Edit</Btn>
                    <Btn size='sm' variant='ghost' onClick={() => setConfirmDelete(r)} style={{ color: C.danger }}>Remove</Btn>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>

      <Modal open={modal} onClose={() => setModal(false)} title={editing ? 'Edit Account' : 'Add Bank / Cash Account'} width={520}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <FormRow label='Entity' required>
            <Select value={form.entity_id} onChange={e => setF('entity_id', e.target.value)} disabled={!!editing}>
              <option value=''>Select entity</option>
              {entities.map(e => <option key={e.id} value={e.id}>{e.short_name || e.name}</option>)}
            </Select>
          </FormRow>
          <FormRow label='Account Name' required hint='How it shows on payments and in the ledger, e.g. "HDFC Current 4417"'>
            <Input value={form.name} onChange={e => setF('name', e.target.value)} />
          </FormRow>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
            <FormRow label='Type'>
              <Select value={form.kind} onChange={e => setF('kind', e.target.value)}><option value='bank'>Bank</option><option value='cash'>Cash</option></Select>
            </FormRow>
            <FormRow label='Bank'><Input value={form.bank_name} onChange={e => setF('bank_name', e.target.value)} disabled={form.kind === 'cash'} /></FormRow>
          </div>
          <FormRow label='Account No' hint='Optional'><Input value={form.account_no} onChange={e => setF('account_no', e.target.value)} /></FormRow>
          <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', cursor: 'pointer' }}>
            <input type='checkbox' checked={form.is_default} onChange={e => setF('is_default', e.target.checked)} />
            Default account for this entity (used when a payment doesn&apos;t pick one)
          </label>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', paddingTop: '8px', borderTop: `1px solid ${C.border}` }}>
            <Btn variant='ghost' onClick={() => setModal(false)}>Cancel</Btn>
            <Btn onClick={save} disabled={saving}>{saving ? 'Saving…' : editing ? 'Save Changes' : 'Add'}</Btn>
          </div>
        </div>
      </Modal>
      <ConfirmModal open={!!confirmDelete} onClose={() => setConfirmDelete(null)} onConfirm={remove}
        title='Remove Account' message={`Remove "${confirmDelete?.name}"? Payments already linked to it keep the link.`} danger />
      {toast && <Toast message={toast.message} type={toast.type} onClose={() => setToast(null)} />}
    </div>
  )
}
