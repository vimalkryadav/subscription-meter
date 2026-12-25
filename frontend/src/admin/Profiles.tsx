import { Figure, short } from '../shared/Figure';
import { useEffect, useState } from 'react';
import { link } from './navigation';
import { Drawer, Meter, usageTone } from './parts';
import './investigation.css';
import { Heading, Loading, money, MultiSelect, Notice, Select, useMutation, useResource } from './ui';

const path = '/admin/api/profiles';
interface KeyRef { memberId: string; keyId: string }
interface Limits { rpm: number | null; concurrency: number | null }
interface Policy extends Limits {
  name: string; description: string; accountMode: string; allowedDeployments: string[];
  paidFallbackEnabled: boolean; paidWeeklyBudgetUsd: number | null; scriptDeployment: string | null;
}
export interface Profile extends Policy { id: string; keys: KeyRef[]; spentUsd: number; archivedAt: string | null }
interface Deployment { id: string; name: string; kind: string; enabled: boolean }
const initial: Policy = { name: '', description: '', rpm: 120, concurrency: 10, accountMode: 'rotate',
  allowedDeployments: [], paidFallbackEnabled: false, paidWeeklyBudgetUsd: 100, scriptDeployment: 'codex-primary' };
export const limits = (p: Limits) => (p.rpm == null ? 'No RPM limit' : p.rpm + ' RPM') + ' · '
  + (p.concurrency == null ? 'No concurrency limit' : p.concurrency + ' concurrent');

export default function Profiles({ item }: { item: string }) {
  const profiles = useResource<Profile[]>(path), mutation = useMutation();
  const [edit, setEdit] = useState<Profile | 'new' | undefined>(item === 'new' ? 'new' : undefined);
  const [opened, setOpened] = useState(!item || item === 'new');
  const routing = useResource<{ deployments: Deployment[] }>('/admin/routing'), names = new Map((routing.data?.deployments ?? []).map(d => [d.id, d.name]));
  const archived = profiles.data?.filter(p => p.archivedAt) ?? [];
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
      <button className="cu-primary" disabled={mutation.busy} onClick={() => setEdit('new')}>Create profile</button></div>
  </Heading>
    <Notice error>{profiles.error || mutation.error}</Notice>
    {!opened && profiles.data && !linked && <Notice error>That profile no longer exists or is archived.</Notice>}
    {edit && <Editor key={edit === 'new' ? 'new' : edit.id} profile={edit === 'new' ? undefined : edit} close={close} saved={profiles.refresh} />}
    {profiles.loading && !profiles.data ? <Loading /> : <div className="cu-cards">{profiles.data?.filter(p => !p.archivedAt).map(p => <article className="cu-item" key={p.id} aria-label={p.name}>
      <div className="cu-split"><h2>{p.name}</h2><a href={link('keys', p.id)} aria-label={short(p.keys.length) + ' keys on ' + p.name}><Figure value={p.keys.length} /> {p.keys.length === 1 ? 'key' : 'keys'}</a></div>
      <p className="cu-muted">{p.description || 'No description'}</p>
      <dl className="cu-facts"><div><dt>Each key</dt><dd>{limits(p)}</dd></div><div><dt>Accounts · {p.accountMode === 'rotate' ? 'rotate' : 'in order'}</dt><dd>{p.allowedDeployments.map(id => names.get(id) ?? id).join(p.accountMode === 'rotate' ? ', ' : ' → ') || 'None'}</dd></div>
        <div><dt>Script calls</dt><dd>{p.scriptDeployment ? names.get(p.scriptDeployment) ?? p.scriptDeployment : 'Off'}</dd></div>
        <div><dt>Paid fallback</dt><dd>{!p.paidFallbackEnabled ? 'Off' : money(p.spentUsd) + (p.paidWeeklyBudgetUsd == null ? ' this week · no cap' : ' of ' + money(p.paidWeeklyBudgetUsd) + ' this week')}</dd></div></dl>
      {p.paidFallbackEnabled && Boolean(p.paidWeeklyBudgetUsd) && <Meter percent={100 * p.spentUsd / p.paidWeeklyBudgetUsd!} tone={usageTone(100 * p.spentUsd / p.paidWeeklyBudgetUsd!)} />}
      <div className="cu-bar"><button disabled={mutation.busy} onClick={() => setEdit(p)}>Edit</button><button disabled={mutation.busy} onClick={() => void action(p, 'duplicate')}>Duplicate</button>
        <button disabled={mutation.busy || p.id === 'default' || !!p.keys.length} title={p.id === 'default' ? 'Default cannot be archived' : p.keys.length ? 'Move its keys first' : undefined} onClick={() => void action(p, 'archive')}>Archive</button></div></article>)}</div>}
    {archived.length > 0 && <details><summary>Archived profiles (<Figure value={archived.length} />)</summary><ul>{archived.map(p => <li key={p.id}>{p.name} <span className="cu-muted">· {limits(p)} · {money(p.spentUsd)} this week</span></li>)}</ul></details>}
    <p className="cu-muted">Weekly spend includes pending reservations and resets Monday 5:30 AM IST. Assign keys in <a href="#/settings/members">Members & keys</a>.</p>
  </>;
}

function Editor({ profile, close, saved }: { profile?: Profile; close: () => void; saved: () => void }) {
  const routing = useResource<{ deployments: Deployment[] }>('/admin/routing'), mutation = useMutation();
  const [form, setForm] = useState<Policy>(profile ?? initial);
  const change = (fields: Partial<Policy>) => setForm({ ...form, ...fields });
  const accounts = form.allowedDeployments;
  const choices = routing.data?.deployments.filter(d => ['anthropic', 'codex'].includes(d.kind))
    .map(d => ({ value: d.id, label: d.name, note: d.enabled ? d.id : 'Disabled' })) ?? [];
  const scripts = routing.data?.deployments.filter(d => d.kind === 'codex').map(d => ({ value: d.id, label: d.name + (d.enabled ? '' : ' (disabled)') })) ?? [];
  if (form.scriptDeployment && !scripts.some(d => d.value === form.scriptDeployment)) scripts.push({ value: form.scriptDeployment, label: form.scriptDeployment + (routing.data ? ' (missing)' : '') });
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
  const title = profile ? 'Edit ' + profile.name : 'Create profile';
  return <Drawer label={title} title={title} onClose={close}>
    <Notice error>{routing.error || mutation.error}</Notice>
    <form onSubmit={async event => {
      event.preventDefault();
      const body = { ...Object.fromEntries(Object.keys(initial).map(k => [k, form[k as keyof Policy]])), scriptDeployment: form.scriptDeployment ?? '' };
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
      <Select label="Script calls" value={form.scriptDeployment ?? ''} onChange={value => change({ scriptDeployment: value || null })} items={[{ value: '', label: 'Off' }, ...scripts]} />
      <p className="cu-muted">Claude refuses API calls that don’t come from Claude Code, such as Python scripts. This Codex account answers them instead, so the reply comes from GPT. Claude Code requests never use it.</p>
      <div className="cu-bar"><label><input type="checkbox" checked={form.paidFallbackEnabled} onChange={e => change({ paidFallbackEnabled: e.target.checked })} />Paid fallback</label>
        {form.paidFallbackEnabled && number('paidWeeklyBudgetUsd', 'Shared weekly budget (USD)')}</div>
      {!accounts.length && <p>No subscriptions selected. {form.paidFallbackEnabled ? 'Eligible requests will go straight to paid fallback.' : 'Requests will be refused.'}</p>}
      <div className="cu-bar"><button className="cu-primary" disabled={mutation.busy || !form.name.trim()}>Save profile</button>
        <button type="button" disabled={mutation.busy} onClick={close}>Cancel</button></div>
    </form>
  </Drawer>;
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
        <strong><Figure value={count} /> {count === 1 ? 'key' : 'keys'} selected</strong>
        <Select label="Apply profile" value={target} items={[{ value: '', label: 'Choose profile' }, ...items]} onChange={setTarget} />
        <button className="cu-primary" disabled={!target || mutation.busy} onClick={() => void assign(target)}>{mutation.busy ? 'Applying…' : <>Apply to <Figure value={count} /></>}</button>
        <button onClick={() => setSelected([])}>Clear</button>
      </> : <span className="cu-muted">Tick keys to change their profile together.</span>}
    </div></>;
  /** `compact` puts the key's name beside its profile for lists; the panel shows limits instead. */
  function control(memberId: string, key: ProfileKey, compact = false) {
    const matches = (r: KeyRef) => r.memberId === memberId && r.keyId === key.id;
    const ref = { memberId, keyId: key.id };
    return <div className="cu-key-profile">
      {/* Bulk selection belongs to the list. Revoked keys appear only in the panel and move one at a time. */}
      {compact && <input type="checkbox" aria-label={'Select ' + key.label} checked={selected.some(matches)}
        onChange={e => setSelected(e.target.checked ? [...selected, ref] : selected.filter(r => !matches(r)))} />}
      {compact && <span className="cu-key-name" title={limits(key)}>{key.label}</span>}
      {items.length ? <Select label={"Profile for "+key.label} value={key.profileId} items={items} disabled={mutation.busy} onChange={id=>void assign(id,ref)}/> : <span>{key.profileName}</span>}
      {!compact && <span className="cu-muted">{limits(key)} · <a href={link('settings/profiles', key.profileId)}>Edit profile</a></span>}
    </div>;
  }
  return { toolbar, control, error: mutation.error };
}
