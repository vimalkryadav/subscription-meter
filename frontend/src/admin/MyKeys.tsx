import { FlowDiagram } from '../shared/charts/FlowDiagram';
import { SecretReveal, StatusLabel } from '../shared/design';
import { useAssignments, type ProfileKey } from './Profiles';
import { useState } from 'react';
import type { FormEvent } from 'react';
import { Confirm, count, date, Heading, Loading, Notice, Panel, Table, useMutation, useResource } from './ui';

interface Key extends ProfileKey {
  keyPrefix: string; active: boolean; legacy: boolean;
  createdAt: string; lastUsedAt: string | null; requests: number; inputTokens: number; outputTokens: number;
}
interface Member {
  id: string; name: string; active: boolean; keys: Key[];
  accounts: { id: string; username: string; disabled: boolean }[];
}
interface Issued { gatewayKey: { label: string }; key: string }
export default function MyKeys() {
  const resource = useResource<Member[]>('/admin/api/managed-keys');
  const assignments = useAssignments(resource.refresh);
  return <><Heading title="Profiles" subtitle="The profile on each gateway key you manage, with seven-day usage.">
    <button disabled={resource.loading} onClick={resource.refresh}>Refresh</button></Heading>
    <Notice error>{resource.error}</Notice>
    {resource.loading && !resource.data && <Loading />}
    {resource.data?.length === 0 && <Panel title="No managed members"><a href="#/members">Open Members</a> and choose Manage under Admin.</Panel>}
    {resource.data && assignments.profiles && <KeyRoutes members={resource.data} profiles={assignments.profiles} />}
    {assignments.toolbar}
    {resource.data?.map(member => <MemberKeys control={assignments.control} key={member.id} member={member} refresh={resource.refresh} loading={resource.loading} />)}
  </>;
}

function MemberKeys({ member, refresh, loading, control }: { control: ReturnType<typeof useAssignments>['control']; member: Member; refresh: () => void; loading: boolean }) {
  const path = '/admin/api/managed-keys/' + encodeURIComponent(member.id), mutation = useMutation();
  const [edit, setEdit] = useState<{ id?: string; label: string } | null>(null);
  const [confirm, setConfirm] = useState<{ key: Key; action: 'Rotate' | 'Revoke' } | null>(null);
  const [issued, setIssued] = useState<Issued | null>(null);
  const active = member.keys.filter(key => key.active).length;
  const locked = loading || mutation.busy || !!edit || !!confirm || !!issued;
  function reveal(result: Issued) { setIssued(result); }
  async function save(event: FormEvent) {
    event.preventDefault();
    if (!edit) return;
    const body = { label: edit.label.trim() };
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
    <div className="cu-bar"><StatusLabel status={member.active?'good':'crit'}>{member.active?'Active member':'Revoked member'}</StatusLabel>
      {member.accounts.length === 0 && <span className="cu-muted">No linked portal login</span>}
      {member.accounts.map(account => <span key={account.id}>@{account.username} · {account.disabled ? 'Login disabled' : 'Login enabled'}</span>)}
      <span>{active} of 5 keys active</span>
      <button disabled={locked || !member.active || active >= 5} onClick={() => setEdit({ label: '' })}>Create key</button>
    </div>
    <Notice error>{mutation.error}</Notice>
    {issued && <SecretReveal title={'New key · '+issued.gatewayKey.label} secret={issued.key} onDone={()=>setIssued(null)}/>}
    {edit && <form className="cu-bar" onSubmit={save}>
      <label>Key label<input autoFocus required maxLength={100} value={edit.label} onChange={e => setEdit({ ...edit, label: e.target.value })} /></label>
      <button disabled={mutation.busy || !edit.label.trim()}>{edit.id ? 'Save changes' : 'Create key'}</button>
      <button type="button" disabled={mutation.busy} onClick={() => setEdit(null)}>Cancel</button>
    </form>}
    <Table headings={['Key', 'Prefix', 'Profile & limits', 'Created', 'Last used', 'Requests (7d)', 'Input tokens (7d)', 'Output tokens (7d)', 'Actions']} label={member.name + ' gateway keys'}>
      {member.keys.map(key => <tr key={key.id}><th scope="row">{key.label}<br /><span className="cu-muted">{key.legacy && 'Original · '}{key.active ? 'Active' : 'Revoked'}</span></th>
        <td><code>{key.keyPrefix}</code></td><td>{control(member.id, key)}</td>
        <td>{date(key.createdAt)}</td><td>{key.lastUsedAt ? date(key.lastUsedAt) : 'Never'}</td><td>{count(key.requests)}</td><td>{count(key.inputTokens)}</td><td>{count(key.outputTokens)}</td>
        <td>{key.active && <div className="cu-bar"><button disabled={locked} onClick={() => setEdit({ id: key.id, label: key.label })}>Edit</button>
          <button disabled={locked} onClick={() => setConfirm({ key, action: 'Rotate' })}>Rotate</button>
          <button disabled={locked} onClick={() => setConfirm({ key, action: 'Revoke' })}>Revoke</button></div>}</td></tr>)}
    </Table>
    {confirm && <Confirm title={confirm.action + ' ' + confirm.key.label + '?'} description={confirm.action === 'Rotate' ? 'The current key will stop working. Copy the replacement to each device that uses it.' : 'This key will stop working immediately.'}
      busy={mutation.busy} onClose={() => setConfirm(null)} onConfirm={apply} />}
  </Panel>;
}

function KeyRoutes({ members, profiles }: { members: Member[]; profiles: NonNullable<ReturnType<typeof useAssignments>['profiles']> }) {
  const routing = useResource<{ deployments: { id: string; name: string }[] }>('/admin/routing');
  const names = new Map((routing.data?.deployments ?? []).map(d => [d.id, d.name]));
  const keys = members.flatMap(member => member.keys.filter(k => k.active).map(k => ({
    id: 'key:' + member.id + ':' + k.id, name: member.name + ' · ' + k.label, profileId: k.profileId,
  })));
  const assigned = profiles.filter(p => keys.some(k => k.profileId === p.id));
  if (!assigned.length) return null;
  const accounts = [...new Set(assigned.flatMap(p => p.allowedDeployments))];
  return <Panel title="Subscription assignments">
    <p className="cu-muted">Active keys, assigned profiles and allowed subscription accounts. Paid fallback is omitted. Each link represents one configured connection.</p>
    <FlowDiagram title="Subscription assignments" columns={[
      { name: 'Keys', nodes: keys.filter(k => assigned.some(p => p.id === k.profileId)) },
      { name: 'Profiles', nodes: assigned.map(p => ({ id: 'profile:' + p.id, name: p.name })) },
      ...(accounts.length ? [{ name: 'Accounts', nodes: accounts.map(id => ({ id: 'account:' + id, name: names.get(id) ?? id })) }] : []),
    ]} links={[
      ...keys.map(k => ({ from: k.id, to: 'profile:' + k.profileId, label: 'Assigned' })),
      ...assigned.flatMap(p => p.allowedDeployments.map(id => ({ from: 'profile:' + p.id, to: 'account:' + id, label: 'Allowed' }))),
    ]}/>
  </Panel>;
}
