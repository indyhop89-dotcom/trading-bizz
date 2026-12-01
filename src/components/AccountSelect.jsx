// "Paid from / Received in" picker: the bank / cash accounts of one entity
// (money_accounts, migration 068). Blank = the entity's default account, or
// "Bank (unassigned)" in the ledger when it has none.
import { useState, useEffect } from 'react'
import { supabase } from '../supabaseClient'
import { Select } from './UI/index'

export default function AccountSelect({ entityId, value, onChange, disabled }) {
  const [list, setList] = useState([])
  useEffect(() => {
    if (!entityId) { setList([]); return }
    let cancelled = false
    supabase.from('money_accounts').select('id,name,kind,is_default')
      .eq('entity_id', entityId).eq('is_deleted', false).eq('is_active', true).order('name')
      .then(({ data }) => { if (!cancelled) setList(data || []) })
    return () => { cancelled = true }
  }, [entityId])
  const def = list.find(a => a.is_default)
  return (
    <Select value={value || ''} onChange={e => onChange(e.target.value)} disabled={disabled || !entityId}>
      <option value=''>{!entityId ? 'Pick the entity first' : def ? `Default — ${def.name}` : list.length ? 'Not set (Bank unassigned)' : 'No accounts yet (Settings → Bank & Cash)'}</option>
      {list.map(a => <option key={a.id} value={a.id}>{a.name}{a.kind === 'cash' ? ' (cash)' : ''}</option>)}
    </Select>
  )
}
