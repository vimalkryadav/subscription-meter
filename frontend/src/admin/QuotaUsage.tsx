import { useState } from 'react';
import InvestigationRegion from './InvestigationRegion';
import { Code, count, date, Heading, LazyDetails, Loading, money, Notice, Panel, providers, Segments, Select, Table, text, useResource } from './ui';
import type { Row } from './ui';
import { ago, Meter, span, Strip, usageTone } from './parts';
import { Figure } from '../shared/Figure';
import { link } from './navigation';
import { openRequestScope } from './search';
import { quotaLabel, weeklyReset } from './quota';

interface Member {
  memberId: string; name: string; requests: number; usageObserved: number; usageComplete: number;
  reportedTokens: number; gatewayTokenSharePercent: number | null; allowanceUsedPercent: number | null;
}
interface Window {
  provider: string; account: string; bucket: string; modelScope: string; usedPercent: number | null; observedAt: string | null; resetsAt: string | null;
  source: string | null; freshness: string; startsAt: string | null; gatewayThrough: string | null;
  requests: number | null; usageObserved: number | null; usageComplete: number | null; reportedTokens: number | null; members: Member[];
}
interface ApiKeyRow { keyId: string | null; name: string | null; purpose: string | null; memberName: string | null; calls: number; failedCalls: number; spentUsd: number; weeklyBudgetUsd: number | null; lastCallAt: string | null }
interface ApiKeyUsage { weekStart: string; weekEnd: string; weeklyCapUsd: number | null; calls: number; failedCalls: number; spentUsd: number; keys: ApiKeyRow[] }
interface Account { provider: string; account: string; name: string; reservedFor: string | null; reservedExclusive?: boolean }
interface Report { generatedAt: string; outsideUsage: string; windows: Window[]; apiKey: ApiKeyUsage | null; accounts?: Account[] }

/** Every routed account in routing order, including ones with no observation yet; accounts seen only in observations follow. */
function allAccounts(report: Report) {
  const groups = new Map<string, { info: Account; windows: Window[] }>();
  for (const a of report.accounts ?? []) groups.set(accountKey(a.provider, a.account), { info: a, windows: [] });
  for (const w of report.windows) {
    const key = accountKey(w.provider, w.account);
    if (!groups.has(key)) groups.set(key, { info: { provider: w.provider, account: w.account, name: w.account, reservedFor: null }, windows: [] });
    groups.get(key)!.windows.push(w);
  }
  return [...groups.values()];
}
export const accountKey = (provider: string, account: string) => provider + '/' + account;
const windowLabel = (w: Window) => w.provider === 'openai' && w.bucket === 'seven_day' ? 'Weekly' : quotaLabel(w.bucket);
/** The window closest to its limit; observed percentages only. */
function tightest(windows: Window[]) {
  return windows.filter(w => w.usedPercent !== null).sort((a, b) => b.usedPercent! - a.usedPercent!)[0];
}
export function openAccount(key: string) {
  const url = new URL(location.href);
  url.searchParams.set('account', key);
  url.hash = '/usage/plan-allowance';
  history.pushState(null, '', url);
  dispatchEvent(new PopStateEvent('popstate'));
}
const resetTime = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
/** Overview: one row per account. Details live on Plan allowance. */
export function AccountSummary({ revision }: { revision: number }) {
  const resource = useResource<Report>('/admin/quota-usage?' + new URLSearchParams({ provider: '', refresh: String(revision) }));
  const groups = resource.data ? allAccounts(resource.data) : [];
  return <Panel title="Account limits">
    <Notice error>{resource.error}</Notice>
    <InvestigationRegion loading={resource.loading}>{resource.data && (groups.length === 0 ? <Notice>No subscription accounts are routed yet.</Notice> :
      <ul className="cu-account-list">{groups.map(group => {
        const key = accountKey(group.info.provider, group.info.account), top = tightest(group.windows);
        const reset = weeklyReset(group.windows);
        const resetLabel = reset ? 'Reported weekly reset: ' + resetTime.format(new Date(reset)) : 'Weekly reset: unknown';
        const used = top?.usedPercent ?? null, state = used === null ? 'none' : used >= 90 ? 'crit' : used >= 70 ? 'warn' : 'good';
        return <li key={key}><a href={'?' + new URLSearchParams({ account: key }) + '#/usage/plan-allowance'}
          onClick={event => { if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return; event.preventDefault(); openAccount(key); }}
          aria-label={group.info.name + ': ' + (used === null ? 'no limit observed yet' : windowLabel(top!) + ' ' + percent(used) + ' used') + '. ' + resetLabel + '. Open account usage'}>
          <span className="cu-account-name"><strong>{group.info.name}</strong><span className="cu-muted">{group.info.provider === 'openai' ? 'Codex' : 'Claude'}{top ? ' · ' + windowLabel(top) : ''}</span><span className="cu-muted">{reset ? <>Weekly reset: <time dateTime={reset}>{resetTime.format(new Date(reset))}</time></> : resetLabel}</span></span>
          <span className={'cu-account-meter ' + state} aria-hidden="true"><span style={{ width: (used ?? 0) + '%' }} /></span>
          <span className="cu-account-value">{used === null ? '—' : percent(used)}</span>
          <span className="cu-account-go" aria-hidden="true">›</span>
        </a></li>;
      })}</ul>)}
    </InvestigationRegion>
  </Panel>;
}
const purposes: Record<string, string> = { member_fallback: 'Fallback for member traffic', member_direct: 'Direct API access', session_summary: 'Session summaries' };
const percent = (value: number | null) => value == null ? 'Unknown' : count(value) + '%';

const sourceName = (source: string | null) => source === 'codex_headers_v1' ? 'Codex response headers' : source === 'upstream_headers_v1' ? 'Upstream response headers' : source === 'coder_statusline' ? 'Trusted Coder status line' : source || 'Unavailable';
/** What a reading can still tell us: only a recent one describes current usage. */
function reading(w: Window) {
  if (w.usedPercent === null || w.freshness === 'unavailable') return 'No reading yet';
  if (w.freshness === 'reset_passed') return 'Reset ' + ago(w.resetsAt) + ' · current usage unknown';
  if (w.freshness === 'stale') return 'Read ' + ago(w.observedAt) + ' · resets in ' + span(w.resetsAt!);
  return w.freshness === 'recent' ? 'Resets in ' + span(w.resetsAt!) : 'Reading has an invalid reset time';
}
const bucketKey = (w: Window) => [w.provider, w.account, w.bucket].join('/');

/** Plan allowance: every subscription at a glance, then who used one of them. */
export default function PlanAllowance() {
  const [provider, setProvider] = useState(''), [revision, setRevision] = useState(0), [search, setSearch] = useState('');
  const resource = useResource<Report>('/admin/quota-usage?' + new URLSearchParams({ provider, refresh: String(revision) }));
  const [account, setAccount] = useState(() => new URLSearchParams(location.search).get('account') ?? '');
  // An account of another provider cannot match, so the provider filter wins.
  const focus = !provider || account.startsWith(provider + '/') ? account : '';
  const groups = resource.data ? allAccounts(resource.data) : [];
  const keyOf = (g: { info: Account }) => accountKey(g.info.provider, g.info.account);
  const shown = groups.filter(g => !focus || keyOf(g) === focus), chosen = focus ? shown[0] : undefined;
  const choices = groups.map(g => ({ value: keyOf(g), label: g.info.name + ' · ' + g.info.account }));
  if (focus && !choices.some(c => c.value === focus)) choices.push({ value: focus, label: focus });
  function chooseAccount(key: string) {
    const url = new URL(location.href);
    if (key) url.searchParams.set('account', key); else url.searchParams.delete('account');
    history.replaceState(history.state, '', url); setAccount(key);
  }
  const matches = !focus && search.trim() ? shown.flatMap(g => g.windows.flatMap(w => filterMembers(w, search).map(member => ({ g, w, member })))) : null;
  return <><Heading title="Plan allowance" subtitle="How much of each subscription is used, when it resets and who used it."><button disabled={resource.loading} onClick={() => setRevision(value => value + 1)}>Refresh</button></Heading>
    <div className="cu-toolbar"><Select label="Provider" value={provider} onChange={setProvider} items={providers} />
      <Select label="Account" value={focus} onChange={chooseAccount} items={[{ value: '', label: 'All accounts' }, ...choices]} />
      <label>Find a member<input type="search" value={search} onChange={event => setSearch(event.target.value)} placeholder="Name or member ID" /></label></div>
    <Notice error>{resource.error}</Notice>
    <InvestigationRegion loading={resource.loading}>{resource.data && <>
      {focus && <div className="cu-bar"><button className="sm" onClick={() => chooseAccount('')}>← All accounts</button></div>}
      {!shown.length && <Notice>{focus ? 'No trusted quota observations for this account yet. Usage and resets are unknown.' : 'No subscription accounts are routed for this provider yet.'}</Notice>}
      <div className={'pa-grid' + (focus ? ' one' : '')}>{shown.map(g => <AccountCard key={keyOf(g)} info={g.info} windows={g.windows} open={focus ? undefined : () => chooseAccount(keyOf(g))} />)}</div>
      {matches && <Panel title={'Members matching “' + search.trim() + '”'}><Table label="Matching members" headings={['Member', 'Account', 'Limit', 'Share of gateway tokens', 'Tokens / requests']} empty={!matches.length}>{matches.map(({ g, w, member }) => <tr key={bucketKey(w) + member.memberId}><td><MemberLink w={w} member={member} /></td><td><button className="cu-link" onClick={() => chooseAccount(keyOf(g))}>{g.info.name}</button></td><td>{windowLabel(w)}</td><td><Share member={member} /></td><td>{count(member.reportedTokens)} / {count(member.requests)}</td></tr>)}</Table></Panel>}
      {chosen && <AccountMembers key={focus} windows={chosen.windows} search={search} />}
      {!focus && !matches && resource.data.apiKey && <ApiKeySpend usage={resource.data.apiKey} />}
      <details><summary>How to read these numbers</summary><ul className="cu-muted">
        <li>Percentages are what the provider last reported, read from responses. They are not a live balance, and Refresh does not contact the provider.</li>
        <li>Use outside this gateway is unknown. A member’s share compares gateway tokens with each other; it is not their percentage of the provider’s allowance.</li>
        <li>The weekly limit for all models and the one for Fable are separate readings. Don’t add them. A Codex plan with only a weekly limit shows no five-hour one.</li>
        <li>Tokens include input, output, cache writes and cache reads. Partial records can change as processing catches up. Totals read at {date(resource.data.generatedAt)}.</li></ul></details>
      <LazyDetails summary="Provider observations & sources">{() => <Observations provider={provider} />}</LazyDetails>
    </>}</InvestigationRegion>
  </>;
}
const filterMembers = (w: Window, search: string) => w.members.filter(member => (member.name + ' ' + member.memberId).toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()));
function AccountCard({ info, windows, open }: { info: Account; windows: Window[]; open?: () => void }) {
  const top = tightest(windows), weekly = windows.find(w => w.bucket === 'seven_day');
  return <article className={'pa-card ' + usageTone(top?.freshness === 'recent' ? top.usedPercent : null)} aria-label={info.name}>
    <header><h2>{open ? <button className="cu-link" onClick={open}>{info.name}</button> : info.name}</h2><span className="cu-muted">{info.provider === 'openai' ? 'Codex' : 'Claude'} · {info.account}</span></header>
    {info.reservedFor && <span className="cu-badge">Legacy reservation · {info.reservedFor}{info.reservedExclusive ? ' only' : ' first, others when spare'}</span>}
    {windows.length ? windows.map(w => <div className="pa-window" key={w.bucket} title={w.resetsAt ? 'Read ' + date(w.observedAt) + ' · reported reset ' + date(w.resetsAt) : undefined}>
      <span>{windowLabel(w)}</span><strong>{w.usedPercent === null ? '—' : percent(w.usedPercent)}</strong>
      <Meter percent={w.usedPercent} tone={w.freshness === 'recent' ? usageTone(w.usedPercent) : 'none'} label={windowLabel(w) + ' last reported account usage'} />
      <small className="cu-muted">{reading(w)}</small></div>) : <p className="cu-muted">No reading yet. Limits appear after this account serves a request.</p>}
    <div className="pa-foot"><span className="cu-muted">{weekly?.requests != null ? count(weekly.requests) + ' gateway requests this week' : ''}</span><a href={link('settings/subscription-accounts', info.account)} aria-label={'Configure ' + info.name}>Configure</a></div>
  </article>;
}
const MemberLink = ({ w, member }: { w: Window; member: Member }) => <button className="cu-link" onClick={() => openRequestScope({ memberId: member.memberId, provider: w.provider, upstreamAccount: w.account, modelFamily: w.modelScope === 'fable' ? 'fable' : '' }, w.startsAt!, w.gatewayThrough!)}>{member.name}</button>;
const Share = ({ member }: { member: Member }) => <span className="cu-share"><Meter percent={member.gatewayTokenSharePercent} />{percent(member.gatewayTokenSharePercent)}</span>;
function AccountMembers({ windows, search }: { windows: Window[]; search: string }) {
  const usable = windows.filter(w => w.startsAt && w.gatewayThrough);
  const [bucket, setBucket] = useState(usable.find(w => w.bucket === 'seven_day')?.bucket ?? usable[0]?.bucket ?? '');
  const w = usable.find(item => item.bucket === bucket);
  if (!w) return <Notice>Members can’t be listed until this account reports a limit with a valid reset time.</Notice>;
  const members = filterMembers(w, search);
  return <Panel title="Who used it">
    <Segments label="Limit" value={bucket} onChange={setBucket} values={usable.map(item => ({ value: item.bucket, label: windowLabel(item) }))} />
    <Strip items={[['Requests', count(w.requests)], ['Tokens', <Figure value={w.reportedTokens ?? 0} />], ['Members', count(w.members.length)], ['Usage records', count(w.usageComplete) + ' complete', count(w.usageObserved! - w.usageComplete!) + ' partial · ' + count(w.requests! - w.usageObserved!) + ' missing']]} />
    <Table headings={['Member', 'Share of gateway tokens', 'Tokens', 'Requests']} empty={!members.length} label={windowLabel(w) + ' member usage'}>
      {members.map(member => <tr key={member.memberId}><td><MemberLink w={w} member={member} /></td><td><Share member={member} /></td><td>{count(member.reportedTokens)}</td><td>{count(member.requests)}{member.requests > member.usageComplete && <span className="cu-muted"> · {count(member.requests - member.usageComplete)} incomplete</span>}</td></tr>)}
    </Table>
    {!w.members.length && <p className="cu-muted">No retained gateway requests in this window. This does not imply zero account usage.</p>}
    <p className="cu-muted">Requests started {date(w.startsAt)} – {date(w.gatewayThrough)}: the reported reset minus {w.bucket === 'five_hour' ? 'five hours' : 'seven days'}. Reading from {sourceName(w.source)}, {date(w.observedAt)}; later requests are included.{w.modelScope === 'fable' && ' Counts requested models named fable or claude-fable-… only.'}</p>
  </Panel>;
}
/** Every stored provider reading. It comes from the accounting report, so it loads only when opened. */
function Observations({ provider }: { provider: string }) {
  const resource = useResource<{ generatedAt: string; quota: { snapshots: Row[] }; notes: string[] }>('/admin/accounting?' + new URLSearchParams({ days: '1', provider }));
  const report = resource.data;
  return <><Notice error>{resource.error}</Notice>{resource.loading ? <Loading /> : report && <>
    <p className="cu-muted">Freshness evaluated at {date(report.generatedAt)}. A reading older than five minutes, or past its reset, cannot establish the current allowance.</p>
    <Table headings={['Account', 'Limit', 'Last reading', 'Read at', 'Reported reset', 'Freshness', 'Source']} empty={!report.quota.snapshots.length}>{report.quota.snapshots.map(row => {
      const asOf = Date.parse(report.generatedAt), reset = Date.parse(String(row.resets_at)), observed = Date.parse(String(row.observed_at));
      return <tr key={text(row.id)}><td>{text(row.provider)} / {text(row.upstream_account)}</td><td>{quotaLabel(text(row.bucket))}</td><td>{row.used_percentage == null ? 'Unknown' : count(row.used_percentage) + '%'}</td><td>{date(row.observed_at)}<br /><span className="cu-muted">{span(String(row.observed_at), asOf)} old</span></td><td>{date(row.resets_at)}</td><td>{reset <= asOf ? 'Reset time passed; current usage unknown' : asOf - observed > 300000 ? 'Older than five minutes' : row.state === 'available' ? 'Recent' : 'Unavailable'}</td><td>{sourceName(row.source as string | null)}</td></tr>;
    })}</Table>
    <LazyDetails summary="Observation metadata">{() => <Code value={report.quota.snapshots} />}</LazyDetails>
    <ul className="cu-muted">{report.notes.map((note, i) => <li key={i}>{note}</li>)}</ul></>}</>;
}

/** Pay-per-use spend through the OpenAI API key. Shown once the key is used in the current budget week. */
function ApiKeySpend({ usage }: { usage: ApiKeyUsage }) {
  const share = usage.weeklyCapUsd ? 100 * usage.spentUsd / usage.weeklyCapUsd : null;
  return <Panel title="Paid API key this week">
    <Strip items={[['Spent', money(usage.spentUsd), usage.weeklyCapUsd == null ? 'No weekly cap set' : 'of ' + money(usage.weeklyCapUsd) + ' weekly cap'], ['Calls', count(usage.calls), usage.failedCalls ? count(usage.failedCalls) + ' failed' : undefined], ['Resets in', span(usage.weekEnd)]]} />
    {share !== null && <Meter percent={share} tone={usageTone(share)} label="API key weekly spend" />}
    <p className="cu-muted">Unlike the subscriptions above, every call here is billed. Spend counts settled costs, plus the reserved estimate for calls still in progress.</p>
    <Table headings={['Key', 'Used for', 'Calls', 'Spent / weekly budget', 'Last call']} empty={!usage.keys.length} label="API key spend by key">
      {usage.keys.map(key => <tr key={key.keyId || 'unknown'}><td>{key.name || 'Unknown key'}{key.memberName && <><br /><span className="cu-muted">{key.memberName}</span></>}</td><td>{purposes[key.purpose || ''] || key.purpose || 'Unknown'}</td><td>{count(key.calls)}{key.failedCalls ? <><br /><span className="cu-muted">{count(key.failedCalls)} failed</span></> : null}</td><td>{money(key.spentUsd)}{key.purpose !== 'member_fallback' && key.weeklyBudgetUsd != null && ' / ' + money(key.weeklyBudgetUsd)}</td><td>{date(key.lastCallAt)}</td></tr>)}
    </Table>
  </Panel>;
}
