import {Gauge} from '../shared/charts'
import { useState } from 'react';
import InvestigationRegion from './InvestigationRegion';
import { count, date, money, Notice, Panel, Select, Table, useResource } from './ui';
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

/** Windows grouped per account, in routing order; accounts seen only in observations follow. */
function byAccount(report: Report) {
  const key = (provider: string, account: string) => provider + '/' + account;
  const known = new Map((report.accounts ?? []).map(a => [key(a.provider, a.account), a]));
  const groups = new Map<string, { info: Account; windows: Window[] }>();
  for (const a of report.accounts ?? []) groups.set(key(a.provider, a.account), { info: a, windows: [] });
  for (const w of report.windows) {
    const k = key(w.provider, w.account);
    if (!groups.has(k)) groups.set(k, { info: known.get(k) ?? { provider: w.provider, account: w.account, name: w.account, reservedFor: null }, windows: [] });
    groups.get(k)!.windows.push(w);
  }
  return [...groups.values()].filter(g => g.windows.length);
}
/** Every routed account, including ones with no observation yet. */
function allAccounts(report: Report) {
  const groups = new Map<string, { info: Account; windows: Window[] }>();
  for (const a of report.accounts ?? []) groups.set(accountKey(a.provider, a.account), { info: a, windows: [] });
  for (const g of byAccount(report)) groups.set(accountKey(g.info.provider, g.info.account), g);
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

export default function QuotaUsage({ provider, revision, compact = false }: { provider: string; revision: number; compact?: boolean }) {
  const resource = useResource<Report>('/admin/quota-usage?' + new URLSearchParams({ provider, refresh: String(revision) }));
  const [search, setSearch] = useState('');
  const [account, setAccount] = useState(() => new URLSearchParams(location.search).get('account') ?? '');
  // An account of another provider cannot match, so the provider filter wins.
  const focus = !provider || account.startsWith(provider + '/') ? account : '';
  const shown = resource.data ? byAccount(resource.data).filter(g => !focus || accountKey(g.info.provider, g.info.account) === focus) : [];
  const choices = (resource.data ? allAccounts(resource.data) : []).map(({ info }) => ({ value: accountKey(info.provider, info.account), label: info.name + ' · ' + info.account }));
  if (focus && !choices.some(c => c.value === focus)) choices.push({ value: focus, label: focus });
  function chooseAccount(key: string) {
    const url = new URL(location.href);
    if (key) url.searchParams.set('account', key); else url.searchParams.delete('account');
    history.replaceState(history.state, '', url); setAccount(key);
  }
  return <Panel title={compact ? "Account limits" : "Session & weekly limits"}>
    {compact ? <p className="cu-muted">Latest stored observations, not a live balance. Claude and Codex accounts in routing order. A Codex plan with only a weekly limit shows no five-hour card.</p> : <>
    <p className="cu-muted">Provider-reported account usage and member activity in the corresponding reset windows. These windows are independent of the filters in Value & categories.</p>
    <Notice>Outside usage is unknown. A member’s gateway share measures reported tokens, not their percentage of the provider’s allowance. Model weighting, missing usage and activity outside this gateway prevent exact attribution.</Notice>
    <p className="cu-muted">The all-models weekly limit and Fable weekly limit are independent observations. Do not add their percentages. The Fable breakdown includes only recognized Fable requests.</p>
    <div className="cu-toolbar"><Select label="Account" value={focus} onChange={chooseAccount} items={[{ value: '', label: 'All accounts' }, ...choices]} /><label>Find a member in quota windows<input type="search" value={search} onChange={event => setSearch(event.target.value)} placeholder="Name or member ID" /></label><span className="cu-muted">Filtering keeps the all-member denominator.</span></div>
    </>}
    <Notice error>{resource.error}</Notice>
    <InvestigationRegion loading={resource.loading}>{resource.data && <>
      {focus && !shown.length && <Notice>No trusted quota observations for this account yet. Usage and resets are unknown.</Notice>}
      {!resource.data.windows.length && <Notice>No trusted quota observations available for this provider. Session and weekly usage are unknown.</Notice>}
      {shown.map(group => <section key={group.info.provider + '/' + group.info.account}>
        <div className="cu-bar"><h3>{group.info.name}</h3><span className="cu-muted">{group.info.provider === 'openai' ? 'Codex' : 'Claude'} · {group.info.account}</span>{group.info.reservedFor&&<span className="cu-badge">Legacy reservation · {group.info.reservedFor}{group.info.reservedExclusive?' only':' first, others when spare'}</span>}<a href={link('settings/subscription-accounts', group.info.account)} aria-label={'Configure ' + group.info.name}>Configure</a></div>
        <div className={compact?"cu-grid cu-quota-windows":"quota-list"}>{group.windows.map(window => <QuotaWindow key={[window.provider, window.account, window.bucket].join('/')} window={window} search={search} compact={compact} />)}</div>
      </section>)}
      {!compact && resource.data.apiKey && <ApiKeySpend usage={resource.data.apiKey} />}
      {!compact && <p className="cu-muted">Gateway totals read at {date(resource.data.generatedAt)}. Refresh reads stored data; it does not contact providers. Recorded tokens include input, output, cache creation and cache reads. Partial records can change as audit processing catches up.</p>}
    </>}</InvestigationRegion>
  </Panel>;
}

function QuotaWindow({ window: w, search, compact }: { window: Window; search: string; compact: boolean }) {
  const label = w.provider === 'openai' && w.bucket === 'seven_day' ? 'Weekly' : quotaLabel(w.bucket);
  const query = search.trim().toLocaleLowerCase();
  const members = w.members.filter(member => (member.name + ' ' + member.memberId).toLocaleLowerCase().includes(query));
  const freshness = w.freshness === 'reset_passed' ? 'Historical window · reset passed; current usage unknown'
    : w.freshness === 'stale' ? 'Stale observation · current usage unknown'
    : w.freshness === 'recent' ? 'Recent observation · not a live balance'
    : w.freshness === 'unavailable' ? 'No observation for this limit · usage and reset unknown' : 'Invalid reset window · member breakdown unavailable';
  return <article className="cu-quota-window">
    <div className="cu-bar"><h3>{label}</h3><span className="cu-badge">{w.provider === 'openai' ? 'Codex' : 'Claude'} / {w.account}</span></div>
    {w.usedPercent!==null && w.freshness==='recent' ? <Gauge title="Last reported account usage" percent={w.usedPercent}/> : <p className="cu-quota-value">{percent(w.usedPercent)} <span>last reported account usage</span></p>}
    {w.usedPercent !== null && <div className={w.freshness==="recent"?"sr-only":"cu-track"} role="meter" aria-label={label + ' last reported account usage'} aria-valuemin={0} aria-valuemax={100} aria-valuenow={w.usedPercent}><span style={{ width: w.usedPercent + '%' }} /></div>}
    <p className="cu-muted">{freshness}</p>
    <dl className="cu-coverage"><div><dt>Provider observation</dt><dd>{date(w.observedAt)}</dd></div><div><dt>Reported reset</dt><dd>{date(w.resetsAt)}</dd></div><div><dt>Source</dt><dd>{w.source === 'codex_headers_v1' ? 'Codex response headers' : w.source === 'upstream_headers_v1' ? 'Upstream response headers' : w.source === 'coder_statusline' ? 'Trusted Coder status line' : w.source || 'Unavailable'}</dd></div></dl>
    {w.freshness === 'unavailable' && <p className="cu-muted">This limit needs its own trusted provider observation. Its percentage, reset time and member window are not copied from another limit.</p>}
    {!compact && w.startsAt && w.gatewayThrough && <>
      <h4>Members in this window</h4>
      <p className="cu-muted">Requests started from {date(w.startsAt)} to {date(w.gatewayThrough)} (end exclusive). The start is derived from the reported reset minus {w.bucket === 'five_hour' ? 'five hours' : 'seven days'}. Gateway totals may include activity after the provider observation.</p>
      <p>{count(w.requests)} requests · {count(w.reportedTokens)} reported tokens</p>
      <p className="cu-muted">{count(w.usageComplete)} complete usage records · {count(w.usageObserved! - w.usageComplete!)} partial · {count(w.requests! - w.usageObserved!)} without usage</p>
      {w.modelScope === 'fable' && <p className="cu-muted">Fable scope: requested model <code>fable</code> or IDs beginning <code>claude-fable-</code>. Other and unrecognized model IDs are excluded.</p>}
      <p className="cu-table-hint">Scroll horizontally to see all columns on smaller screens.</p>
      <Table headings={['Member', 'Tokens / requests', 'Gateway token share', 'Full allowance used']} empty={!members.length} label={label + ' member usage'}>
        {members.map(member => <tr key={member.memberId}><td><button className="cu-link" onClick={() => openRequestScope({ memberId: member.memberId, provider: w.provider, upstreamAccount: w.account, modelFamily: w.modelScope === 'fable' ? 'fable' : '' }, w.startsAt!, w.gatewayThrough!)}>{member.name}</button></td><td>{count(member.reportedTokens)} / {count(member.requests)}<br /><span className="cu-muted">{count(member.usageComplete)} complete · {count(member.requests - member.usageComplete)} incomplete</span></td><td>{percent(member.gatewayTokenSharePercent)}</td><td>{percent(member.allowanceUsedPercent)}</td></tr>)}
      </Table>
      {!w.members.length && <p className="cu-muted">No retained gateway requests in this window. This does not imply zero account usage.</p>}
    </>}
  </article>;
}

/** Pay-per-use spend through the OpenAI API key. Shown once the key is used in the current budget week. */
function ApiKeySpend({ usage }: { usage: ApiKeyUsage }) {
  const share = usage.weeklyCapUsd ? Math.min(100, 100 * usage.spentUsd / usage.weeklyCapUsd) : null;
  return <article className="cu-quota-window">
    <div className="cu-bar"><h3>OpenAI API key · this week</h3><span className="cu-badge">Pay per use</span></div>
    <p className="cu-quota-value">{money(usage.spentUsd)} <span>{usage.weeklyCapUsd == null ? 'spent · no weekly cap set' : 'of ' + money(usage.weeklyCapUsd) + ' weekly cap'}</span></p>
    {share !== null && <div className="cu-track" role="meter" aria-label="API key weekly spend" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(share)}><span style={{ width: share + '%' }} /></div>}
    <p className="cu-muted">Budget week {date(usage.weekStart)} – {date(usage.weekEnd)} (UTC, Monday to Monday). Unlike the subscriptions above, every call here is billed. Spend counts settled costs, plus the reserved estimate for calls still in progress.</p>
    <p>{count(usage.calls)} calls{usage.failedCalls ? ' · ' + count(usage.failedCalls) + ' failed' : ''}</p>
    <Table headings={['Key', 'Used for', 'Calls', 'Spent / weekly budget', 'Last call']} empty={!usage.keys.length} label="API key spend by key">
      {usage.keys.map(key => <tr key={key.keyId || 'unknown'}><td>{key.name || 'Unknown key'}{key.memberName && <><br /><span className="cu-muted">{key.memberName}</span></>}</td><td>{purposes[key.purpose || ''] || key.purpose || 'Unknown'}</td><td>{count(key.calls)}{key.failedCalls ? <><br /><span className="cu-muted">{count(key.failedCalls)} failed</span></> : null}</td><td>{money(key.spentUsd)}{key.purpose !== 'member_fallback' && key.weeklyBudgetUsd != null && ' / ' + money(key.weeklyBudgetUsd)}</td><td>{date(key.lastCallAt)}</td></tr>)}
    </Table>
  </article>;
}
