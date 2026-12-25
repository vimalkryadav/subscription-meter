import {StatusLabel} from '../shared/design';
import { limits, useAssignments, type ProfileKey } from './Profiles';
import { ago, Avatar, Drawer, Meter, span, Strip } from './parts';
import { Figure, short } from '../shared/Figure';
import './investigation.css';
import { useEffect, useState } from 'react';
import { ApiError } from '../shared/api';
import type { FormEvent } from 'react';
import { Confirm, figure, date, Heading, Loading, Notice, Segments, Select, Table, text, useMutation, useResource } from './ui';
import type { Row } from './ui';
import { link } from './navigation';
import { openRequestScope } from './search';

interface Member { id: string; name: string; keyPrefix: string; rpm: number; concurrency: number; active: boolean; managed: boolean; managedByMe: boolean; loginDisabled: boolean }
function useMemberDefaults(rpm=120, concurrency=10) {
  const [rate,setRate]=useState(String(rpm)), [parallel,setParallel]=useState(String(concurrency))
  const values={rpm:Number(rate),concurrency:Number(parallel)}
  const valid=Number.isInteger(values.rpm)&&values.rpm>=1&&values.rpm<=600&&Number.isInteger(values.concurrency)&&values.concurrency>=1&&values.concurrency<=20
  const fields=<details className="legacy-settings">
    <summary>Legacy member limits</summary>
    <p className="cu-muted">These values are stored with the member. The assigned <a href="#/settings/profiles">profile</a> sets the limits enforced on gateway keys.</p>
    <label>Requests / minute<input type="number" required min={1} max={600} value={rate} onChange={e=>setRate(e.target.value)}/></label>
    <label>Concurrent requests<input type="number" required min={1} max={20} value={parallel} onChange={e=>setParallel(e.target.value)}/></label>
  </details>
  return {values,valid,fields}
}
interface KeyActivity extends GatewayKey { lastUsedAt: string | null; requests: number; tokens: number }
const latest = (keys: KeyActivity[]) => keys.reduce<string | null>((last, key) => key.lastUsedAt && (!last || key.lastUsedAt > last) ? key.lastUsedAt : last, null);
const lastWeek = (id: string) => { const now = Date.now(); openRequestScope({ memberId: id }, new Date(now - 7 * 86400000).toISOString(), new Date(now).toISOString()); };
/** Members tab: who has access and what they use. Every change happens in Settings. */
export function MemberDirectory() {
  const members = useResource<Member[]>('/admin/members'), activity = useResource<Record<string, KeyActivity[]>>('/admin/api/member-keys');
  const [search, setSearch] = useState(''), [state, setState] = useState('active'), [order, setOrder] = useState('requests'), [open, setOpen] = useState('');
  const keysOf = (id: string) => activity.data?.[id] ?? [], total = (keys: KeyActivity[], field: 'requests' | 'tokens') => keys.reduce((sum, key) => sum + key[field], 0);
  const people = (filterMembers(members.data, search, state, id => keysOf(id).map(key => key.label + ' ' + key.keyPrefix + ' ' + key.profileName).join(' ')) ?? []).map(member => {
    const keys = keysOf(member.id); return { member, keys, active: keys.filter(key => key.active), requests: total(keys, 'requests'), tokens: total(keys, 'tokens'), last: latest(keys) };
  }).sort((a, b) => order === 'requests' ? b.requests - a.requests : order === 'recent' ? (b.last ?? '').localeCompare(a.last ?? '') : a.member.name.localeCompare(b.member.name));
  const most = Math.max(1, ...people.map(person => person.requests)), chosen = people.find(person => person.member.id === open);
  return <><Heading title="Members" subtitle="Who has access, how much they use and which keys they hold."><div className="cu-heading-actions"><button onClick={() => { members.refresh(); activity.refresh(); }} disabled={members.loading || activity.loading}>Refresh</button><a className="cu-button" href={link('settings/members')}>Configure members</a></div></Heading>
    <Notice error>{members.error || activity.error}</Notice>
    {!members.data || (!activity.data && activity.loading) ? members.loading && <Loading /> : <>
      <section className="cu-panel"><Strip items={[['Members', figure(people.length)], ['Used it this week', figure(people.filter(person => person.requests).length)], ['Active keys', figure(people.reduce((sum, person) => sum + person.active.length, 0))],
        ['Requests (7d)', <Figure value={people.reduce((sum, person) => sum + person.requests, 0)} />], ['Tokens (7d)', <Figure value={people.reduce((sum, person) => sum + person.tokens, 0)} />]]} /></section>
      <div className="cu-toolbar"><Segments label="Access" value={state} onChange={setState} values={[{ value: 'active', label: 'Active' }, { value: 'revoked', label: 'Revoked' }, { value: 'all', label: 'All' }]} />
        <label className="cu-search-field">Search members<input type="search" value={search} onChange={event => setSearch(event.target.value)} placeholder="Name, key or profile" /></label>
        <Select label="Sort by" value={order} onChange={setOrder} items={[{ value: 'requests', label: 'Most requests' }, { value: 'recent', label: 'Last active' }, { value: 'name', label: 'Name' }]} /></div>
      <div className="rq-list"><Table label="Members" headings={['Member', 'Keys', 'Profile', 'Requests (7d)', 'Last active']} empty={!people.length}>{people.map(({ member, active, requests, last }) => <tr key={member.id} className={member.id === open ? 'rq-open' : undefined} onClick={event => { if (!(event.target as HTMLElement).closest('a, button')) setOpen(member.id); }}>
        <td><div className="cu-person"><Avatar name={member.name} /><div><button className="cu-link rq-name" onClick={() => setOpen(member.id)} aria-label={'Open ' + member.name}>{member.name}</button>{!member.active ? <StatusLabel status="crit">Revoked</StatusLabel> : member.managed && <span className="cu-muted">Managed by Admin</span>}{member.loginDisabled && <span className="cu-muted">Login disabled</span>}</div></div></td>
        <td>{active.length ? <>{figure(active.length)} active</> : <span className="cu-muted">None</span>}</td>
        <td>{[...new Map(active.map(key => [key.profileId, key.profileName]))].map(([id, name]) => <a className="cu-badge" key={id} href={link('keys', id)}>{name}</a>)}</td>
        <td><span className="cu-share"><Meter percent={100 * requests / most} />{figure(requests)}</span></td><td>{ago(last)}</td></tr>)}</Table></div></>}
    {chosen && <Drawer key={open} label={'Member ' + chosen.member.name} title={chosen.member.name} onClose={() => setOpen('')} header={<div className="cu-bar"><MemberStatus member={chosen.member} /></div>}>
      <Strip items={[['Requests (7d)', figure(chosen.requests)], ['Tokens (7d)', <Figure value={chosen.tokens} />], ['Last active', ago(chosen.last)]]} />
      <div className="cu-bar"><button className="cu-primary" onClick={() => lastWeek(open)}>View requests</button><a className="cu-button" href={link('settings/members', open)}>Configure</a></div>
      <h3>Keys</h3>{chosen.keys.map(key => <article className="cu-key-card" key={key.id}><div className="cu-bar"><strong>{key.label}</strong><code>{key.keyPrefix}</code>{!key.active && <StatusLabel status="crit">Revoked</StatusLabel>}</div>
        <p>Profile <a href={link('keys', key.profileId)}>{key.profileName}</a> <span className="cu-muted">· {limits(key)}</span></p>
        <p className="cu-muted">{figure(key.requests)} requests in 7 days{key.lastUsedAt && ' · last used ' + ago(key.lastUsedAt).toLowerCase()}</p></article>)}</Drawer>}
  </>;
}
const filterMembers = (members: Member[] | undefined, search: string, state: string, more: (id: string) => string = () => '') => members?.filter(member => (state === 'all' || member.active === (state === 'active')) && (member.name + ' ' + member.keyPrefix + ' ' + more(member.id)).toLowerCase().includes(search.toLowerCase()));
function MemberFilters({ search, setSearch, state, setState }: { search: string; setSearch: (v: string) => void; state: string; setState: (v: string) => void }) {
  return <div className="cu-toolbar"><label className="cu-search-field">Search members<input type="search" value={search} onChange={event => setSearch(event.target.value)} placeholder="Name or key prefix" /></label><Select label="Access" value={state} onChange={setState} items={[{ value: 'active', label: 'Active' }, { value: 'revoked', label: 'Revoked' }, { value: 'all', label: 'All members' }]} /></div>;
}
function MemberStatus({ member }: { member: Member }) {
  return <><StatusLabel status={member.active?'good':'crit'}>{member.active?'Active':'Revoked'}</StatusLabel>{member.managed && <span className="cu-badge">Managed by Admin</span>}{member.loginDisabled && <StatusLabel status="warn">Login disabled</StatusLabel>}</>;
}
export function Members({ item }: { item: string }) {
  const defaults=useMemberDefaults();
  const members = useResource<Member[]>('/admin/members'), create = useMutation(), revoke = useMutation();
  const [name, setName] = useState('');
  const assignments = useAssignments(() => refresh());
  const [showCreate, setShowCreate] = useState(false), [search, setSearch] = useState(''), [state, setState] = useState('active');
  const visibleMembers = filterMembers(members.data, search, state);
  const activity = useResource<Record<string, KeyActivity[]>>('/admin/api/member-keys'), keysOf = (id: string) => activity.data?.[id] ?? [];
  const refresh = () => { members.refresh(); activity.refresh(); };
  const [open, setOpen] = useState(item), chosen = members.data?.find(member => member.id === open);
  function close() { setOpen(''); setShown(null); setRevealNote(''); setClaiming(false); if (item) location.hash = link('settings/members'); }
  const [issued, setIssued] = useState(''), [copyMessage, setCopyMessage] = useState('');
  const [revoking, setRevoking] = useState<Member | null>(null), [restoring, setRestoring] = useState<Member | null>(null);
  const manage = useMutation(), [claiming, setClaiming] = useState(false), [disableLogin, setDisableLogin] = useState(true);
  async function changeOwner(member: Member) {
    try {
      await manage.run('/admin/api/managed-members/' + encodeURIComponent(member.id), member.managedByMe ? 'DELETE' : 'POST',
        member.managedByMe ? undefined : { disableLogin });
      setClaiming(false); refresh();
    } catch { /* hook renders error */ }
  }
  const reveal = useMutation(), [shown, setShown] = useState<{ name: string; key: string } | null>(null), [revealNote, setRevealNote] = useState('');
  async function showKey(member: Member) {
    setRevealNote(''); setShown(null);
    try { const result = await reveal.run<{ key: string }>('/admin/members/' + encodeURIComponent(member.id) + '/key', 'GET'); if (result) setShown({ name: member.name, key: result.key }); }
    catch (failure) { reveal.clearError(); setRevealNote(failure instanceof ApiError && failure.status === 409 ? member.name + '’s current key is unavailable. Rotate the key in Managed keys or through the member portal to get a replacement.' : 'Could not load the key. Try again.'); }
  }
  async function submit(event: FormEvent) {
    event.preventDefault(); setIssued(''); setCopyMessage('');
    try { const result = await create.run<{ key: string }>('/admin/members', 'POST', { name: name.trim(), ...defaults.values }); if (result) { setIssued(result.key); setName(''); refresh(); } } catch { /* hook renders error */ }
  }
  const copy = async (key: string, say: (message: string) => void) => { try { await navigator.clipboard.writeText(key); say('Key copied.'); } catch { say('Clipboard unavailable. Select and copy the key directly.'); } };
  return <><Heading title="Members & keys" subtitle="Give keys a profile here. Open a member to show, manage, revoke or restore access."><div className="cu-heading-actions"><button onClick={refresh} disabled={members.loading || activity.loading}>Refresh</button><button className="cu-primary" onClick={() => setShowCreate(true)}>Create member key</button></div></Heading>
    <Notice error>{members.error || activity.error}</Notice>
    <MemberFilters {...{ search, setSearch, state, setState }} />{assignments.toolbar}
    {!members.data || !activity.data ? (members.loading || activity.loading) && <Loading /> : <div className="rq-list"><Table label="Members and keys" headings={['Member', 'Keys and profiles', 'Requests (7d)', '']} empty={!visibleMembers?.length}>{visibleMembers?.map(member => { const keys = keysOf(member.id).filter(key => key.active);
      return <tr key={member.id} className={member.id === open ? 'rq-open' : undefined}><td><div className="cu-person"><Avatar name={member.name} /><div><button className="cu-link rq-name" onClick={() => setOpen(member.id)} aria-label={'Manage ' + member.name}>{member.name}</button>{!member.active ? <StatusLabel status="crit">Revoked</StatusLabel> : member.managed && <span className="cu-muted">Managed by Admin</span>}{member.loginDisabled && <span className="cu-muted">Login disabled</span>}</div></div></td>
        <td>{keys.length ? keys.map(key => <div className="cu-key-line" key={key.id}>{assignments.control(member.id, key, true)}</div>) : <span className="cu-muted">No active keys</span>}</td>
        <td>{figure(keysOf(member.id).reduce((sum, key) => sum + key.requests, 0))}</td><td><button className="sm" onClick={() => setOpen(member.id)}>Manage</button></td></tr>; })}</Table></div>}
    {showCreate && <Drawer label="Create a member key" title="Create a member key" onClose={() => { setShowCreate(false); setIssued(''); setCopyMessage(''); }}>
      <form onSubmit={submit} className="cu-form"><label>Name<input autoFocus required maxLength={100} value={name} onChange={event => setName(event.target.value)} /></label><p className="cu-muted">New keys start on Default. Members can also request their own key through the member portal.</p>{defaults.fields}<button className="cu-primary" disabled={create.busy||!defaults.valid}>Create member key</button></form><Notice error>{create.error}</Notice>
      {issued && <div className="cu-secret"><p>Copy this key for the member. You can view it again later with Show key.</p><code>{issued}</code><div className="cu-bar"><button onClick={() => void copy(issued, setCopyMessage)}>Copy key</button><button onClick={() => { setIssued(''); setCopyMessage('Key hidden.'); }}>Hide key</button><span role="status">{copyMessage}</span></div></div>}</Drawer>}
    {item && members.data && !chosen && open && <Notice error>That member no longer exists. <a href={link('settings/members')}>Show all members</a></Notice>}
    {chosen && <Drawer key={open} label={'Manage ' + chosen.name} title={chosen.name} onClose={close} header={<div className="cu-bar"><MemberStatus member={chosen} /></div>}>
      <Notice error>{revoke.error || manage.error || assignments.error}</Notice><Notice>{revealNote}</Notice>
      <h3>Keys</h3>{keysOf(open).map(key => <article className="cu-key-card" key={key.id}><div className="cu-bar"><strong>{key.label}</strong><code>{key.keyPrefix}</code>{!key.active && <StatusLabel status="crit">Revoked</StatusLabel>}</div>
        {assignments.control(open, key)}<p className="cu-muted">{figure(key.requests)} requests in 7 days{key.lastUsedAt && ' · last used ' + ago(key.lastUsedAt).toLowerCase()}</p></article>)}
      <div className="cu-bar"><button disabled={!chosen.active || reveal.busy} onClick={() => void showKey(chosen)}>Show key</button>{chosen.managedByMe && <a className="cu-button" href={link('settings/managed-keys', open)}>Manage keys</a>}</div>
      {shown && <div className="cu-secret"><p>{shown.name}’s current key. This view was recorded in the admin action log.</p><code>{shown.key}</code><div className="cu-bar"><button onClick={() => void copy(shown.key, setRevealNote)}>Copy key</button><button onClick={() => setShown(null)}>Hide key</button></div></div>}
      <h3>Management</h3><p className="cu-muted">{chosen.managedByMe ? 'You create, rename, rotate and revoke this member’s keys.' : chosen.managed ? 'Another administrator manages this member.' : 'Manage this member under Admin to create, rename and rotate their keys yourself.'}</p>
      {chosen.managedByMe ? <button disabled={manage.busy} onClick={() => void changeOwner(chosen)}>Stop managing</button> : !chosen.managed && (claiming ? <form className="cu-form" onSubmit={event => { event.preventDefault(); void changeOwner(chosen); }}>
        <label className="cu-check"><input autoFocus type="checkbox" checked={disableLogin} onChange={event => setDisableLogin(event.target.checked)} />Disable this member’s portal login</label><div className="cu-bar"><button className="cu-primary" disabled={manage.busy}>Manage under Admin</button><button type="button" disabled={manage.busy} onClick={() => setClaiming(false)}>Cancel</button></div></form>
        : <button disabled={manage.busy} onClick={() => { setClaiming(true); setDisableLogin(true); }}>Manage under Admin</button>)}
      {chosen.active && <section className="danger-zone"><h3>Revoke access</h3><p>New requests from this member are blocked straight away.</p><button className="cu-danger" onClick={() => setRevoking(chosen)}>Revoke</button></section>}
      {!chosen.active && <section><h3>Restore access</h3><p className="cu-muted">The original key works again with the same profile, so the member has nothing to set up. Additional keys stay revoked.</p><button className="cu-primary" disabled={revoke.busy} onClick={() => setRestoring(chosen)}>Restore access</button></section>}</Drawer>}
    {restoring && <Confirm title={'Restore access for ' + restoring.name + '?'} description="Their original key can send requests again straight away." busy={revoke.busy} onClose={() => setRestoring(null)} onConfirm={async () => { try { await revoke.run('/admin/members/' + encodeURIComponent(restoring.id) + '/restore', 'POST'); refresh(); } catch { /* shown in the panel */ } setRestoring(null); }} />}
    {revoking && <Confirm title={'Revoke access for ' + revoking.name + '?'} description="New gateway requests will be blocked. In-flight requests may finish." busy={revoke.busy} onClose={() => setRevoking(null)} onConfirm={async () => { try { await revoke.run('/admin/members/' + encodeURIComponent(revoking.id), 'DELETE'); refresh(); } catch { /* shown in the panel */ } setRevoking(null); }} />}
  </>;
}
interface GatewayKey extends ProfileKey { keyPrefix: string; active: boolean }

interface Approval { state: string; request: { id: string; displayName: string; username: string; reason: string; requestedAt: string; rpm: number; concurrency: number } }
export function Approvals() {
  const resource = useResource<Approval[]>('/admin/key-requests');
  const [filter, setFilter] = useState('pending'), [search, setSearch] = useState('');
  const group = (item: Approval) => item.state === 'pending' ? 'pending' : 'reviewed', all = resource.data ?? [];
  const items = all.filter(item => (filter === 'all' || group(item) === filter) && (item.request.displayName + ' ' + item.request.username + ' ' + item.request.reason).toLowerCase().includes(search.toLowerCase()));
  const label = (name: string, value: string) => name + ' (' + short(value === 'all' ? all.length : all.filter(item => group(item) === value).length) + ')';
  return <><Heading title="Access requests" subtitle="Approve people so they can collect their own key. New keys start on Default."><button onClick={resource.refresh} disabled={resource.loading}>Refresh requests</button></Heading><Notice error>{resource.error}</Notice>
    <div className="cu-toolbar"><Segments label="Status" value={filter} onChange={setFilter} values={[{ value: 'pending', label: label('Waiting', 'pending') }, { value: 'reviewed', label: label('Reviewed', 'reviewed') }, { value: 'all', label: label('All', 'all') }]} /><label className="cu-search-field">Search requests<input type="search" value={search} onChange={event => setSearch(event.target.value)} placeholder="Name, username or reason" /></label></div>
    {resource.loading ? <Loading /> : items.length ? <div className="cu-cards">{items.map(item => <ApprovalCard key={item.request.id + ':' + item.state} item={item} refresh={resource.refresh} />)}</div> : <p className="cu-empty" role="status">{filter === 'pending' && !search ? 'Nobody is waiting for access.' : 'No matching requests.'}</p>}</>;
}
function ApprovalCard({ item, refresh }: { item: Approval; refresh: () => void }) {
  const request = item.request, mutation = useMutation();
  const defaults=useMemberDefaults(request.rpm||120, request.concurrency||10);
  const [confirm, setConfirm] = useState(false);
  async function decide(approve: boolean) { try { await mutation.run('/admin/key-requests/' + encodeURIComponent(request.id) + '/decision', 'POST', approve?{approve,...defaults.values}:{approve}); refresh(); } catch { /* shown on the card */ } }
  const pending = item.state === 'pending';
  return <article className="cu-item" aria-label={'Request from ' + request.displayName}><div className="cu-person"><Avatar name={request.displayName} /><div><strong>{request.displayName}</strong><span className="cu-muted">@{request.username} · <span title={date(request.requestedAt)}>{ago(request.requestedAt)}</span></span></div>
      {!pending && <StatusLabel status={['active', 'approved'].includes(item.state) ? 'good' : 'crit'}>{item.state}</StatusLabel>}</div>
    <p>{request.reason}</p>
    {pending ? <>{defaults.fields}<div className="cu-bar"><button className="cu-primary" disabled={mutation.busy||!defaults.valid} onClick={() => void decide(true)}>Approve</button><button disabled={mutation.busy} onClick={() => void decide(false)}>Reject</button></div></> : request.rpm != null && <p className="cu-muted">{request.rpm} RPM · {request.concurrency} concurrent (legacy member limits)</p>}
    {['active', 'approved'].includes(item.state) && <button className="sm" disabled={mutation.busy} onClick={() => setConfirm(true)}>Revoke</button>}<Notice error>{mutation.error}</Notice>
    {confirm && <Confirm title={'Revoke access for @' + request.username + '?'} description="New requests using this member key will be blocked. Current requests may finish." busy={mutation.busy} onClose={() => setConfirm(false)} onConfirm={async () => { try { await mutation.run('/admin/key-requests/' + encodeURIComponent(request.id) + '/revoke', 'POST', {}); setConfirm(false); refresh(); } catch { setConfirm(false); } }} />}
  </article>;
}

/** Everyone who can sign in, with their sessions in a side panel. */
export function Accounts() {
  const [search, setSearch] = useState(''), [applied, setApplied] = useState(''), [open, setOpen] = useState<Row | null>(null);
  // The server searches, so wait for a pause in typing.
  useEffect(() => { const timer = setTimeout(() => setApplied(search.trim()), 300); return () => clearTimeout(timer); }, [search]);
  const accounts = useResource<Row[]>('/admin/accounts?search=' + encodeURIComponent(applied)), account = accounts.data?.find(row => row.id === open?.id) ?? open;
  return <><Heading title="Portal accounts & sessions" subtitle="Who can sign in, and where they are signed in."><button onClick={accounts.refresh} disabled={accounts.loading}>Refresh</button></Heading><Notice error>{accounts.error}</Notice>
    <div className="cu-toolbar"><label className="cu-search-field">Search accounts<input type="search" maxLength={100} value={search} onChange={event => setSearch(event.target.value)} placeholder="Username or display name" /></label></div>
    {!accounts.data ? accounts.loading && <Loading /> : <div className="rq-list"><Table label="Portal accounts" headings={['Account', 'Gateway access', 'Member key', '']} empty={!accounts.data.length}>{accounts.data.map(row => <tr key={text(row.id)} className={row.id === account?.id ? 'rq-open' : undefined} onClick={event => { if (!(event.target as HTMLElement).closest('button')) setOpen(row); }}>
      <td><div className="cu-person"><Avatar name={text(row.display_name)} /><div><button className="cu-link rq-name" onClick={() => setOpen(row)} aria-label={'Open ' + text(row.display_name)}>{text(row.display_name)}</button><span className="cu-muted">@{text(row.username)}{row.role === 'admin' && ' · Administrator'}</span></div></div></td>
      <td>{row.member_active === false ? 'Revoked' : row.access_state ? text(row.access_state) : 'No key request'}{Boolean(row.disabled_at) && <> <StatusLabel status="warn">Login disabled</StatusLabel></>}</td><td><code>{text(row.key_prefix)}</code></td><td><button className="sm" onClick={() => setOpen(row)}>View sessions</button></td></tr>)}</Table></div>}
    <p className="cu-muted">Up to 100 matches.</p>
    {account && <Drawer key={text(account.id)} label={'Sessions for ' + text(account.username)} title={text(account.display_name)} onClose={() => setOpen(null)} header={<p className="cu-muted">@{text(account.username)} · {text(account.role)}</p>}><Sessions account={account} onChanged={accounts.refresh} /></Drawer>}
  </>;
}
/** What administrators changed, newest first, with names instead of IDs where they are known. */
export function AuditLog() {
  const [action, setAction] = useState(''), [applied, setApplied] = useState('');
  const actions = useResource<Row[]>('/admin/action-log?limit=50&action=' + encodeURIComponent(applied));
  const accounts = useResource<Row[]>('/admin/accounts?search='), members = useResource<Row[]>('/admin/members'), profiles = useResource<Row[]>('/admin/api/profiles');
  const names = new Map([...(accounts.data ?? []).map(row => [row.id, row.display_name] as const), ...[...(members.data ?? []), ...(profiles.data ?? [])].map(row => [row.id, row.name] as const)]);
  const who = (id: unknown) => names.has(id) ? <span title={text(id)}>{text(names.get(id))}</span> : <code>{text(id)}</code>;
  const filter = (value: string) => { setAction(value); setApplied(value); };
  function details(raw: unknown): [string, string][] {
    try { const value = typeof raw === 'string' ? JSON.parse(raw) : raw; return Object.entries(value ?? {}).map(([key, item]) => [key, typeof item === 'object' ? JSON.stringify(item) : String(item)]); } catch { return [['details', text(raw)]]; }
  }
  return <><Heading title="Audit log" subtitle="What administrators changed. Select an action to see only that kind."><button onClick={actions.refresh} disabled={actions.loading}>Refresh</button></Heading><Notice error>{actions.error}</Notice>
    <form className="cu-toolbar" onSubmit={event => { event.preventDefault(); setApplied(action.trim()); }}><label className="cu-search-field">Exact action<input type="search" maxLength={100} value={action} onChange={event => setAction(event.target.value)} placeholder="e.g. member.limits.update" /></label><button>Filter actions</button>{applied && <button type="button" onClick={() => filter('')}>Show all actions</button>}</form>
    {actions.loading ? <Loading /> : actions.data?.length ? <ol className="cu-timeline">{actions.data.map(row => <li key={text(row.id)}><Avatar name={text(names.get(row.actor_id) ?? row.actor_id)} /><div><p>{who(row.actor_id)} <button className="cu-badge" onClick={() => filter(text(row.action))}>{text(row.action)}</button> {row.target_id != null && who(row.target_id)}</p>
      {details(row.details_json).length > 0 && <dl>{details(row.details_json).map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{value}</dd></div>)}</dl>}</div><time dateTime={text(row.occurred_at)} title={date(row.occurred_at)}>{span(text(row.occurred_at))} ago</time></li>)}</ol> : <p className="cu-empty" role="status">No matching actions.</p>}
    <p className="cu-muted">Latest 50. This covers recorded management changes, not every page view.</p></>;
}
function Sessions({ account, onChanged }: { account: Row; onChanged: () => void }) {
  const path = '/admin/accounts/' + encodeURIComponent(text(account.id)) + '/sessions';
  const resource = useResource<Row[]>(path), mutation = useMutation(), login = useMutation();
  const [target, setTarget] = useState<string | null>(null), [changing, setChanging] = useState(false), disabled = Boolean(account.disabled_at);
  return <><Notice error>{resource.error || mutation.error || login.error}</Notice>
    <h3>Sessions</h3>{resource.loading ? <Loading /> : resource.data?.length ? resource.data.map(row => <article className="cu-key-card cu-split" key={text(row.sessionRef)}><div><StatusLabel status={row.active ? 'good' : 'warn'}>{row.active ? 'Active' : 'Expired or idle'}</StatusLabel><p className="cu-muted">Seen {date(row.lastSeenAt)} · {row.expiresAt === null ? 'lasts until signed out' : 'expires ' + date(row.expiresAt)}</p></div><button className="sm" disabled={mutation.busy} onClick={() => setTarget(text(row.sessionRef))}>Sign out session</button></article>) : <p className="cu-empty">No sessions.</p>}
    <div className="cu-bar"><button disabled={!resource.data?.length || resource.loading || mutation.busy} onClick={() => setTarget('')}>Sign out all sessions</button><button onClick={resource.refresh}>Refresh sessions</button></div>
    <p className="cu-muted">Signing out ends current sessions. The person can sign in again, and gateway keys keep working. Signing out your own session returns you to the portal.</p>
    {account.role !== 'admin' && <><h3>Login</h3><p className="cu-muted">{disabled ? 'This person cannot sign in.' : 'Disabling login ends every session. Gateway keys keep working.'}</p><button disabled={login.busy} onClick={() => setChanging(true)}>{disabled ? 'Enable login' : 'Disable login'}</button></>}
    {changing && <Confirm title={(disabled ? 'Enable' : 'Disable') + ' login for @' + text(account.username) + '?'} description={disabled ? 'The member can sign in again with their password.' : 'All portal sessions for this account will expire immediately. Its gateway keys will keep working.'}
      busy={login.busy} onClose={() => setChanging(false)} onConfirm={async () => { try { await login.run('/admin/api/portal-accounts/' + encodeURIComponent(text(account.id)) + (disabled ? '/enable' : '/disable'), 'POST'); resource.refresh(); onChanged(); } catch { /* shown above */ } setChanging(false); }} />}
    {target !== null && <Confirm title={target ? 'Sign out this session?' : 'Sign out all sessions for this account?'} description="The user can sign in again. Gateway keys remain active." busy={mutation.busy} onClose={() => setTarget(null)} onConfirm={async () => { try { await mutation.run(path + (target ? '/' + encodeURIComponent(target) : ''), 'DELETE'); setTarget(null); resource.refresh(); onChanged(); } catch { setTarget(null); } }} />}
  </>;
}
