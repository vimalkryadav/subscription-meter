import { useState } from 'react';
import { count, date, Heading, money, Notice, Panel, pretty, providers, Select, Segments, Stat, Table, text, useResource } from './ui';
import type { Row } from './ui';
import { openRequestScope } from './search';
import QuotaUsage from './QuotaUsage';
import InvestigationRegion from './InvestigationRegion';
import { quotaLabel } from './quota';
import './investigation.css';

interface Report { from: string; to: string; generatedAt: string; summary: Row; members: Row[]; categories: Row[]; quota: { state: string; snapshots: Row[] }; notes: string[] }
export default function Accounting() {
  const [view, setView] = useState('usage');
  const [provider, setProvider] = useState(''), [days, setDays] = useState('7'), [member, setMember] = useState(''), [memberFilter, setMemberFilter] = useState('');
  const resource = useResource<Report>('/admin/accounting?' + new URLSearchParams({ days, provider, memberId: memberFilter }));
  const [revision, setRevision] = useState(0);
  const report = resource.data, summary = report?.summary;
  const categoryMaximum = Math.max(1, ...(report?.categories.map(row => Number(row.requests)) || []));
  return <><Heading title="Usage & value" subtitle="Member shares, work categories, and transparent value estimates."><button disabled={resource.loading} onClick={() => { resource.refresh(); setRevision(value => value + 1); }}>Refresh</button></Heading>
    <div className="cu-toolbar"><Segments label="Usage and value view" value={view} onChange={setView} values={[{ value: 'usage', label: 'Member usage' }, { value: 'allowance', label: 'Plan allowance' }]} /></div>
    <form className="cu-toolbar" onSubmit={event => { event.preventDefault(); setMemberFilter(member.trim()); }}><Select label="Provider" value={provider} onChange={setProvider} items={providers} />{view === 'usage' && <><Select label="Report window" value={days} onChange={setDays} items={[{ value: '1', label: 'Last 24 hours' }, { value: '7', label: 'Last 7 days' }, { value: '30', label: 'Last 30 days' }, { value: '90', label: 'Last 90 days' }]} /><label>Member ID<input value={member} maxLength={36} onChange={event => setMember(event.target.value)} placeholder="All members" /></label><button type="submit">Apply member</button></>}<span className="cu-muted" aria-live="polite">{!resource.loading && report ? 'Updated ' + date(report.generatedAt) : ''}</span></form>
    <Notice error>{resource.error}</Notice>
    {view === 'allowance' && <QuotaUsage provider={provider} revision={revision} />}
    <InvestigationRegion loading={resource.loading}>
    {report && summary && <>{view === 'usage' && <><div className="cu-grid cu-stats"><Stat title="Recorded requests" value={count(summary.requestCount)} note={count(summary.usageObserved) + ' report usage · ' + count(summary.usageComplete) + ' complete'} /><Stat title="Known API-equivalent value" value={money(summary.knownValueUsd)} note="Estimated value, not your subscription bill" /><Stat title="Pricing coverage" value={count(summary.pricedRequests) + ' priced'} note={count(summary.partiallyPricedRequests) + ' partial · ' + count(summary.unpricedRequests) + ' unpriced'} /><Stat title="Account quota source" value={report.quota?.state || 'unavailable'} note="Latest account observations, independent of the report window" /></div>
      <div className="cu-grid cu-halves"><Panel title="Observed member share"><p className="cu-muted">Share of reported tokens in the selected cohort. This is not percentage of a subscription quota.</p><Table headings={['Member', 'Requests', 'Tokens', 'Observed share', 'Known value']} empty={!report.members.length}>{report.members.map(row => <tr key={text(row.memberId)}><td><button className="cu-link" onClick={() => openRequestScope({ memberId: text(row.memberId), provider }, report.from, report.to)}>{text(row.name)}</button></td><td>{count(row.requests)}</td><td>{count(row.reportedTokens)}</td><td>{row.observedTokenSharePercent == null ? 'Unknown' : Number(row.observedTokenSharePercent).toFixed(1) + '%'}</td><td>{money(row.knownValueUsd)}</td></tr>)}</Table></Panel>
      <Panel title="Work categories"><p className="cu-muted">Classification may be unknown or manually assigned. These categories do not measure productivity.</p><div className="cu-category-bars">{report.categories.map(row => <div key={text(row.category)}><button className="cu-link" onClick={() => openRequestScope({ category: text(row.category), provider, memberId: memberFilter }, report.from, report.to)}>{text(row.category)} · {count(row.requests)}</button><div className="cu-track" aria-hidden="true"><span style={{ width: (100 * Number(row.requests) / categoryMaximum) + '%' }} /></div></div>)}</div><details><summary>Category totals</summary><Table headings={['Category', 'Requests', 'Tokens', 'Known value']} empty={!report.categories.length}>{report.categories.map(row => <tr key={text(row.category)}><td>{text(row.category)}</td><td>{count(row.requests)}</td><td>{count(row.reportedTokens)}</td><td>{money(row.knownValueUsd)}</td></tr>)}</Table></details></Panel></div>
      </>}{view === 'allowance' && <details className="cu-panel"><summary>Provider observations & sources</summary><Panel title="Quota observations"><p className="cu-muted">These are the latest retained account observations, not a live provider balance. Gateway responses can supply new observations; an optional trusted collector can also supply them. Refresh reloads recorded data and does not contact the provider.</p><Notice>A stale observation may simply mean there has been no recent traffic. An observation older than five minutes, or whose reported reset time has passed, cannot establish current remaining allowance. Member token share is separate from provider quota.</Notice>
        {report.quota?.snapshots?.length ? <><p className="cu-muted">Freshness evaluated at {date(report.generatedAt)}. Each quota window is independent.</p><Table headings={['Provider / account', 'Window', 'Last observed usage', 'Observed at', 'Reported reset', 'Freshness', 'Source']}>
          {report.quota.snapshots.map(row => {
            const asOf = Date.parse(report.generatedAt), observed = Date.parse(String(row.observed_at || '')), reset = Date.parse(String(row.resets_at || ''));
            const ageSeconds = Number.isFinite(observed) && Number.isFinite(asOf) ? Math.max(0, Math.floor((asOf - observed) / 1000)) : null;
            const resetElapsed = Number.isFinite(reset) && Number.isFinite(asOf) && reset <= asOf;
            const staleAge = ageSeconds !== null && asOf - observed > 300000;
            const freshness = resetElapsed ? 'Reset time passed; current usage unknown' : staleAge ? 'Observation older than five minutes' : row.state === 'available' ? 'Recent observation' : 'Freshness unavailable';
            const age = ageSeconds === null ? 'Age unavailable' : ageSeconds < 60 ? ageSeconds + ' seconds old' : ageSeconds < 3600 ? Math.floor(ageSeconds / 60) + ' minutes old' : Math.floor(ageSeconds / 3600) + ' h ' + Math.floor(ageSeconds % 3600 / 60) + ' min old';
            return <tr key={text(row.id)}><td>{text(row.provider)} / {text(row.upstream_account)}</td><td>{quotaLabel(text(row.bucket))}</td><td>{row.used_percentage == null ? 'Unknown' : count(row.used_percentage) + '%'}</td><td>{date(row.observed_at)}<br /><span className="cu-muted">{age}</span></td><td>{date(row.resets_at)}</td><td>{freshness}</td><td>{row.source === 'upstream_headers_v1' ? 'Upstream response headers' : row.source === 'coder_statusline' ? 'Trusted Coder status line' : text(row.source)}</td></tr>;
          })}
        </Table><details><summary>Observation metadata</summary><pre>{pretty(report.quota.snapshots)}</pre></details></> : <Notice>No provider quota observations available. Subscription usage percentages cannot be inferred from tokens alone.</Notice>}<ul>{report.notes?.map((note, index) => <li key={index}>{note}</li>)}</ul></Panel></details>}
    </>}</InvestigationRegion>
  </>;
}
