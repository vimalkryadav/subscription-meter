import {StatusLabel} from '../shared/design';
import { limits, useAssignments, type ProfileKey } from './Profiles';
import { ago, Avatar, Drawer, Meter, Strip } from './parts';
import { Figure } from '../shared/Figure';
import './investigation.css';
import { useEffect, useRef, useState } from 'react';
import { ApiError } from '../shared/api';
import type { FormEvent } from 'react';
import { Confirm, count, date, Heading, Loading, Notice, Panel, Segments, Select, Table, text, useMutation, useResource } from './ui';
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
      <section className="cu-panel"><Strip items={[['Members', count(people.length)], ['Used it this week', count(people.filter(person => person.requests).length)], ['Active keys', count(people.reduce((sum, person) => sum + person.active.length, 0))],
        ['Requests (7d)', <Figure value={people.reduce((sum, person) => sum + person.requests, 0)} />], ['Tokens (7d)', <Figure value={people.reduce((sum, person) => sum + person.tokens, 0)} />]]} /></section>
      <div className="cu-toolbar"><Segments label="Access" value={state} onChange={setState} values={[{ value: 'active', label: 'Active' }, { value: 'revoked', label: 'Revoked' }, { value: 'all', label: 'All' }]} />
        <label className="cu-search-field">Search members<input type="search" value={search} onChange={event => setSearch(event.target.value)} placeholder="Name, key or profile" /></label>
        <Select label="Sort by" value={order} onChange={setOrder} items={[{ value: 'requests', label: 'Most requests' }, { value: 'recent', label: 'Last active' }, { value: 'name', label: 'Name' }]} /></div>
      <div className="rq-list"><Table label="Members" headings={['Member', 'Keys', 'Profile', 'Requests (7d)', 'Last active']} empty={!people.length}>{people.map(({ member, active, requests, last }) => <tr key={member.id} className={member.id === open ? 'rq-open' : undefined} onClick={event => { if (!(event.target as HTMLElement).closest('a, button')) setOpen(member.id); }}>
        <td><div className="cu-person"><Avatar name={member.name} /><div><button className="cu-link rq-name" onClick={() => setOpen(member.id)} aria-label={'Open ' + member.name}>{member.name}</button>{!member.active ? <StatusLabel status="crit">Revoked</StatusLabel> : member.managed && <span className="cu-muted">Managed by Admin</span>}{member.loginDisabled && <span className="cu-muted">Login disabled</span>}</div></div></td>
        <td>{active.length ? count(active.length) + ' active' : <span className="cu-muted">None</span>}</td>
        <td>{[...new Map(active.map(key => [key.profileId, key.profileName]))].map(([id, name]) => <a className="cu-badge" key={id} href={link('keys', id)}>{name}</a>)}</td>
        <td><span className="cu-share"><Meter percent={100 * requests / most} />{count(requests)}</span></td><td>{ago(last)}</td></tr>)}</Table></div></>}
    {chosen && <Drawer key={open} label={'Member ' + chosen.member.name} title={chosen.member.name} onClose={() => setOpen('')} header={<div className="cu-bar"><MemberStatus member={chosen.member} /></div>}>
      <Strip items={[['Requests (7d)', count(chosen.requests)], ['Tokens (7d)', <Figure value={chosen.tokens} />], ['Last active', ago(chosen.last)]]} />
      <div className="cu-bar"><button className="cu-primary" onClick={() => lastWeek(open)}>View requests</button><a className="cu-button" href={link('settings/members', open)}>Configure</a></div>
      <h3>Keys</h3>{chosen.keys.map(key => <article className="cu-key-card" key={key.id}><div className="cu-bar"><strong>{key.label}</strong><code>{key.keyPrefix}</code>{!key.active && <StatusLabel status="crit">Revoked</StatusLabel>}</div>
        <p>Profile <a href={link('keys', key.profileId)}>{key.profileName}</a> <span className="cu-muted">· {limits(key)}</span></p>
        <p className="cu-muted">{count(key.requests)} requests in 7 days{key.lastUsedAt && ' · last used ' + ago(key.lastUsedAt).toLowerCase()}</p></article>)}</Drawer>}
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
  const assignments = useAssignments(members.refresh);
  const [showCreate, setShowCreate] = useState(false), [search, setSearch] = useState(''), [state, setState] = useState('active');
  const visibleMembers = item ? members.data?.filter(member => member.id === item) : filterMembers(members.data, search, state);
  const [issued, setIssued] = useState(''), [copyMessage, setCopyMessage] = useState('');
  const [revoking, setRevoking] = useState<Member | null>(null);
  const manage = useMutation(), [claim, setClaim] = useState<Member | null>(null), [disableLogin, setDisableLogin] = useState(true);
  async function changeOwner(member: Member) {
    try {
      await manage.run('/admin/api/managed-members/' + encodeURIComponent(member.id), member.managedByMe ? 'DELETE' : 'POST',
        member.managedByMe ? undefined : { disableLogin });
      setClaim(null); members.refresh();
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
    try { const result = await create.run<{ key: string }>('/admin/members', 'POST', { name: name.trim(), ...defaults.values }); if (result) { setIssued(result.key); setName(''); members.refresh(); } } catch { /* hook renders error */ }
  }
  return <><Heading title="Members & keys" subtitle="Create keys, assign profiles, and revoke member access."><div className="cu-heading-actions"><button onClick={members.refresh} disabled={members.loading}>Refresh</button><button className="cu-primary" aria-expanded={showCreate} aria-controls="create-member" onClick={() => setShowCreate(!showCreate)}>{showCreate ? 'Close creation' : 'Create member key'}</button></div></Heading>
    <Notice error>{members.error || revoke.error || manage.error}</Notice><Notice>{revealNote}</Notice>
    {shown && <div className="cu-secret"><p>{shown.name}’s current key. This view was recorded in the admin action log.</p><code>{shown.key}</code><div className="cu-bar"><button onClick={async () => { try { await navigator.clipboard.writeText(shown.key); setRevealNote('Key copied.'); } catch { setRevealNote('Clipboard unavailable. Select and copy the key directly.'); } }}>Copy key</button><button onClick={() => setShown(null)}>Hide key</button></div></div>}
    {showCreate && <section id="create-member"><Panel title="Create a member key"><form onSubmit={submit} className="cu-bar"><label>Name<input autoFocus required maxLength={100} value={name} onChange={event => setName(event.target.value)} /></label><span>New keys start on Default.</span>{defaults.fields}<button className="cu-primary" disabled={create.busy||!defaults.valid}>Create member key</button></form><Notice error>{create.error}</Notice><p className="cu-muted">The new key is displayed once. Members can also request their own key through the member portal.</p>
      {issued && <div className="cu-secret"><p>Copy this key for the member. You can view it again later with Show key.</p><code>{issued}</code><div className="cu-bar"><button onClick={async () => { try { await navigator.clipboard.writeText(issued); setCopyMessage('Key copied.'); } catch { setCopyMessage('Clipboard unavailable. Select and copy the key directly.'); } }}>Copy key</button><button onClick={() => { setIssued(''); setCopyMessage('Key hidden.'); }}>Hide key</button><span role="status">{copyMessage}</span></div></div>}
    </Panel></section>}
    {claim && <Panel title={'Manage ' + claim.name + ' under Admin'}><form className="cu-bar" onSubmit={event => { event.preventDefault(); void changeOwner(claim); }}>
      <label><input autoFocus type="checkbox" checked={disableLogin} onChange={event => setDisableLogin(event.target.checked)} />Disable this member’s portal login</label>
      <button className="cu-primary" disabled={manage.busy}>Manage under Admin</button><button type="button" disabled={manage.busy} onClick={() => setClaim(null)}>Cancel</button>
    </form></Panel>}
    <Panel title="Members">{item ? <div className="cu-bar cu-account-focus"><span>Showing <strong>{visibleMembers?.[0]?.name ?? 'one member'}</strong> only</span><a className="cu-button" href={link('settings/members')}>Show all members</a></div> : <MemberFilters {...{ search, setSearch, state, setState }} />}{assignments.toolbar}{members.loading ? <Loading /> : <Table headings={['Name', 'Gateway keys & limits', 'Status', '']} empty={!visibleMembers?.length}>{visibleMembers?.map(member => <tr key={member.id}><td>{member.name}</td><td><MemberKeys member={member} control={assignments.control} /></td><td><MemberStatus member={member} /></td><td><div className="cu-bar"><button disabled={!member.active || reveal.busy} onClick={() => void showKey(member)}>Show key</button>{member.managedByMe && <a className="cu-button" href={link('settings/managed-keys', member.id)}>Manage keys</a>}{member.managedByMe ? <button disabled={manage.busy} onClick={() => void changeOwner(member)}>Stop managing</button> :
      !member.managed && <button disabled={manage.busy} onClick={() => { setClaim(member); setDisableLogin(true); }}>Manage under Admin</button>}<button disabled={!member.active} onClick={() => setRevoking(member)}>Revoke</button></div></td></tr>)}</Table>}</Panel>
    {revoking && <Confirm title={'Revoke access for ' + revoking.name + '?'} description="New gateway requests will be blocked. In-flight requests may finish." busy={revoke.busy} onClose={() => setRevoking(null)} onConfirm={async () => { try { await revoke.run('/admin/members/' + encodeURIComponent(revoking.id), 'DELETE'); setRevoking(null); members.refresh(); } catch { setRevoking(null); } }} />}
  </>;
}
interface GatewayKey extends ProfileKey { keyPrefix: string; active: boolean }
function MemberKeys({ member, control }: { member: Member; control: ReturnType<typeof useAssignments>['control'] }) {
  const keys = useResource<GatewayKey[]>('/admin/api/members/' + encodeURIComponent(member.id) + '/keys');
  return <><Notice error>{keys.error}</Notice>{keys.loading && !keys.data ? <Loading /> : keys.data?.map(key =>
    <div key={key.id}><strong>{key.label}</strong> · <code>{key.keyPrefix}</code>{!key.active && ' · Revoked'}
      {control(member.id, key)}
    </div>)}</>;
}

interface Approval { state: string; request: { id: string; displayName: string; username: string; reason: string; requestedAt: string; rpm: number; concurrency: number } }
export function Approvals() {
  const resource = useResource<Approval[]>('/admin/key-requests');
  const [filter, setFilter] = useState('pending'), [search, setSearch] = useState('');
  const items = resource.data?.filter(item => (filter === 'all' || (filter === 'pending' ? item.state === 'pending' : item.state !== 'pending')) && (item.request.displayName + ' ' + item.request.username + ' ' + item.request.reason).toLowerCase().includes(search.toLowerCase()));
  return <><Heading title="Access requests" subtitle="Approve requests so members can retrieve their own platform token."><button onClick={resource.refresh} disabled={resource.loading}>Refresh requests</button></Heading><Notice error>{resource.error}</Notice><Panel title="Requests"><div className="cu-toolbar"><label className="cu-search-field">Search requests<input type="search" value={search} onChange={event => setSearch(event.target.value)} placeholder="Name, username or reason" /></label><Select label="Status" value={filter} onChange={setFilter} items={[{ value: 'pending', label: 'Pending approval' }, { value: 'reviewed', label: 'Reviewed' }, { value: 'all', label: 'All requests' }]} /></div><p className="cu-muted">New keys start on Default. Change profiles in Members & keys.</p>{resource.loading ? <Loading /> : <Table headings={['User', 'Request / date', 'Status', 'Member defaults', 'Actions']} empty={!items?.length}>{items?.map(item => <ApprovalRow key={item.request.id + ':' + item.state} item={item} refresh={resource.refresh} />)}</Table>}</Panel></>;
}
function ApprovalRow({ item, refresh }: { item: Approval; refresh: () => void }) {
  const request = item.request, mutation = useMutation();
  const defaults=useMemberDefaults(request.rpm||120, request.concurrency||10);
  const [confirm, setConfirm] = useState(false);
  async function decide(approve: boolean) { try { await mutation.run('/admin/key-requests/' + encodeURIComponent(request.id) + '/decision', 'POST', approve?{approve,...defaults.values}:{approve}); refresh(); } catch { /* per-row error */ } }
  return <tr><td>{request.displayName}<br /><span className="cu-muted">@{request.username}</span></td><td>{request.reason}<br />{date(request.requestedAt)}</td><td>{item.state}</td><td>{item.state==='pending'?defaults.fields:request.rpm==null?'—':request.rpm+' RPM · '+request.concurrency+' concurrent'}</td><td>
    {item.state === 'pending' && <div className="cu-bar"><button disabled={mutation.busy||!defaults.valid} onClick={() => void decide(true)}>Approve</button><button disabled={mutation.busy} onClick={() => void decide(false)}>Reject</button></div>}
    {['active', 'approved'].includes(item.state) && <button disabled={mutation.busy} onClick={() => setConfirm(true)}>Revoke</button>}<Notice error>{mutation.error}</Notice>
    {confirm && <Confirm title={'Revoke access for @' + request.username + '?'} description="New requests using this member key will be blocked. Current requests may finish." busy={mutation.busy} onClose={() => setConfirm(false)} onConfirm={async () => { try { await mutation.run('/admin/key-requests/' + encodeURIComponent(request.id) + '/revoke', 'POST', {}); setConfirm(false); refresh(); } catch { setConfirm(false); } }} />}
  </td></tr>;
}

export function Accounts({view}:{view:'directory'|'actions'}) {
  const [search, setSearch] = useState(''), [appliedSearch, setAppliedSearch] = useState('');
  const [action, setAction] = useState(''), [appliedAction, setAppliedAction] = useState('');
  const [account, setAccount] = useState<Row | null>(null);
  const login = useMutation(), [changeLogin, setChangeLogin] = useState<Row | null>(null);
  const sessionTrigger = useRef<HTMLButtonElement | null>(null);
  const accounts = useResource<Row[]>(view === 'directory' ? '/admin/accounts?search=' + encodeURIComponent(appliedSearch) : null);
  const actions = useResource<Row[]>(view === 'actions' ? '/admin/action-log?limit=50&action=' + encodeURIComponent(appliedAction) : null);
  return <><Heading title={view==='directory'?'Portal accounts & sessions':'Audit log'} subtitle="Review access, sign out sessions, and inspect recorded administrative changes."><button onClick={() => { accounts.refresh(); actions.refresh(); }}>Refresh</button></Heading><Notice error>{accounts.error || actions.error || login.error}</Notice>
    {view === 'directory' && <Panel title="Account directory"><form className="cu-bar" onSubmit={event => { event.preventDefault(); setAppliedSearch(search.trim()); }}><label>Username or display name<input maxLength={100} value={search} onChange={event => setSearch(event.target.value)} placeholder="Search accounts" /></label><button>Search</button></form><p className="cu-muted">Latest 100 matches. Account roles are displayed for reference; the sole administrator remains unchanged.</p>{accounts.loading ? <Loading /> : <Table headings={['Account', 'Role', 'Gateway access', 'Member key', '']} empty={!accounts.loading && !accounts.data?.length}>{accounts.data?.map(row => <tr key={text(row.id)}><td>{text(row.display_name)} (@{text(row.username)})</td><td>{text(row.role)}{Boolean(row.disabled_at) && <StatusLabel status="warn">Login disabled</StatusLabel>}</td><td>{row.member_active === false ? 'Revoked' : row.access_state ? text(row.access_state) : 'No key request'}</td><td>{text(row.key_prefix)}</td><td><button aria-expanded={account?.id === row.id} onClick={event => { sessionTrigger.current = event.currentTarget; setAccount(row); }}>View sessions</button>{row.role !== 'admin' && <button disabled={login.busy} onClick={() => setChangeLogin(row)}>{row.disabled_at ? 'Enable login' : 'Disable login'}</button>}</td></tr>)}</Table>}</Panel>}
    {changeLogin && <Confirm title={(changeLogin.disabled_at ? 'Enable' : 'Disable') + ' login for @' + text(changeLogin.username) + '?'}
      description={changeLogin.disabled_at ? 'The member can sign in again with their password.' : 'All portal sessions for this account will expire immediately. Its gateway keys will keep working.'}
      busy={login.busy} onClose={() => setChangeLogin(null)} onConfirm={async () => {
        try {
          await login.run('/admin/api/portal-accounts/' + encodeURIComponent(text(changeLogin.id)) + (changeLogin.disabled_at ? '/enable' : '/disable'), 'POST');
          setAccount(null); accounts.refresh();
        } catch { /* hook renders error */ }
        setChangeLogin(null);
      }} />}
    {account && <Sessions key={text(account.id)} account={account} onChanged={actions.refresh} onClose={() => { setAccount(null); sessionTrigger.current?.focus(); }} />}
    {view === 'actions' && <Panel title="Administrative actions"><form className="cu-bar" onSubmit={event => { event.preventDefault(); setAppliedAction(action.trim()); }}><label>Exact action<input maxLength={100} value={action} onChange={event => setAction(event.target.value)} placeholder="e.g. member.limits.update" /></label><button>Filter actions</button></form><p className="cu-muted">Latest 50 recorded actions. This covers instrumented management operations, not every dashboard read.</p>{actions.loading ? <Loading /> : <Table headings={['Time', 'Actor', 'Action', 'Target', 'Change']} empty={!actions.loading && !actions.data?.length}>{actions.data?.map(row => <tr key={text(row.id)}><td>{date(row.occurred_at)}</td><td>{text(row.actor_id)}</td><td>{text(row.action)}</td><td>{text(row.target_id)}</td><td><details><summary>View change</summary><pre>{text(row.details_json)}</pre></details></td></tr>)}</Table>}</Panel>}
  </>;
}
function Sessions({ account, onChanged, onClose }: { account: Row; onChanged: () => void; onClose: () => void }) {
  const path = '/admin/accounts/' + encodeURIComponent(text(account.id)) + '/sessions';
  const resource = useResource<Row[]>(path), mutation = useMutation();
  const [target, setTarget] = useState<string | null>(null);
  const region = useRef<HTMLElement>(null);
  useEffect(() => { region.current?.focus(); }, []);
  return <section className="cu-session-detail" ref={region} tabIndex={-1} aria-label={'Sessions for ' + text(account.username)}><Panel title={'Sessions · @' + text(account.username)}><div className="cu-bar"><button disabled={!resource.data?.length || resource.loading || mutation.busy} onClick={() => setTarget('')}>Sign out all sessions</button><button onClick={resource.refresh}>Refresh sessions</button><button onClick={onClose}>Close sessions</button></div><p className="cu-muted">Signing out invalidates current sessions. It does not disable future login or revoke the gateway key. Signing out your current admin session returns you to the portal.</p><Notice error>{resource.error || mutation.error}</Notice>{resource.loading ? <Loading /> : <Table headings={['Last seen', 'Expires', 'State', '']} empty={!resource.loading && !resource.data?.length}>{resource.data?.map(row => <tr key={text(row.sessionRef)}><td>{date(row.lastSeenAt)}</td><td>{row.expiresAt === null ? 'Until signed out' : date(row.expiresAt)}</td><td>{row.active ? 'Active' : 'Expired / idle'}</td><td><button disabled={mutation.busy} onClick={() => setTarget(text(row.sessionRef))}>Sign out session</button></td></tr>)}</Table>}
    {target !== null && <Confirm title={target ? 'Sign out this session?' : 'Sign out all sessions for this account?'} description="The user can sign in again. Gateway keys remain active." busy={mutation.busy} onClose={() => setTarget(null)} onConfirm={async () => { try { await mutation.run(path + (target ? '/' + encodeURIComponent(target) : ''), 'DELETE'); setTarget(null); resource.refresh(); onChanged(); } catch { setTarget(null); } }} />}
  </Panel></section>;
}
