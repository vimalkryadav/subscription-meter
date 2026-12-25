import { reservationFields, supportsReservation } from './reservation';
import { StatusLabel } from '../shared/design';
import { useEffect, useState } from 'react';
import { count, date, Heading, Loading, money, Notice, Panel, Select, Stat, Table, text, useMutation, useResource } from './ui';
import type { Price } from './Broker';

interface DeploymentRow {
  id: string; name: string; kind: 'anthropic' | 'codex' | 'broker'; account: string; priority: number; weight: number; enabled: boolean;
  maxConcurrency: number | null; contextWindowTokens: number | null; credentialFile: string | null; reservedFor: string | null; reservedExclusive: boolean; spareBelowPercent: number; seeded: boolean; connected: boolean;
  usedPercent: number | null; inFlight: number; sessions: number; firstByteMs: number | null; errorRate: number; cooldownUntil: string | null; quotaBlockedUntil: string | null; lastError: string | null;
}
interface RoutingStatus {
  gptModelsEnabled: boolean; fallbackEnabled: boolean; strategy: string; mapOpus: string; mapSonnet: string; mapHaiku: string; memberWeeklyBudgetUsd: number;
  allowedFails: number; cooldownSeconds: number; transientRetries: number; firstByteTimeoutSeconds: number; updatedAt: string; updatedBy: string;
  deployments: DeploymentRow[]; memberKeys: number;
  state: { sessionsOnClaude: number; sessionsOnCodex: number; sessionsOnBroker: number };
  servedLast24h: { provider: string; account: string; requests: number }[];
}
const onOff = [{ value: 'true', label: 'On' }, { value: 'false', label: 'Off' }];
const kinds: Record<string, string> = { anthropic: 'Claude subscription', codex: 'Codex login', broker: 'OpenAI API key' };
const pct = (v: number | null) => v == null ? '—' : Math.round(v) + '%';
function healthLabel(d: DeploymentRow) {
  if (!d.enabled) return 'Disabled';
  if (!d.connected) return 'Not connected';
  if (d.quotaBlockedUntil) return 'Out of quota until ' + date(d.quotaBlockedUntil);
  if (d.cooldownUntil) return 'Cooling down until ' + date(d.cooldownUntil);
  return 'Serving';
}

export default function Routing({view,item=''}:{view:'accounts'|'mapping'|'rules';item?:string}) {
  const status = useResource<RoutingStatus>('/admin/routing'), broker = useResource<{ prices: Price[] }>(view==='accounts'?null:'/admin/broker/state'), save = useMutation();
  const [form, setForm] = useState<Record<string, string> | null>(null), [message, setMessage] = useState('');
  const [editing, setEditing] = useState<DeploymentRow | null>(null), [adding, setAdding] = useState(false);
  const data = status.data;
  const linked = data?.deployments.find(d => d.id === item || d.account === item);
  const [opened, setOpened] = useState(!item);
  useEffect(() => { if (!opened && linked) { setEditing(linked); setOpened(true); } }, [opened, linked]);
  const values = form ?? (data ? {
    updatedAt: data.updatedAt, gptModelsEnabled: String(data.gptModelsEnabled), fallbackEnabled: String(data.fallbackEnabled), strategy: data.strategy,
    mapOpus: data.mapOpus, mapSonnet: data.mapSonnet, mapHaiku: data.mapHaiku, memberWeeklyBudgetUsd: String(data.memberWeeklyBudgetUsd),
    allowedFails: String(data.allowedFails), cooldownSeconds: String(data.cooldownSeconds), transientRetries: String(data.transientRetries), firstByteTimeoutSeconds: String(data.firstByteTimeoutSeconds),
  } : null);
  const change = (name: string, value: string) => { setMessage(''); setForm({ ...values!, [name]: value }); };
  const models = (current: string) => [...(broker.data?.prices.some(p => p.model === current) ? [] : [{ value: current, label: current }]), ...(broker.data?.prices ?? []).map(p => ({ value: p.model, label: p.model + ' · $' + p.inputUsdPerMTok + ' / $' + p.outputUsdPerMTok }))];
  const servedLabel = (row: { provider: string; account: string }) => data?.deployments.find(d => d.account === row.account)?.name ?? row.provider + ' · ' + row.account;

  async function saveDeployment(id: string, body: Record<string, unknown>, creating: boolean) {
    try { await save.run('/admin/routing/deployments/' + encodeURIComponent(id), creating ? 'POST' : 'PUT', body); setEditing(null); setAdding(false); setMessage('Deployment saved. Routing uses it within a few seconds.'); status.refresh(); }
    catch { /* error above */ }
  }

  return <><Heading title={{accounts:'Subscription accounts',rules:'Routing rules',mapping:'Model mapping'}[view]} subtitle="Monitor subscription health and configure deployments. The OpenAI API key is used only when no subscription can serve."><button onClick={() => { status.refresh(); save.clearError(); setMessage(''); }} disabled={status.loading || save.busy}>Refresh</button></Heading>
    <Notice error>{status.error || broker.error || save.error}</Notice><Notice>{message}</Notice>
    {status.loading && !data ? <Loading /> : data && values && <>
      {view==='accounts'?<><div className="cu-grid cu-stats">
        <Stat title="Account selection" value="Profiles" note={'Without a profile: '+(data.fallbackEnabled?data.strategy:'automatic routing off')} />
        <Stat title="Active sessions" value={count(data.state.sessionsOnClaude + data.state.sessionsOnCodex + data.state.sessionsOnBroker)} note={count(data.state.sessionsOnClaude) + ' Claude · ' + count(data.state.sessionsOnCodex) + ' Codex · ' + count(data.state.sessionsOnBroker) + ' API key'} />
        <Stat title="Healthy deployments" value={count(data.deployments.filter(d => healthLabel(d) === 'Serving').length) + ' / ' + count(data.deployments.length)} note="Health is tracked per app instance" />
        <Stat title="Member API keys" value={count(data.memberKeys)} note={money(data.memberWeeklyBudgetUsd)+' / week legacy default · profiles set current budgets'} />
      </div>

      {editing && <DeploymentForm key={editing.id} existing={editing} busy={save.busy} onCancel={() => setEditing(null)} onSave={(id, body) => saveDeployment(id, body, false)} />}
      <Panel title="Deployments"><p className="cu-muted">Managed by profiles. <a href="#/settings/profiles">Choose accounts, ordering and paid fallback</a> for each profile. New accounts start outside all profiles.</p>
        <Table headings={['Deployment', 'Priority / weight', 'Status', 'Quota used', 'Sessions / in flight', 'Response headers', 'Error rate', '']} empty={!data.deployments.length}>{data.deployments.map(d => <tr key={d.id}>
          <td>{d.name}<br /><span className="cu-muted">{kinds[d.kind]} · {d.account}{d.credentialFile ? ' · own credentials' : ''}</span>{supportsReservation(d) && d.reservedFor &&<div className="cu-muted">Legacy reservation · {d.reservedFor} · {d.reservedExclusive?'exclusive':'others below '+d.spareBelowPercent+'%'}</div>}</td>
          <td>{d.priority} / {d.weight}{d.maxConcurrency ? <><br /><span className="cu-muted">cap {d.maxConcurrency}</span></> : null}{d.contextWindowTokens ? <><br /><span className="cu-muted">≤{count(d.contextWindowTokens)} tokens</span></> : null}</td>
          <td><StatusLabel status={healthLabel(d)==='Serving'?'good':'warn'}>{healthLabel(d)}</StatusLabel>{d.lastError && <><br /><span className="cu-muted">last error: {d.lastError}</span></>}</td>
          <td>{d.kind === 'broker' ? 'budget-capped' : pct(d.usedPercent)}</td>
          <td>{count(d.sessions)} / {count(d.inFlight)}</td>
          <td>{d.firstByteMs == null ? '—' : (d.firstByteMs / 1000).toFixed(1) + ' s'}</td>
          <td>{Math.round(d.errorRate * 100)}%</td>
          <td><div className="cu-bar"><button className="cu-link" onClick={() => { setEditing(d); setAdding(false); }}>Edit</button>{!d.seeded && <button className="cu-link" onClick={async () => { try { await save.run('/admin/routing/deployments/' + encodeURIComponent(d.id), 'DELETE'); status.refresh(); } catch { /* shown above */ } }}>Remove</button>}</div></td>
        </tr>)}</Table>
        {adding ? <DeploymentForm busy={save.busy} onCancel={() => setAdding(false)} onSave={(id, body) => saveDeployment(id, body, true)} />
          : <button onClick={() => { setAdding(true); setEditing(null); }}>Add a Claude or Codex account</button>}
      </Panel>

      <Panel title="Who served Claude Code requests (last 24 hours)"><Table headings={['Served by', 'Requests']} empty={!data.servedLast24h.length}>{data.servedLast24h.map(row => <tr key={row.provider + row.account}><td>{servedLabel(row)}</td><td>{count(row.requests)}</td></tr>)}</Table></Panel>

      </>:<Panel title="Model assignments, retries and timeouts">
        <p>Routing rules and model mapping are saved together.</p>
        {form && form.updatedAt !== data.updatedAt && <Notice error>Routing changed. Discard changes to load the latest settings before editing again.</Notice>}
        <form className="cu-filter-grid" onSubmit={async event => {
        event.preventDefault();
        if (!form || form.updatedAt !== data.updatedAt || status.loading || save.busy) return;
        try {
          await save.run('/admin/routing?expectedUpdatedAt=' + encodeURIComponent(form.updatedAt), 'PUT', { gptModelsEnabled: values.gptModelsEnabled === 'true', fallbackEnabled: values.fallbackEnabled === 'true', strategy: values.strategy,
            mapOpus: values.mapOpus, mapSonnet: values.mapSonnet, mapHaiku: values.mapHaiku, memberWeeklyBudgetUsd: Number(values.memberWeeklyBudgetUsd),
            allowedFails: Number(values.allowedFails), cooldownSeconds: Number(values.cooldownSeconds), transientRetries: Number(values.transientRetries), firstByteTimeoutSeconds: Number(values.firstByteTimeoutSeconds) });
          setForm(null); setMessage('Routing saved. It applies within a few seconds.'); status.refresh();
        } catch { /* error above */ }
      }}>
        <Select label="Members may choose GPT models on Codex (/model gpt-…)" value={values.gptModelsEnabled} onChange={v => change('gptModelsEnabled', v)} items={onOff} />
        <Select label="Claude Opus is served by" value={values.mapOpus} onChange={v => change('mapOpus', v)} items={models(values.mapOpus)} />
        <Select label="Claude Sonnet (and others) by" value={values.mapSonnet} onChange={v => change('mapSonnet', v)} items={models(values.mapSonnet)} />
        <Select label="Claude Haiku is served by" value={values.mapHaiku} onChange={v => change('mapHaiku', v)} items={models(values.mapHaiku)} />
        <details className="legacy-settings" onInvalid={event => { event.currentTarget.open = true; }}>
          <summary>Routing without a profile</summary>
          <p className="cu-muted">These stored defaults do not override gateway key profiles. Set account order and paid budgets in <a href="#/settings/profiles">Profiles</a>.</p>
          <Select label="Automatic routing" value={values.fallbackEnabled} onChange={v=>change('fallbackEnabled',v)} items={onOff}/>
          <Select label="Strategy" value={values.strategy} onChange={v=>change('strategy',v)} items={['balanced','claude_first','latency','least_busy'].map(value=>({value,label:value.replaceAll('_',' ')}))}/>
          <label>New member key budget (USD/week, legacy)<input type="number" step="any" min="0" max="1000" required value={values.memberWeeklyBudgetUsd} onChange={e=>change('memberWeeklyBudgetUsd',e.target.value)}/></label>
        </details><label>Retries on transient errors<input required type="number" min="0" max="3" value={values.transientRetries} onChange={e => change('transientRetries', e.target.value)} /></label>
        <label>Failures within a minute before cooldown<input required type="number" min="1" max="20" value={values.allowedFails} onChange={e => change('allowedFails', e.target.value)} /></label>
        <label>Cooldown (seconds)<input required type="number" min="5" max="3600" value={values.cooldownSeconds} onChange={e => change('cooldownSeconds', e.target.value)} /></label>
        <label>Response header timeout for streams (seconds)<input required type="number" min="10" max="600" value={values.firstByteTimeoutSeconds} onChange={e => change('firstByteTimeoutSeconds', e.target.value)} /></label>
        <div className="cu-bar"><button className="cu-primary" disabled={save.busy || status.loading || !form || form.updatedAt !== data.updatedAt}>{save.busy ? 'Saving…' : 'Save routing'}</button>{form && <button type="button" disabled={save.busy} onClick={() => { setForm(null); save.clearError(); }}>Discard changes</button>}</div>
      </form>
        <p className="cu-muted">Transient errors (overloaded, 5xx, timeouts, connection failures) are retried with backoff, then the next deployment is tried. Quota refusals take a deployment out until its reset. Context-too-long errors move to another deployment. A request is only retried elsewhere before anything was sent to the member. Changed by {text(data.updatedBy)} · {date(data.updatedAt)}.</p></Panel>}
    </>}
  </>;
}

function DeploymentForm({ existing, busy, onSave, onCancel }: { existing?: DeploymentRow; busy: boolean; onSave: (id: string, body: Record<string, unknown>) => void; onCancel: () => void }) {
  const [id, setId] = useState(existing?.id ?? ''), [name, setName] = useState(existing?.name ?? ''), [kind, setKind] = useState<string>(existing?.kind ?? 'anthropic');
  const [account, setAccount] = useState(existing?.account ?? ''), [priority, setPriority] = useState(String(existing?.priority ?? 1)), [weight, setWeight] = useState(String(existing?.weight ?? 100));
  const [enabled, setEnabled] = useState(String(existing?.enabled ?? true)), [cap, setCap] = useState(existing?.maxConcurrency == null ? '' : String(existing.maxConcurrency));
  const [context, setContext] = useState(existing?.contextWindowTokens == null ? '' : String(existing.contextWindowTokens)), [credential, setCredential] = useState(existing?.credentialFile ?? '');
  const canReserve = !existing || supportsReservation(existing);
  const members=useResource<{id:string;name:string;active:boolean}[]>(canReserve ? '/admin/members' : null)
  const [reserved,setReserved]=useState(existing?.reservedFor??'')
  const [exclusive,setExclusive]=useState(String(existing?.reservedExclusive??true))
  const [threshold,setThreshold]=useState(String(existing?.spareBelowPercent??80))
  const reservation = reservationFields(canReserve, reserved, exclusive === 'true', threshold, existing?.spareBelowPercent);
  const choices=(members.data??[]).filter(m=>m.active||m.id===reserved).map(m=>({value:m.id,label:'Reserved for '+m.name}))
  if(reserved&&!choices.some(m=>m.value===reserved))choices.push({value:reserved,label:'Reserved for '+reserved})
  const optional = (v: string) => v.trim() === '' ? null : Number(v);
  return <Panel title={existing ? 'Edit ' + existing.name : 'Add an account'}>
    {!existing && <p className="cu-muted">Put the new account’s credential file in the server’s <code>secrets/extra-credentials/</code> folder (for a Claude subscription: its OAuth token; for Codex: an access token kept fresh by a refresher). It appears in the app at <code>/run/control-usage-extra/&lt;file&gt;</code>.</p>}
    <form className="cu-filter-grid" onSubmit={e => { e.preventDefault(); onSave(existing ? existing.id : id.trim(), { name: name.trim(), kind, account: account.trim(), priority: Number(priority), weight: Number(weight), enabled: enabled === 'true', maxConcurrency: optional(cap), contextWindowTokens: optional(context), credentialFile: credential.trim() || null, ...reservation }); }}>
      {!existing && <label>Id<input required pattern="[a-z0-9-]{3,40}" value={id} onChange={e => setId(e.target.value)} placeholder="claude-team-2" /></label>}
      <label>Name<input required maxLength={100} value={name} onChange={e => setName(e.target.value)} /></label>
      {!existing && <Select label="Kind" value={kind} onChange={setKind} items={[{ value: 'anthropic', label: 'Claude subscription' }, { value: 'codex', label: 'Codex login' }]} />}
      {!existing && <label>Account label<input required pattern="[a-z0-9-]{2,80}" value={account} onChange={e => setAccount(e.target.value)} placeholder="claude-team-2" /></label>}
      <Select label="Enabled" value={enabled} onChange={setEnabled} items={onOff} />
      <label>Weight<input required type="number" min="1" max="1000" value={weight} onChange={e => setWeight(e.target.value)} /></label>
      <label>Concurrency cap (empty = none)<input type="number" min="1" max="1000" value={cap} onChange={e => setCap(e.target.value)} /></label>
      <label>Context window, tokens (empty = unknown)<input type="number" min="1000" max="10000000" value={context} onChange={e => setContext(e.target.value)} /></label>
      {!(existing?.seeded) && existing?.kind !== 'broker' && <label>Credential file<input required={!existing} pattern="/run/control-usage-extra/[A-Za-z0-9._-]+" value={credential} onChange={e => setCredential(e.target.value)} placeholder="/run/control-usage-extra/claude-team-2" /></label>}
      <details className="legacy-settings" onInvalid={event => { event.currentTarget.open = true; }}>
        <summary>{canReserve ? 'Priority and reservations without a profile' : 'Priority without a profile'}</summary>
        <p className="cu-muted">These rules only apply to traffic without a profile. To limit access for gateway keys, edit their <a href="#/settings/profiles">Profiles</a>.</p>
        <Notice error>{members.error}</Notice>
        <label>Priority<input type="number" required min="1" max="9" value={priority} onChange={e=>setPriority(e.target.value)}/></label>
        {canReserve && <Select label="Who may use it" value={reserved} onChange={setReserved} items={[{value:'',label:'Everyone'},...choices]}/>}
        {canReserve && reserved && <Select label="Others" value={exclusive} onChange={setExclusive} items={[{value:'true',label:'Only the reserved member'},{value:'false',label:'Reserved member first, others when spare'}]}/>}
        {!reservation.reservedExclusive && <label>Others may use it while quota used is below (%)<input type="number" required min="10" max="100" value={threshold} onChange={e=>setThreshold(e.target.value)}/></label>}
      </details>
      <div className="cu-bar"><button className="cu-primary" disabled={busy}>{existing ? 'Save deployment' : 'Add deployment'}</button><button type="button" onClick={onCancel}>Cancel</button></div>
    </form></Panel>;
}
