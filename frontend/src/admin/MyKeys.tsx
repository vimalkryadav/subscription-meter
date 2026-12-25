import { FlowDiagram } from '../shared/charts/FlowDiagram';
import { SecretReveal, StatusLabel } from '../shared/design';
import InvestigationRegion from './InvestigationRegion';
import { link } from './navigation';
import { limits, type Profile, type ProfileKey } from './Profiles';
import { ago, Avatar, Meter, Strip, usageTone } from './parts';
import { Figure, short as shortCount } from '../shared/Figure';
import './investigation.css';
import { useState } from 'react';
import type { FormEvent } from 'react';
import { Confirm, figure, date, Heading, Loading, money, Notice, Panel, Table, useMutation, useResource } from './ui';

interface Key extends ProfileKey {
  keyPrefix: string; active: boolean; legacy: boolean;
  createdAt: string; lastUsedAt: string | null; requests: number; inputTokens: number; outputTokens: number;
}
interface Member {
  id: string; name: string; active: boolean; keys: Key[];
  accounts: { id: string; username: string; disabled: boolean }[];
}
interface KeyUse extends Key { memberId: string; memberName: string }
interface Issued { gatewayKey: { label: string }; key: string }

/** Profiles tab: what one profile allows and who uses it. Every change happens in Settings. */
export default function ProfileOverview({ item }: { item: string }) {
  const all = useResource<Profile[]>('/admin/api/profiles');
  const profiles = all.data?.filter(p => !p.archivedAt) ?? [];
  // Without a linked profile, start on the one with the most keys.
  const profile = profiles.find(p => p.id === item) ?? [...profiles].sort((a, b) => b.keys.length - a.keys.length)[0];
  // A profile also lists revoked keys; only working ones are counted here.
  const everyone = useResource<Record<string, ProfileKey[]>>('/admin/api/member-keys');
  const working = (p: Profile) => everyone.data ? Object.values(everyone.data).flat().filter(key => key.active && key.profileId === p.id).length : p.keys.length;
  const keys = useResource<KeyUse[]>(profile ? '/admin/api/profiles/' + encodeURIComponent(profile.id) + '/keys' : null);
  const total = (field: 'requests' | 'inputTokens' | 'outputTokens') => keys.data?.reduce((sum, key) => sum + key[field], 0) ?? 0;
  return <><Heading title="Profiles" subtitle="Where each profile’s requests can go, and every key that uses it.">
    <div className="cu-heading-actions"><button disabled={all.loading || keys.loading} onClick={() => { all.refresh(); keys.refresh(); everyone.refresh(); }}>Refresh</button>
      <a className="cu-button" href={link('settings/profiles', 'new')}>Create profile</a></div></Heading>
    <Notice error>{all.error || keys.error}</Notice>
    {!all.data && all.loading && <Loading />}
    {profile && <>
      <nav className="pf-grid" aria-label="Choose a profile">{[...profiles].sort((a, b) => b.keys.length - a.keys.length).map(p => <a key={p.id} href={link('keys', p.id)} aria-current={p.id === profile.id ? 'true' : undefined} className="pf-card">
        <strong>{p.name}</strong><span className="cu-muted">{p.description || 'No description'}</span>
        <span>{figure(working(p))} active {working(p) === 1 ? 'key' : 'keys'} · {figure(p.allowedDeployments.length)} {p.allowedDeployments.length === 1 ? 'account' : 'accounts'}{p.paidFallbackEnabled && ' · paid fallback'}</span>
        <small className="cu-muted">{limits(p)}</small></a>)}</nav>
      <div className="cu-bar pf-title"><h2>{profile.name}</h2><a className="cu-button" href={link('settings/profiles', profile.id)}>Edit this profile</a></div>
      <InvestigationRegion loading={keys.loading && !keys.data}>{keys.data && <>
        <section className="cu-panel"><Strip items={[['Active keys', figure(keys.data.length), <>{figure(new Set(keys.data.map(key => key.memberId)).size)} members</>], ['Requests (7d)', <Figure value={total('requests')} />], ['Input and output tokens (7d)', <Figure value={total('inputTokens') + total('outputTokens')} />],
          ['Paid this week', money(profile.spentUsd), !profile.paidFallbackEnabled ? 'Paid fallback is off' : profile.paidWeeklyBudgetUsd == null ? 'No weekly cap' : 'of ' + money(profile.paidWeeklyBudgetUsd)]]} />
          {profile.paidFallbackEnabled && Boolean(profile.paidWeeklyBudgetUsd) && <Meter percent={100 * profile.spentUsd / profile.paidWeeklyBudgetUsd!} tone={usageTone(100 * profile.spentUsd / profile.paidWeeklyBudgetUsd!)} label="Paid weekly budget used" />}</section>
        <ProfileRoutes profile={profile} keys={keys.data} />
        <Panel title={'Keys using ' + profile.name}>
          <Table headings={['Member / key', 'Requests (7d)', 'Tokens in / out (7d)', 'Last used', '']} label={'Keys using ' + profile.name} empty={!keys.data.length}>
            {[...keys.data].sort((a, b) => b.requests - a.requests).map(key => <tr key={key.memberId + ':' + key.id}><th scope="row"><div className="cu-person"><Avatar name={key.memberName} /><div>{key.memberName}<span className="cu-muted">{key.label} · <code>{key.keyPrefix}</code></span></div></div></th>
              <td><span className="cu-share"><Meter percent={100 * key.requests / Math.max(1, ...keys.data!.map(k => k.requests))} />{figure(key.requests)}</span></td><td><Figure value={key.inputTokens} /> / <Figure value={key.outputTokens} /></td><td>{key.lastUsedAt ? ago(key.lastUsedAt) : 'Never'}</td>
              <td><a className="cu-button" href={link('settings/members', key.memberId)} aria-label={'Change profile for ' + key.memberName + ' · ' + key.label}>Change profile</a></td></tr>)}
          </Table>
        </Panel></>}
      </InvestigationRegion>
    </>}
  </>;
}

/** Settings: create, rename, rotate and revoke keys of members managed under Admin. */
export function ManagedKeys({ item }: { item: string }) {
  const managed = useResource<Member[]>('/admin/api/managed-keys');
  const shown = item ? managed.data?.filter(member => member.id === item) : managed.data;
  return <><Heading title="Managed keys" subtitle="Create, rename, rotate or revoke keys for members managed under Admin.">
    <button disabled={managed.loading} onClick={managed.refresh}>Refresh</button></Heading>
    <Notice error>{managed.error}</Notice>
    {managed.loading && !managed.data && <Loading />}
    {item && managed.data && <div className="cu-bar cu-account-focus"><span>Showing <strong>{shown?.[0]?.name ?? 'one member'}</strong> only</span><a className="cu-button" href={link('settings/managed-keys')}>Show all managed members</a></div>}
    {shown?.length === 0 && <Panel title={item ? 'Not managed under Admin' : 'No managed members'}><a href={link('settings/members', item)}>Open Members & keys</a> and choose Manage under Admin.</Panel>}
    {shown?.map(member => <MemberKeys key={member.id} member={member} refresh={managed.refresh} loading={managed.loading} />)}
  </>;
}

function MemberKeys({ member, refresh, loading }: { member: Member; refresh: () => void; loading: boolean }) {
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
    <div className="cu-cards" role="group" aria-label={member.name + ' gateway keys'}>{member.keys.map(key => <article className={'cu-item' + (key.active ? '' : ' off')} key={key.id} aria-label={key.label}>
      <div className="cu-split"><strong>{key.label}</strong><StatusLabel status={key.active ? 'good' : 'crit'}>{key.active ? 'Active' : 'Revoked'}</StatusLabel></div>
      <p><code>{key.keyPrefix}</code> <span className="cu-muted">{key.legacy && 'Original key · '}created {date(key.createdAt)}</span></p>
      <p>{key.profileName} <span className="cu-muted">· {limits(key)} · <a href={link('settings/members', member.id)}>Change profile</a></span></p>
      <p className="cu-muted">{figure(key.requests)} requests, <Figure value={key.inputTokens} /> tokens in and <Figure value={key.outputTokens} /> out in 7 days · {key.lastUsedAt ? 'last used ' + ago(key.lastUsedAt).toLowerCase() : 'never used'}</p>
      {key.active && <div className="cu-bar"><button className="sm" disabled={locked} onClick={() => setEdit({ id: key.id, label: key.label })}>Edit</button>
        <button className="sm" disabled={locked} onClick={() => setConfirm({ key, action: 'Rotate' })}>Rotate</button><button className="sm" disabled={locked} onClick={() => setConfirm({ key, action: 'Revoke' })}>Revoke</button></div>}</article>)}</div>
    {confirm && <Confirm title={confirm.action + ' ' + confirm.key.label + '?'} description={confirm.action === 'Rotate' ? 'The current key will stop working. Copy the replacement to each device that uses it.' : 'This key will stop working immediately.'}
      busy={mutation.busy} onClose={() => setConfirm(null)} onConfirm={apply} />}
  </Panel>;
}

function ProfileRoutes({ profile, keys }: { profile: Profile; keys: KeyUse[] }) {
  const routing = useResource<{ deployments: { id: string; name: string }[] }>('/admin/routing');
  const names = new Map((routing.data?.deployments ?? []).map(d => [d.id, d.name]));
  const accounts = profile.allowedDeployments.map(id => ({ id: 'account:' + id, name: names.get(id) ?? id }));
  if (profile.paidFallbackEnabled) accounts.push({ id: 'paid', name: 'Paid API fallback' });
  const node = 'profile:' + profile.id, short = (name: string) => name.replace(/ \(@[^)]*\)$/, '');
  // Past a screenful of keys, one line per member keeps the picture readable; the table below lists every key.
  const byMember = new Map<string, KeyUse[]>();
  for (const key of keys) byMember.set(key.memberId, [...(byMember.get(key.memberId) ?? []), key]);
  const sources = keys.length <= 8 ? keys.map(k => ({ id: 'key:' + k.memberId + ':' + k.id, name: short(k.memberName) + ' · ' + k.label }))
    : [...byMember].map(([id, list]) => ({ id: 'member:' + id, name: short(list[0].memberName) + ' · ' + (list.length === 1 ? list[0].label : shortCount(list.length) + ' keys') }));
  return <Panel title={profile.name + ' routing'}>
    {!accounts.length && <Notice error>This profile has no accounts and paid fallback is off, so every request on its keys is refused. <a href={link('settings/profiles', profile.id)}>Add an account</a>.</Notice>}
    {!keys.length && <Notice>No active keys use this profile.</Notice>}
    <p className="cu-muted">Which accounts each key can reach. Lines show configured access, not traffic volume.</p>
    <FlowDiagram title="Subscription assignments" columns={[
      { name: keys.length <= 8 ? 'Keys' : 'Members', nodes: sources },
      { name: 'Profile', nodes: [{ id: node, name: profile.name }] },
      ...(accounts.length ? [{ name: 'Accounts', nodes: accounts }] : []),
    ]} links={[
      ...sources.map(s => ({ from: s.id, to: node, label: 'Assigned' })),
      ...accounts.map(a => ({ from: node, to: a.id, label: a.id === 'paid' ? 'When accounts run out' : 'Allowed' })),
    ]}/>
  </Panel>;
}
