import { useState } from 'react';
import type { FormEvent } from 'react';
import { Confirm, count, date, Heading, Loading, Notice, Panel, Table, useMutation, useResource } from './ui';

interface Key {
  id: string; label: string; keyPrefix: string; preferredDeployment: string | null; active: boolean; legacy: boolean;
  createdAt: string; lastUsedAt: string | null; requests: number; inputTokens: number; outputTokens: number;
}
interface Member {
  id: string; name: string; active: boolean; keys: Key[];
  accounts: { id: string; username: string; disabled: boolean }[];
  deployments: { id: string; name: string }[];
}
interface Issued { gatewayKey: { label: string }; key: string }
export default function MyKeys() {
  const resource = useResource<Member[]>('/admin/api/managed-keys');
  return <><Heading title="My keys" subtitle="Gateway keys and seven-day usage for members you manage.">
    <button disabled={resource.loading} onClick={resource.refresh}>Refresh</button></Heading>
    <Notice error>{resource.error}</Notice>
    {resource.loading && !resource.data && <Loading />}
    {resource.data?.length === 0 && <Panel title="No managed members"><a href="#view/members">Open Members &amp; keys</a> and choose Manage under Admin.</Panel>}
    {resource.data?.map(member => <MemberKeys key={member.id} member={member} refresh={resource.refresh} loading={resource.loading} />)}
  </>;
}

function MemberKeys({ member, refresh, loading }: { member: Member; refresh: () => void; loading: boolean }) {
  const path = '/admin/api/managed-keys/' + encodeURIComponent(member.id), mutation = useMutation();
  const [edit, setEdit] = useState<{ id?: string; label: string; preference: string } | null>(null);
  const [confirm, setConfirm] = useState<{ key: Key; action: 'Rotate' | 'Revoke' } | null>(null);
  const [issued, setIssued] = useState<Issued | null>(null), [copyNote, setCopyNote] = useState('');
  const active = member.keys.filter(key => key.active).length;
  const locked = loading || mutation.busy || !!edit || !!confirm || !!issued;
  function reveal(result: Issued) { setIssued(result); setCopyNote(''); }
  async function save(event: FormEvent) {
    event.preventDefault();
    if (!edit) return;
    const body = { label: edit.label.trim(), preferredDeployment: edit.preference || null };
    try {
      if (edit.id) await mutation.run(path + '/' + encodeURIComponent(edit.id), 'PATCH', body);
      else {
        const result = await mutation.run<Issued>(path, 'POST', body);
        if (result) reveal(result);
      }
      setEdit(null); refresh();
    } catch { /* mutation.error is displayed in the card */ }
  }
  async function apply() {
    if (!confirm) return;
    const keyPath = path + '/' + encodeURIComponent(confirm.key.id);
    try {
      if (confirm.action === 'Rotate') {
        const result = await mutation.run<Issued>(keyPath + '/rotate', 'POST');
        if (result) reveal(result);
      } else await mutation.run(keyPath, 'DELETE');
      refresh();
    } catch { /* mutation.error is displayed in the card */ }
    setConfirm(null);
  }
  return <Panel title={member.name}>
    <div className="cu-bar"><span className="cu-badge">{member.active ? 'Active member' : 'Revoked member'}</span>
      {member.accounts.length === 0 && <span className="cu-muted">No linked portal login</span>}
      {member.accounts.map(account => <span key={account.id}>@{account.username} · {account.disabled ? 'Login disabled' : 'Login enabled'}</span>)}
      <span>{active} of 5 keys active</span>
      <button disabled={locked || !member.active || active >= 5} onClick={() => setEdit({ label: '', preference: '' })}>Create key</button>
    </div>
    <Notice error>{mutation.error}</Notice>
    {issued && <div className="cu-secret" role="region" aria-label="New gateway key"><h3>New key · {issued.gatewayKey.label}</h3>
      <p>Copy this key before closing this view.</p><code tabIndex={0}>{issued.key}</code>
      <div className="cu-bar"><button autoFocus onClick={async () => {
        try { await navigator.clipboard.writeText(issued.key); setCopyNote('Key copied.'); }
        catch { setCopyNote('Select and copy the key manually.'); }
      }}>Copy key</button><button onClick={() => setIssued(null)}>Done</button><span role="status">{copyNote}</span></div></div>}
    {edit && <form className="cu-bar" onSubmit={save}>
      <label>Key label<input autoFocus required maxLength={100} value={edit.label} onChange={e => setEdit({ ...edit, label: e.target.value })} /></label>
      <label>Preferred deployment<select value={edit.preference} onChange={e => setEdit({ ...edit, preference: e.target.value })}>
        <option value="">Default routing</option>
        {edit.preference && !member.deployments.some(d => d.id === edit.preference) && <option disabled value={edit.preference}>{edit.preference} (unavailable)</option>}
        {member.deployments.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
      </select></label>
      <button disabled={mutation.busy || !edit.label.trim() || (!!edit.preference && !member.deployments.some(d => d.id === edit.preference))}>{edit.id ? 'Save changes' : 'Create key'}</button>
      <button type="button" disabled={mutation.busy} onClick={() => setEdit(null)}>Cancel</button>
    </form>}
    <Table headings={['Key', 'Prefix', 'Request limits', 'Preferred deployment', 'Created', 'Last used', 'Requests (7d)', 'Input tokens (7d)', 'Output tokens (7d)', 'Actions']} label={member.name + ' gateway keys'}>
      {member.keys.map(key => <tr key={key.id}><th scope="row">{key.label}<br /><span className="cu-muted">{key.legacy && 'Original · '}{key.active ? 'Active' : 'Revoked'}</span></th>
        <td><code>{key.keyPrefix}</code></td><td>No limit</td><td>{member.deployments.find(d => d.id === key.preferredDeployment)?.name ?? key.preferredDeployment ?? 'Default'}</td>
        <td>{date(key.createdAt)}</td><td>{key.lastUsedAt ? date(key.lastUsedAt) : 'Never'}</td><td>{count(key.requests)}</td><td>{count(key.inputTokens)}</td><td>{count(key.outputTokens)}</td>
        <td>{key.active && <div className="cu-bar"><button disabled={locked} onClick={() => setEdit({ id: key.id, label: key.label, preference: key.preferredDeployment ?? '' })}>Edit</button>
          <button disabled={locked} onClick={() => setConfirm({ key, action: 'Rotate' })}>Rotate</button>
          <button disabled={locked} onClick={() => setConfirm({ key, action: 'Revoke' })}>Revoke</button></div>}</td></tr>)}
    </Table>
    {confirm && <Confirm title={confirm.action + ' ' + confirm.key.label + '?'} description={confirm.action === 'Rotate' ? 'The current key will stop working. Copy the replacement to each device that uses it.' : 'This key will stop working immediately.'}
      busy={mutation.busy} onClose={() => setConfirm(null)} onConfirm={apply} />}
  </Panel>;
}
