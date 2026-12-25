import { bucketStart } from '../shared/format.ts';
import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { categories, figure, date, duration, Heading, Loading, Notice, options, Panel, providers, Segments, Select, Table, text, useResource } from './ui';
import type { Row } from './ui';
import { activityParams, captureMessages, emptyFilters, inputInstant, localDateInput, persistFilters, presetWindow, readFilters, searchParams, searchWindow } from './search';
import type { Filters } from './search';
import RequestDetail, { Outcome } from './RequestDetail';
import { Strip } from './parts';
import { Figure, short } from '../shared/Figure';
import './investigation.css';
import InvestigationRegion from './InvestigationRegion';

const TimeLines = lazy(() => import('../shared/charts/TimeLines').then(({ TimeLines }) => ({ default: TimeLines })));
interface Page { items: Row[]; nextCursor: string | null; from: string; to: string; generatedAt: string }
interface Facet { value: string; requests: number }
interface Activity { from: string; to: string; stepSeconds: number; requests: number; failed: number; pending: number; tokens: number; averageDurationMs: number | null; points: { time: string; completed: number; failed: number; pending: number }[]; states: Facet[]; models: Facet[] }
type Field = keyof Filters;
const labels: Partial<Record<Field, string>> = {
  source: 'Source', memberId: 'Member', model: 'Model', modelFamily: 'Model family', requestId: 'Request ID', upstreamRequestId: 'Upstream request ID', state: 'Outcome', status: 'HTTP status',
  captureState: 'Capture', minDurationMs: 'At least (ms)', maxDurationMs: 'At most (ms)', usageSeen: 'Usage reported', provider: 'Provider', upstreamAccount: 'Account',
  clientFamily: 'Client family', keyPrefix: 'Key prefix', category: 'Category', from: 'From', to: 'Until',
};
const typed: { key: Field; type?: string; max?: number; min?: number; length?: number }[] = [
  { key: 'requestId', length: 36 }, { key: 'upstreamRequestId', length: 200 }, { key: 'clientFamily', length: 100 }, { key: 'keyPrefix', length: 16 },
  { key: 'status', type: 'number', min: 100, max: 599 }, { key: 'minDurationMs', type: 'number', min: 0 }, { key: 'maxDurationMs', type: 'number', min: 0 },
];
const words = (value: string) => value.replaceAll('_', ' ');
/** Keeps the current choice listed even when nothing in this window matches it. */
const choices = (all: string, items: { value: string; label: string }[], current: string) =>
  [{ value: '', label: all }, ...items, ...(current && !items.some(item => item.value === current) ? [{ value: current, label: current }] : [])];

export default function RequestExplorer() {
  const [filters, setFilters] = useState(() => readFilters(location.search));
  const [draft, setDraft] = useState(filters);
  const [window, setWindow] = useState(() => { try { return searchWindow(filters); } catch { return searchWindow(emptyFilters()); } });
  const [cursors, setCursors] = useState(['']);
  const [detail, setDetail] = useState(() => new URLSearchParams(location.search).get('rq_detail') || '');
  const [tab, setTab] = useState('summary');
  const [validation, setValidation] = useState(''), [lookup, setLookup] = useState('');
  const [more, setMore] = useState(false);
  const [view, setView] = useState<'requests' | 'usage' | 'access'>('requests');
  useEffect(() => {
    const restore = () => {
      const next = readFilters(location.search); setFilters(next); setDraft(next);
      try { setWindow(searchWindow(next)); setValidation(''); } catch (failure) { setValidation((failure as Error).message); }
      setCursors(['']); setDetail(new URLSearchParams(location.search).get('rq_detail') || '');
    };
    addEventListener('popstate', restore); return () => removeEventListener('popstate', restore);
  }, []);
  const listed = view === 'requests';
  const result = useResource<Page>(listed ? '/admin/request-search?' + searchParams(filters, window, cursors.at(-1)) : null);
  const activity = useResource<Activity>(listed ? '/admin/request-search/activity?' + activityParams(filters, window) : null);
  const members = useResource<Row[]>('/admin/members');
  const routing = useResource<{ deployments: { account: string; name: string }[] }>('/admin/routing');
  const people = (members.data ?? []).map(row => ({ value: text(row.id), label: text(row.name) })).sort((a, b) => a.label.localeCompare(b.label));
  const accounts = [...new Map((routing.data?.deployments ?? []).map(d => [d.account, { value: d.account, label: d.name }])).values()];
  const accountName = (value: unknown) => accounts.find(item => item.value === value)?.label ?? text(value);

  function apply(next: Filters) {
    try { searchWindow(next); setValidation(''); persistFilters(next); } catch (failure) { setValidation((failure as Error).message); }
  }
  const change = (field: Field, value: string) => apply({ ...filters, [field]: value });
  function submit(event: FormEvent) { event.preventDefault(); apply(draft); }
  function refresh() {
    // Rolling presets advance on refresh, while explicit custom bounds remain pinned.
    try { setWindow(searchWindow(filters)); setCursors(['']); setValidation(''); } catch (failure) { setValidation((failure as Error).message); }
    result.refresh(); activity.refresh();
  }
  function inspect(id: string, replace = false) {
    setDetail(id); const url = new URL(location.href); url.searchParams.set('rq_detail', id); history[replace ? 'replaceState' : 'pushState']({}, '', url);
  }
  const closeDetail = useCallback(() => {
    setDetail(''); const url = new URL(location.href); url.searchParams.delete('rq_detail'); history.pushState({}, '', url);
  }, []);
  const chipValue = (key: Field) => key === 'memberId' ? people.find(p => p.value === filters[key])?.label ?? filters[key] : key === 'upstreamAccount' ? accountName(filters[key])
    : key === 'from' || key === 'to' ? date(filters[key]) : key === 'usageSeen' ? (filters[key] === 'true' ? 'yes' : 'no') : words(filters[key]);
  // The Source switch already shows its own choice.
  const active = (Object.keys(labels) as Field[]).filter(key => key !== 'source' && filters[key].trim());
  const rows = result.data?.items ?? [], at = rows.findIndex(row => row.id === detail);
  const slowest = Math.max(1, ...rows.map(row => Number(row.duration_ms) || 0));
  const custom = Boolean(filters.from || filters.to);
  return <>
    <Heading title="Requests" subtitle="Find a request, then read what was asked, what came back and how long it took."><button onClick={refresh} disabled={result.loading}>Refresh</button></Heading>
    <div className="cu-toolbar rq-top">
      <Segments label="Requests view" value={view} onChange={setView} values={[{ value: 'requests', label: 'Requests' }, { value: 'usage', label: 'By member & model' }, { value: 'access', label: 'Gateway access' }]} />
      <Segments label="Time window" value={custom ? '' : filters.days} onChange={value => apply(presetWindow(filters, value))} values={[{ value: '1', label: '24 h' }, { value: '7', label: '7 d' }, { value: '30', label: '30 d' }]} />
      <form className="rq-lookup" onSubmit={event => { event.preventDefault(); if (/^[A-Za-z0-9_-]{1,36}$/.test(lookup.trim())) inspect(lookup.trim()); }}>
        <input type="search" aria-label="Open a request by ID" value={lookup} onChange={event => setLookup(event.target.value)} maxLength={36} placeholder="Open a request by ID…" /><button disabled={!/^[A-Za-z0-9_-]{1,36}$/.test(lookup.trim())}>Open</button></form>
    </div>
    <Notice error>{validation}</Notice>
    {view === 'usage' && <MemberUsage days={filters.days} />}
    {view === 'access' && <GatewayAccess days={filters.days} inspect={inspect} />}
    {listed && <>
      <div className="cu-bar"><strong>Source</strong>
        <Segments label="Source" value={filters.source || 'gateway'} onChange={value => change('source', value === 'gateway' ? '' : value)}
          values={[{ value: 'gateway', label: 'Gateway' }, { value: 'direct', label: 'Direct API' }, { value: 'all', label: 'All' }]} />
      </div>
      <div className="rq-filters">
        <Select label="Member" value={filters.memberId} onChange={value => change('memberId', value)} items={choices('All members', people, filters.memberId)} />
        <Select label="Model" value={filters.model} onChange={value => change('model', value)} items={choices('All models', (activity.data?.models ?? []).map(m => ({ value: m.value, label: m.value + ' (' + short(m.requests) + ')' })), filters.model)} />
        <Select label="Account" value={filters.upstreamAccount} onChange={value => change('upstreamAccount', value)} items={choices('All accounts', accounts, filters.upstreamAccount)} />
        <Select label="Category" value={filters.category} onChange={value => change('category', value)} items={choices('All categories', options(categories), filters.category)} />
        <button type="button" aria-expanded={more} aria-controls="more-request-filters" onClick={() => setMore(!more)}>More filters</button>
      </div>
      {more && <form id="more-request-filters" className="cu-panel" onSubmit={submit}><div className="cu-filter-grid">
        <Select label="Provider" value={draft.provider} onChange={value => setDraft({ ...draft, provider: value })} items={providers} />
        <Select label="Model family" value={draft.modelFamily} onChange={value => setDraft({ ...draft, modelFamily: value })} items={[{ value: '', label: 'All model families' }, { value: 'fable', label: 'Fable only' }]} />
        <Select label="Capture" value={draft.captureState} onChange={value => setDraft({ ...draft, captureState: value })} items={[{ value: '', label: 'All captures' }, ...options(Object.keys(captureMessages))]} />
        <Select label="Usage reporting" value={draft.usageSeen} onChange={value => setDraft({ ...draft, usageSeen: value })} items={[{ value: '', label: 'Any coverage' }, { value: 'true', label: 'Usage reported' }, { value: 'false', label: 'Usage missing' }]} />
        {typed.map(item => <label key={item.key}>{labels[item.key]}<input value={draft[item.key]} onChange={event => setDraft({ ...draft, [item.key]: event.target.value })} type={item.type || 'text'} min={item.min} max={item.max} maxLength={item.length} /></label>)}
        {(['from', 'to'] as const).map(key => <label key={key}>{labels[key]} (IST)<input type="datetime-local" step="0.001" value={localDateInput(draft[key])} onChange={event => setDraft({ ...draft, [key]: inputInstant(event.target.value) })} /></label>)}
      </div><div className="cu-bar"><button className="cu-primary" type="submit">Apply filters</button></div></form>}
      {active.length > 0 && <div className="rq-chips" aria-label="Active filters">{active.map(key => <button key={key} type="button" onClick={() => change(key, '')} aria-label={'Remove filter ' + labels[key]}><span className="cu-muted">{labels[key]}</span> <span className="cu-clip">{chipValue(key)}</span> <span aria-hidden="true">✕</span></button>)}
        <button type="button" className="cu-link" onClick={() => apply({ ...emptyFilters(), days: filters.days })}>Clear all</button></div>}
      <Notice error>{activity.error}</Notice>
      <InvestigationRegion loading={activity.loading}>{activity.data && <ActivityPanel data={activity.data} state={filters.state} choose={value => change('state', value)} />}</InvestigationRegion>
      <Notice error>{result.error}</Notice>
      <InvestigationRegion loading={result.loading}>{result.data && <>
        <div className="rq-list" aria-busy={result.loading}><Table paginate={false} label="Requests" headings={['Request', 'Outcome', 'Account', 'Tokens', 'Time taken']} empty={!rows.length}>{rows.map(row => {
          const id = text(row.id), tokens = ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'].reduce((sum, key) => sum + (Number(row[key]) || 0), 0);
          const direct = text(row.path).startsWith('/api/v1/');
          return <tr key={id} className={id === detail ? 'rq-open' : undefined} onClick={event => { if (!(event.target as HTMLElement).closest('button') && !getSelection()?.toString()) inspect(id); }}>
            <td><button className="cu-link rq-name" onClick={() => inspect(id)} aria-label={'Inspect request ' + id + ' from ' + text(row.name)}>{text(row.name)}</button><span className="cu-muted">{text(row.model)}<br />{date(row.started_at)}</span></td>
            <td><Outcome row={row} />{row.capture_status !== 'available' && <span className="cu-badge" title={captureMessages[String(row.capture_status)]}>Capture {text(row.capture_status)}</span>}</td>
            <td>{direct ? <>Paid API <span className="cu-badge">Direct API</span></> : accountName(row.upstream_account)}</td>
            <td>{row.usage_seen === false ? <span className="cu-muted">Not reported</span> : <Figure value={tokens} />}</td>
            <td>{duration(row.duration_ms)}<span className="rq-meter" aria-hidden="true"><i style={{ width: 100 * (Number(row.duration_ms) || 0) / slowest + '%' }} /></span></td></tr>;
        })}</Table></div>
        <div className="cu-bar"><button disabled={cursors.length === 1} onClick={() => setCursors(current => current.slice(0, -1))}>Previous</button><button disabled={!result.data.nextCursor} onClick={() => { if (result.data?.nextCursor) setCursors(current => [...current, result.data!.nextCursor!]); }}>Next</button><span className="cu-muted">Page {cursors.length} · {figure(rows.length)} requests · {date(window.from)} – {date(window.to)}</span></div>
      </>}</InvestigationRegion>
    </>}
    {detail && <RequestDetail id={detail} onClose={closeDetail} tab={tab} setTab={setTab}
      previous={at > 0 ? () => inspect(text(rows[at - 1].id), true) : undefined} next={at >= 0 && at < rows.length - 1 ? () => inspect(text(rows[at + 1].id), true) : undefined} />}
  </>;
}

function ActivityPanel({ data, state, choose }: { data: Activity; state: string; choose: (state: string) => void }) {
  const step = data.stepSeconds * 1000, from = Date.parse(data.from), to = Date.parse(data.to);
  const found = new Map(data.points.map(point => [Date.parse(point.time), point]));
  const times: number[] = [];
  for (let time = bucketStart(from, step); time < to; time += step) times.push(time);
  const line = (field: 'completed' | 'failed') => times.map(time => ({ time, value: found.get(time)?.[field] ?? 0 }));
  return <section className="cu-panel rq-activity" aria-label="Activity">
    <Strip items={[['Requests', <Figure value={data.requests} />], ['Failed', data.requests ? (100 * data.failed / data.requests).toFixed(1) + '%' : '—'],
      ['Average time', duration(data.averageDurationMs)], ['Tokens', <Figure value={data.tokens} />]]} />
    <div className="rq-outcomes" role="group" aria-label="Outcome">
      <button type="button" className="sm" aria-pressed={!state} onClick={() => choose('')}>All outcomes</button>
      {data.states.map(item => <button type="button" className="sm" key={item.value} aria-pressed={state === item.value} onClick={() => choose(state === item.value ? '' : item.value)}>{words(item.value)} <span>{figure(item.requests)}</span></button>)}
    </div>
    {data.requests > 0 && <Suspense fallback={<p>Loading trend…</p>}><TimeLines height={150} title="Requests over time" from={from} to={to} stepSeconds={data.stepSeconds}
      series={[{ name: 'Completed', color: '#3fb950', points: line('completed') }, { name: 'Failed', color: '#f85149', points: line('failed') }]} /></Suspense>}
  </section>;
}
function MemberUsage({ days }: { days: string }) {
  const analytics = useResource<{ rows: Row[] }>('/admin/analytics?days=' + days);
  return <Panel title="Usage by member and model"><p className="cu-muted">Gateway traffic over the last {days} days. Request filters and custom dates don’t apply here.</p><Notice error>{analytics.error}</Notice>{analytics.loading ? <Loading /> : analytics.data && <Table headings={['Member / model', 'State', 'Requests', 'Input', 'Output', 'Cache write', 'Cache read']} empty={!analytics.data.rows.length}>{analytics.data.rows.map((row, i) => <tr key={i}><td>{text(row.name)} / {text(row.model)}</td><td>{text(row.state)}</td>{['requests', 'input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'].map(key => <td key={key}>{figure(row[key])}</td>)}</tr>)}</Table>}</Panel>;
}
function GatewayAccess({ days, inspect }: { days: string; inspect: (id: string) => void }) {
  const access = useResource<Row[]>('/admin/access?days=' + days);
  return <Panel title="Gateway access"><p className="cu-muted">Latest 50 attempts in the last {days} days, including rejected ones. Request filters and custom dates don’t apply here. Rejected bodies are not captured.</p><Notice error>{access.error}</Notice>{access.loading ? <Loading /> : access.data && <Table headings={['Time', 'Request ID', 'Method / path', 'Status', 'Duration']} empty={!access.data.length}>{access.data.map((row, i) => <tr key={i}><td>{date(row.started_at)}</td><td>{row.request_id ? <button className="cu-link cu-mono" onClick={() => inspect(text(row.request_id))}>{text(row.request_id)}</button> : '—'}</td><td>{text(row.method)} {text(row.path)}</td><td>{text(row.status_code)}</td><td>{duration(row.duration_ms)}</td></tr>)}</Table>}</Panel>;
}
