import { inputInstant, localDateInput } from '../shared/format';
import { StatusLabel } from '../shared/design';
import {PotBar} from '../shared/charts'
import { useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { Drawer, Meter, Strip, usageTone } from './parts';
import './investigation.css';
import { ApiError } from '../shared/api';
import { Confirm, figure, exact, date, Loading, money, MultiSelect, Notice, Panel, Select, Table, text, useMutation, useResource } from './ui';

interface BrokerKey { profileManaged: boolean; id: string; name: string; purpose: string; memberId: string | null; prefix: string; active: boolean; viewable: boolean; weeklyBudgetUsd: number | null; rpm: number | null; allowedModels: string[]; maxOutputTokens: number; expiresAt: string | null; createdAt: string; createdBy: string; spentUsd: number; callsThisWeek: number }
export interface Price { model: string; inputUsdPerMTok: number; cachedInputUsdPerMTok: number; outputUsdPerMTok: number; longContextTokens: number | null; longInputUsdPerMTok: number | null; longOutputUsdPerMTok: number | null; updatedBy: string }
interface BrokerState { realKeyConfigured: boolean; upstreamHost: string; weeklyCapUsd: number; weekStart: string; spentUsd: number; remainingUsd: number; settings: { updatedAt: string; updatedBy: string }; keys: BrokerKey[]; prices: Price[] }
interface Call { id: string; createdAt: string; keyName: string | null; purpose: string | null; model: string | null; streaming: boolean; state: string; statusCode: number | null; reservedUsd: number; costUsd: number | null; inputTokens: number | null; outputTokens: number | null; durationMs: number | null; errorType: string | null }
interface Member { id: string; name: string; active: boolean }

const purposes = [{ value: 'session_summary', label: 'Session summaries' }, { value: 'member_fallback', label: 'Member fallback' }, { value: 'other', label: 'Other' }];
const purposeLabel = (value: string | null) => purposes.find(item => item.value === value)?.label ?? text(value);
const optionalNumber = (value: string) => value.trim() === '' ? null : Number(value);
export const modelOptions = (prices: Price[]) => prices.map(price => ({ value: price.model, label: price.model, note: '$' + price.inputUsdPerMTok + ' in / $' + price.outputUsdPerMTok + ' out per 1M' }));

export default function Broker({view}:{view:'budget'|'prices'|'keys'}) {
  const state = useResource<BrokerState>('/admin/broker/state'), members = useResource<Member[]>(view==='keys'?'/admin/members':null);
  const [callKey, setCallKey] = useState(''), calls = useResource<Call[]>(view!=='budget'?null:'/admin/broker/calls?limit=100' + (callKey ? '&keyId=' + callKey : ''));
  const [creating, setCreating] = useState(false), [editing, setEditing] = useState<BrokerKey | null>(null), [revoking, setRevoking] = useState<BrokerKey | null>(null);
  const [issued, setIssued] = useState(''), [message, setMessage] = useState(''), [shown, setShown] = useState<{ name: string; key: string } | null>(null);
  async function showKey(key: BrokerKey) {
    setMessage(''); setShown(null);
    try { const result = await mutation.run<{ key: string }>('/admin/broker/keys/' + key.id + '/secret', 'GET'); if (result) setShown({ name: key.name, key: result.key }); }
    catch (failure) { mutation.clearError(); setMessage(failure instanceof ApiError && failure.status === 409 ? key.name + ' cannot be shown again (the broker admin token changed since it was created). Create a replacement key.' : 'Could not load the key. Try again.'); }
  }
  const secret = (note: string, key: string, hide: () => void) => <div className="cu-secret"><p>{note}</p><code>{key}</code><div className="cu-bar"><button type="button" onClick={async () => { try { await navigator.clipboard.writeText(key); setMessage('Key copied.'); } catch { setMessage('Clipboard unavailable. Select and copy the key directly.'); } }}>Copy key</button><button type="button" onClick={hide}>Hide key</button></div></div>;
  const [cap, setCap] = useState<string | null>(null), [priceForm, setPriceForm] = useState<Record<string, string> | null>(null);
  const mutation = useMutation();
  const data = state.data;
  const memberName = (id: string | null) => id ? members.data?.find(member => member.id === id)?.name ?? id : '—';
  const refresh = () => { state.refresh(); calls.refresh(); };
  async function act(work: () => Promise<unknown>, done: string) { setMessage(''); try { await work(); setMessage(done); refresh(); return true; } catch { return false; /* error shown above */ } }
  if (state.error) return <Panel title="Key broker"><Notice error>{state.error}</Notice><p className="cu-muted">The broker is a separate service that holds the real OpenAI key. Deploy it with <code>scripts/deploy_broker.py</code>; until then this section is unavailable.</p><button onClick={state.refresh}>Retry</button></Panel>;
  if (!data) return <Loading />;
  const elapsed = (Date.now()-Date.parse(data.weekStart))/(7*86400000);
  return <>
    {view==='keys'?<button onClick={refresh} disabled={state.loading}>Refresh broker keys</button>:<div className="cu-heading"><h1>{{budget:'Budget & spend',prices:'Model prices'}[view]}</h1><button onClick={refresh} disabled={state.loading}>Refresh</button></div>}
    <Notice error>{members.error||mutation.error}</Notice><Notice>{message}</Notice>
    {!data.realKeyConfigured && <Notice>The broker has no OpenAI key. Write it to the server’s <code>secrets/openai-api-key</code> file; only the broker container can read it.</Notice>}
    {view==='budget'&&<><section className="cu-panel"><Strip items={[['Spent this week', money(data.spentUsd), 'All keys · resets Monday 5:30 AM IST'], ['Weekly cap', money(data.weeklyCapUsd), 'Changed by ' + data.settings.updatedBy + ' · ' + date(data.settings.updatedAt)], ['Remaining', money(data.remainingUsd)],
      ['Real OpenAI key', data.realKeyConfigured ? 'Configured' : 'Missing', 'Held only by the broker, never shown · ' + data.upstreamHost]]} /></section>
    <Panel title="Weekly cap">
      <PotBar title="Weekly API spend" spent={Number(data.spentUsd)} cap={Number(data.weeklyCapUsd)} elapsed={elapsed}/>
      <p className="cu-muted">Projection assumes the average spending rate so far continues until Monday 5:30 AM IST.</p><form className="cu-bar" onSubmit={event => { event.preventDefault(); void act(() => mutation.run('/admin/broker/settings', 'PUT', { weeklyCapUsd: Number(cap) }), 'Weekly cap saved. It applies immediately.').then(ok => { if (ok) setCap(null); }); }}>
      <label>Weekly cap for all OpenAI spending (USD)<input required type="number" min="0" max="10000" step="0.01" value={cap ?? String(data.weeklyCapUsd)} onChange={event => setCap(event.target.value)} /></label>
      <button className="cu-primary" disabled={mutation.busy || cap === null}>Save cap</button></form>
      <p className="cu-muted">Every call reserves its worst-case cost first, so total spending cannot pass this cap. Also set a budget limit on the key in OpenAI’s dashboard as a second safeguard.</p>
      <p>Review <a href="#/settings/session-summaries">Session summaries</a> for automated usage or manage per-key limits in <a href="#/settings/virtual-keys">Virtual keys</a>.</p></Panel>

    </>}
    {view==='keys'&&<Panel title="Virtual keys"><div className="cu-bar"><p className="cu-muted" style={{ margin: 0 }}>Callers use these instead of the real key. Each can have its own weekly budget, rate limit and allowed models.</p><button className="cu-primary" aria-expanded={creating} onClick={() => { setCreating(true); setEditing(null); setIssued(''); }}>Create virtual key</button></div>
      {creating && <KeyForm title="New virtual key" onCancel={() => { setCreating(false); setIssued(''); }} issued={issued ? secret('Copy this key now; you can view it again later with Show key. For session summaries, write it to the server’s secrets/openai-virtual-key file.', issued, () => setIssued('')) : null} prices={data.prices} members={members.data ?? []} busy={mutation.busy} onSubmit={async body => { try { const result = await mutation.run<{ key: string }>('/admin/broker/keys', 'POST', body); if (result) { setIssued(result.key); refresh(); } } catch { /* shown above */ } }} />}
      {shown && secret(shown.name + '. This view was recorded in the admin logs.', shown.key, () => setShown(null))}
      {editing && <KeyForm key={editing.id} title={'Edit ' + editing.name} existing={editing} prices={data.prices} members={members.data ?? []} busy={mutation.busy} onCancel={() => setEditing(null)} onSubmit={body => act(() => mutation.run('/admin/broker/keys/' + editing.id, 'PATCH', { ...body, active: true }), 'Key updated.').then(ok => { if (ok) setEditing(null); })} />}
      <div className="cu-cards">{data.keys.map(key => <article className={'cu-item' + (key.active ? '' : ' off')} key={key.id} aria-label={key.name}>
        <div className="cu-split"><strong>{key.name}</strong><StatusLabel status={key.active?'good':'crit'}>{key.active?'Active':'Revoked'}</StatusLabel></div>
        <p className="cu-muted">{purposeLabel(key.purpose)}{key.memberId && ' · ' + memberName(key.memberId)} · <code>{key.prefix}…</code></p>
        <div className="pa-window"><span>This week</span><strong>{money(key.spentUsd)}</strong>{!key.profileManaged && Boolean(key.weeklyBudgetUsd) && <Meter percent={100 * key.spentUsd / key.weeklyBudgetUsd!} tone={usageTone(100 * key.spentUsd / key.weeklyBudgetUsd!)} />}
          <small className="cu-muted">{figure(key.callsThisWeek)} calls · {key.profileManaged ? 'budget and limits set by profiles' : key.weeklyBudgetUsd == null ? 'global cap only' : 'of ' + money(key.weeklyBudgetUsd) + ' a week'}</small></div>
        <p className="cu-muted">{!key.profileManaged && (key.rpm == null ? 'No RPM limit · ' : key.rpm + ' requests a minute · ')}{key.allowedModels.length ? key.allowedModels.join(', ') : 'any priced model'} · up to {exact(key.maxOutputTokens)} output tokens{key.expiresAt ? ' · expires ' + date(key.expiresAt) : ''}</p>
        <p className="cu-muted">Created {date(key.createdAt)} by {key.createdBy}</p>
        {key.active && <div className="cu-bar">{key.viewable && <button className="sm" disabled={mutation.busy} onClick={() => void showKey(key)}>Show key</button>}<button className="sm" onClick={() => { setEditing(key); setCreating(false); }}>Edit</button><button className="sm" onClick={() => setRevoking(key)}>Revoke</button></div>}</article>)}</div>{!data.keys.length && <p className="cu-empty">No virtual keys yet.</p>}</Panel>

    }
    {view==='prices'&&<Panel title="Model prices"><p className="cu-muted">Only priced models can be called, because the cap is enforced with these rates. Keep them in line with OpenAI’s published prices (USD per 1M tokens).</p>
      <Table headings={['Model', 'Input', 'Cached input', 'Output', 'Long context (above tokens: in / out)', '']} empty={!data.prices.length}>{data.prices.map(price => <tr key={price.model}><td className="cu-mono">{price.model}</td><td>{price.inputUsdPerMTok}</td><td>{price.cachedInputUsdPerMTok}</td><td>{price.outputUsdPerMTok}</td><td>{price.longContextTokens ? exact(price.longContextTokens) + ': ' + text(price.longInputUsdPerMTok) + ' / ' + text(price.longOutputUsdPerMTok) : '—'}</td>
        <td><div className="cu-bar"><button className="cu-link" onClick={() => setPriceForm({ model: price.model, inputUsdPerMTok: String(price.inputUsdPerMTok), cachedInputUsdPerMTok: String(price.cachedInputUsdPerMTok), outputUsdPerMTok: String(price.outputUsdPerMTok) })}>Edit</button><button className="cu-link" onClick={() => void act(() => mutation.run('/admin/broker/prices/' + encodeURIComponent(price.model), 'DELETE'), 'Price removed; that model can no longer be called.')}>Remove</button></div></td></tr>)}</Table>
      <button onClick={() => setPriceForm({ model: '', inputUsdPerMTok: '', cachedInputUsdPerMTok: '', outputUsdPerMTok: '' })}>Add model price</button>
      {priceForm && <Drawer label="Model price" title={priceForm.model && data.prices.some(price => price.model === priceForm.model) ? 'Edit ' + priceForm.model : 'Add model price'} onClose={() => setPriceForm(null)}><Notice error>{mutation.error}</Notice><form className="cu-filter-grid" onSubmit={event => { event.preventDefault(); void act(() => mutation.run('/admin/broker/prices', 'PUT', { model: priceForm.model.trim(), inputUsdPerMTok: Number(priceForm.inputUsdPerMTok), cachedInputUsdPerMTok: Number(priceForm.cachedInputUsdPerMTok), outputUsdPerMTok: Number(priceForm.outputUsdPerMTok) }), 'Price saved.').then(ok => { if (ok) setPriceForm(null); }); }}>
        {(['model', 'inputUsdPerMTok', 'cachedInputUsdPerMTok', 'outputUsdPerMTok'] as const).map(field => <label key={field}>{{ model: 'Model', inputUsdPerMTok: 'Input $ / 1M', cachedInputUsdPerMTok: 'Cached input $ / 1M', outputUsdPerMTok: 'Output $ / 1M' }[field]}<input required {...(field === 'model' ? { maxLength: 100, pattern: '[A-Za-z0-9._:\\-]+' } : { type: 'number', min: '0', max: '1000', step: '0.000001' })} value={priceForm[field] ?? ''} onChange={event => setPriceForm({ ...priceForm, [field]: event.target.value })} /></label>)}
        <div className="cu-bar"><button className="cu-primary" disabled={mutation.busy}>Save price</button><button type="button" onClick={() => setPriceForm(null)}>Cancel</button></div></form></Drawer>}
    </Panel>

    }
    {view==='budget'&&<Panel title="Recent calls"><div className="cu-toolbar"><Select label="Key" value={callKey} onChange={setCallKey} items={[{ value: '', label: 'All keys' }, ...data.keys.map(key => ({ value: key.id, label: key.name + ' (' + key.prefix + ')' }))]} /><button onClick={calls.refresh} disabled={calls.loading}>Refresh calls</button></div>
      <Notice error>{calls.error}</Notice>
      {calls.loading && !calls.data ? <Loading /> : <Table headings={['Time', 'Key', 'Model', 'Result', 'Tokens in / out', 'Cost', 'Duration']} empty={!calls.data?.length}>{calls.data?.map(call => <tr key={call.id}>
        <td>{date(call.createdAt)}</td><td>{text(call.keyName)}<br /><span className="cu-muted">{purposeLabel(call.purpose)}</span></td>
        <td>{text(call.model)}{call.streaming && <span className="cu-muted"> · stream</span>}</td>
        <td>{call.state}{call.statusCode != null && <span className="cu-muted"> · HTTP {call.statusCode}</span>}{call.errorType && <><br /><span className="cu-muted">{call.errorType.replaceAll('_', ' ')}</span></>}</td>
        <td>{figure(call.inputTokens)} / {figure(call.outputTokens)}</td>
        <td>{call.state === 'settled' ? money(call.costUsd) : call.state === 'reserved' || call.state === 'unknown' ? <>{money(call.reservedUsd)} <span className="cu-muted">(reserved)</span></> : money(0)}</td>
        <td>{call.durationMs == null ? '—' : (call.durationMs / 1000).toFixed(1) + ' s'}</td></tr>)}</Table>}
    </Panel>
    }
    {revoking && <Confirm title={'Revoke ' + revoking.name + '?'} description="Calls with this virtual key are refused immediately. The real OpenAI key is unaffected." busy={mutation.busy} onClose={() => setRevoking(null)} onConfirm={() => void act(() => mutation.run('/admin/broker/keys/' + revoking.id, 'PATCH', { name: revoking.name, weeklyBudgetUsd: revoking.weeklyBudgetUsd, rpm: revoking.rpm, allowedModels: revoking.allowedModels, maxOutputTokens: revoking.maxOutputTokens, expiresAt: revoking.expiresAt, active: false }), 'Key revoked.').then(ok => { if (ok) setRevoking(null); })} />}
  </>;
}

function KeyForm({ title, issued, existing, prices, members, busy, onSubmit, onCancel }: { title: string; issued?: ReactNode; existing?: BrokerKey; prices: Price[]; members: Member[]; busy: boolean; onSubmit: (body: Record<string, unknown>) => void | Promise<void>; onCancel: () => void }) {
  const [name, setName] = useState(existing?.name ?? ''), [purpose, setPurpose] = useState(existing?.purpose ?? 'session_summary'), [member, setMember] = useState(existing?.memberId ?? '');
  const [budget, setBudget] = useState(existing?.weeklyBudgetUsd == null ? '' : String(existing.weeklyBudgetUsd)), [rpm, setRpm] = useState(existing?.rpm == null ? '' : String(existing.rpm));
  const expiryDate = localDateInput(existing?.expiresAt ?? '').slice(0, 10);
  const [models, setModels] = useState<string[]>(existing?.allowedModels ?? []), [maxOutput, setMaxOutput] = useState(String(existing?.maxOutputTokens ?? 16384)), [expires, setExpires] = useState(expiryDate);
  function submit(event: FormEvent) {
    event.preventDefault();
    void onSubmit({ name: name.trim(), ...(existing ? {} : { purpose, memberId: member || null }), weeklyBudgetUsd: optionalNumber(budget), rpm: optionalNumber(rpm), allowedModels: models, maxOutputTokens: Number(maxOutput), expiresAt: expires === expiryDate ? existing?.expiresAt ?? null : expires ? inputInstant(expires + 'T23:59:59') : null });
  }
  return <Drawer label={title} title={title} onClose={onCancel}>{issued}<form className="cu-filter-grid" onSubmit={submit}>
    <label>Name<input autoFocus required maxLength={100} value={name} onChange={event => setName(event.target.value)} placeholder="Session summaries" /></label>
    {!existing && <Select label="Purpose" value={purpose} onChange={setPurpose} items={purposes} />}
    {!existing && <Select label="Member (optional)" value={member} onChange={setMember} items={[{ value: '', label: 'Not tied to a member' }, ...members.filter(item => item.active).map(item => ({ value: item.id, label: item.name }))]} />}
    {existing?.profileManaged ? <p>Weekly budget and request limits are managed by profiles.</p> : <>
    <label>Weekly budget (USD, empty = cap only)<input type="number" min="0" max="10000" step="0.01" value={budget} onChange={event => setBudget(event.target.value)} /></label>
    <label>Requests / minute (empty = none)<input type="number" min="1" max="10000" value={rpm} onChange={event => setRpm(event.target.value)} /></label></>}
    <MultiSelect label="Allowed models" values={models} onChange={setModels} items={modelOptions(prices)} emptyLabel="Any priced model" />
    <label>Max output tokens per call<input required type="number" min="1" max="128000" value={maxOutput} onChange={event => setMaxOutput(event.target.value)} /></label>
    <label>Expires (IST, optional)<input type="date" value={expires} onChange={event => setExpires(event.target.value)} /></label>
    <div className="cu-bar"><button className="cu-primary" disabled={busy}>{existing ? 'Save key' : 'Create key'}</button><button type="button" onClick={onCancel}>{issued ? 'Done' : 'Cancel'}</button></div>
  </form></Drawer>;
}
