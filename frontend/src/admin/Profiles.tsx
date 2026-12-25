import { useEffect, useState } from 'react';
import { link } from './navigation';
import { Heading, Loading, money, MultiSelect, Notice, Panel, Select, Table, useMutation, useResource } from './ui';

const path = '/admin/api/profiles';
interface KeyRef { memberId: string; keyId: string }
interface Limits { rpm: number | null; concurrency: number | null }
interface Policy extends Limits {
  name: string; description: string; accountMode: string; allowedDeployments: string[];
  paidFallbackEnabled: boolean; paidWeeklyBudgetUsd: number | null;
}
export interface Profile extends Policy { id: string; keys: KeyRef[]; spentUsd: number; archivedAt: string | null }
interface Deployment { id: string; name: string; kind: string; enabled: boolean }
const initial: Policy = { name: '', description: '', rpm: 120, concurrency: 10, accountMode: 'rotate',
  allowedDeployments: [], paidFallbackEnabled: false, paidWeeklyBudgetUsd: 100 };
export const limits = (p: Limits) => (p.rpm == null ? 'No RPM limit' : p.rpm + ' RPM') + ' · '
  + (p.concurrency == null ? 'No concurrency limit' : p.concurrency + ' concurrent');

export default function Profiles({ item }: { item: string }) {
  const profiles = useResource<Profile[]>(path), mutation = useMutation();
  const [edit, setEdit] = useState<Profile | 'new' | undefined>(item === 'new' ? 'new' : undefined);
  const [opened, setOpened] = useState(!item || item === 'new');
  const linked = profiles.data?.find(p => p.id === item && !p.archivedAt);
  useEffect(() => { if (!opened && linked) { setEdit(linked); setOpened(true); } }, [opened, linked]);
  function close() { setEdit(undefined); if (item) location.hash = link('settings/profiles'); }
  async function action(p: Profile, command: 'duplicate' | 'archive') {
    try {
      const copy = await mutation.run<Profile>(path + '/' + p.id + '/' + command, 'POST');
      profiles.refresh();
      if (copy) setEdit(copy);
    } catch { /* shown below */ }
  }
  return <><Heading title="Profiles" subtitle="Each gateway key has its own request limits. Keys on the same profile share one paid budget.">
    <div className="cu-bar"><button onClick={profiles.refresh} disabled={profiles.loading}>Refresh</button>
      <button className="cu-primary" disabled={!!edit || mutation.busy} onClick={() => setEdit('new')}>Create profile</button></div>
  </Heading>
    <Notice error>{profiles.error || mutation.error}</Notice>
    {!opened && profiles.data && !linked && <Notice error>That profile no longer exists or is archived.</Notice>}
    {edit && <Editor key={edit === 'new' ? 'new' : edit.id} profile={edit === 'new' ? undefined : edit} close={close} saved={profiles.refresh} />}
    {profiles.loading && !profiles.data ? <Loading /> : <Panel title="Gateway key profiles">
      <p className="cu-muted">Weekly spend includes pending reservations and resets Monday at 00:00 UTC. Assign keys in <a href="#/settings/members">Members & keys</a>.</p>
      <Table headings={['Profile', 'Keys', 'Per key', 'Accounts', 'Paid this week', 'Actions']}>
        {profiles.data?.map(p => <tr key={p.id}><td><strong>{p.name}</strong>{p.archivedAt && ' · Archived'}<br />{p.description}</td>
          <td>{p.archivedAt ? p.keys.length : <a href={link('keys', p.id)}>{p.keys.length}</a>}</td><td>{limits(p)}</td><td>{p.accountMode === 'rotate' ? 'Rotate' : 'In order'}<br />{p.allowedDeployments.join(' → ') || 'None'}</td>
          <td>{money(p.spentUsd)} / {p.paidWeeklyBudgetUsd == null ? 'No cap' : money(p.paidWeeklyBudgetUsd)}{!p.paidFallbackEnabled && ' · Off'}</td>
          <td>{!p.archivedAt && <div className="cu-bar">
            <button disabled={!!edit || mutation.busy} onClick={() => setEdit(p)}>Edit</button>
            <button disabled={!!edit || mutation.busy} onClick={() => void action(p, 'duplicate')}>Duplicate</button>
            <button disabled={!!edit || mutation.busy || p.id === 'default' || !!p.keys.length} onClick={() => void action(p, 'archive')}>Archive</button>
          </div>}</td></tr>)}
      </Table></Panel>}
  </>;
}

function Editor({ profile, close, saved }: { profile?: Profile; close: () => void; saved: () => void }) {
  const routing = useResource<{ deployments: Deployment[] }>('/admin/routing'), mutation = useMutation();
  const [form, setForm] = useState<Policy>(profile ?? initial);
  const change = (fields: Partial<Policy>) => setForm({ ...form, ...fields });
  const accounts = form.allowedDeployments;
  const choices = routing.data?.deployments.filter(d => ['anthropic', 'codex'].includes(d.kind))
    .map(d => ({ value: d.id, label: d.name, note: d.enabled ? d.id : 'Disabled' })) ?? [];
  function move(index: number, by: number) {
    const next = [...accounts];
    next.splice(index + by, 0, ...next.splice(index, 1));
    change({ allowedDeployments: next });
  }
  function number(field: 'rpm' | 'concurrency' | 'paidWeeklyBudgetUsd', label: string) {
    const budget = field === 'paidWeeklyBudgetUsd', value = form[field];
    return <div><label>{label}<input type="number" required disabled={value == null} min={budget ? 0 : 1} step={budget ? 0.000001 : 1}
      value={value == null || Number.isNaN(value) ? '' : value} onChange={e => change({ [field]: e.target.valueAsNumber })} /></label>
      <label><input type="checkbox" checked={value == null} onChange={e => change({ [field]: e.target.checked ? null : initial[field] })} />
        {budget ? 'No cap' : 'No limit'}</label></div>;
  }
  return <Panel title={profile ? 'Edit ' + profile.name : 'Create profile'}>
    <Notice error>{routing.error || mutation.error}</Notice>
    <form onSubmit={async event => {
      event.preventDefault();
      const body = Object.fromEntries(Object.keys(initial).map(k => [k, form[k as keyof Policy]]));
      try { await mutation.run(profile ? path + '/' + profile.id : path, profile ? 'PUT' : 'POST', body); saved(); close(); }
      catch { /* keep draft */ }
    }}>
      <div className="cu-filter-grid">
        <label>Name<input autoFocus required maxLength={100} value={form.name} onChange={e => change({ name: e.target.value })} /></label>
        <label>Description<input value={form.description} onChange={e => change({ description: e.target.value })} /></label>
        {number('rpm', 'Requests per minute')}{number('concurrency', 'Concurrent requests')}
        <MultiSelect label="Allowed accounts" values={accounts} items={choices} onChange={allowedDeployments => change({ allowedDeployments })} />
        <Select label="New sessions" value={form.accountMode} onChange={accountMode => change({ accountMode })}
          items={[{ value: 'in_order', label: 'In order' }, { value: 'rotate', label: 'Rotate' }]} />
      </div>
      <ol>{accounts.map((id, i) => <li key={id}><div className="cu-bar">{choices.find(d => d.value === id)?.label ?? id + ' (missing)'}
        <button type="button" disabled={!i} aria-label={'Move ' + id + ' up'} onClick={() => move(i, -1)}>↑</button>
        <button type="button" disabled={i === accounts.length - 1} aria-label={'Move ' + id + ' down'} onClick={() => move(i, 1)}>↓</button>
        <button type="button" onClick={() => change({ allowedDeployments: accounts.filter(a => a !== id) })}>Remove</button>
      </div></li>)}</ol>
      <div className="cu-bar"><label><input type="checkbox" checked={form.paidFallbackEnabled} onChange={e => change({ paidFallbackEnabled: e.target.checked })} />Paid fallback</label>
        {form.paidFallbackEnabled && number('paidWeeklyBudgetUsd', 'Shared weekly budget (USD)')}</div>
      {!accounts.length && <p>No subscriptions selected. {form.paidFallbackEnabled ? 'Eligible requests will go straight to paid fallback.' : 'Requests will be refused.'}</p>}
      <div className="cu-bar"><button className="cu-primary" disabled={mutation.busy || !form.name.trim()}>Save profile</button>
        <button type="button" disabled={mutation.busy} onClick={close}>Cancel</button></div>
    </form>
  </Panel>;
}

export interface ProfileKey extends Limits { id: string; label: string; profileId: string; profileName: string; active?: boolean }
export function useAssignments(refresh: () => void) {
  const profiles = useResource<Profile[]>(path), mutation = useMutation();
  const [selected, setSelected] = useState<KeyRef[]>([]), [target, setTarget] = useState('');
  const items = profiles.data?.filter(p => !p.archivedAt).map(p => ({ value: p.id, label: p.name })) ?? [];
  async function assign(profileId: string, key?: KeyRef) {
    try {
      if (key) await mutation.run('/admin/api/keys/' + key.memberId + '/' + key.keyId + '/profile', 'PUT', { profileId });
      else await mutation.run(path + '/' + profileId + '/assign', 'POST', { keys: selected });
      if (!key) setSelected([]);
      refresh();
    } catch { /* error in toolbar */ }
  }
  // Bulk changes live in one bar above the keys; it only offers actions once keys are ticked.
  const count = selected.length;
  const toolbar = <><Notice error>{profiles.error || mutation.error}</Notice>
    <div className={'cu-bulk-bar' + (count ? ' is-active' : '')} role="region" aria-label="Change profile for selected keys">
      {count ? <>
        <strong>{count} {count === 1 ? 'key' : 'keys'} selected</strong>
        <Select label="Apply profile" value={target} items={[{ value: '', label: 'Choose profile' }, ...items]} onChange={setTarget} />
        <button className="cu-primary" disabled={!target || mutation.busy} onClick={() => void assign(target)}>{mutation.busy ? 'Applying…' : 'Apply to ' + count}</button>
        <button onClick={() => setSelected([])}>Clear</button>
      </> : <span className="cu-muted">Tick keys to change their profile together.</span>}
    </div></>;
  function control(memberId: string, key: ProfileKey) {
    const matches = (r: KeyRef) => r.memberId === memberId && r.keyId === key.id;
    const ref = { memberId, keyId: key.id };
    return <div className="cu-key-profile">
      {/* A revoked key can only be moved on its own, for example to free a profile for archiving. */}
      {key.active !== false && <input type="checkbox" aria-label={'Select ' + key.label} checked={selected.some(matches)}
        onChange={e => setSelected(e.target.checked ? [...selected, ref] : selected.filter(r => !matches(r)))} />}
      {items.length ? <Select label={"Profile for "+key.label} value={key.profileId} items={items} disabled={mutation.busy} onChange={id=>void assign(id,ref)}/> : <span>{key.profileName}</span>}
      <span className="cu-muted">{limits(key)} · <a href={link('settings/profiles', key.profileId)}>Edit profile</a></span>
    </div>;
  }
  return { toolbar, control };
}
