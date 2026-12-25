import { bucketStart } from '../shared/format.ts';
import { useMemo, useState } from 'react';
import { istTime } from '../shared/charts/lines';
import { Chart } from './Charts';
import InvestigationRegion from './InvestigationRegion';
import { figure, duration, Heading, Notice, Panel, Segments, Table, text, useResource } from './ui';
import type { Row } from './ui';
import { openRequestScope } from './search';
import { Meter } from './parts';
import { Figure } from '../shared/Figure';
import './investigation.css';
interface MetricsReport { from: string; to: string; stepSeconds: number; summary: Record<string, number | null>; traffic: Row[]; timings: Row[]; topMembers: Row[]; topModels: Row[]; errors: Row[] }
export default function Metrics() {
  const [hours, setHours] = useState(24), [percentile, setPercentile] = useState('p95');
  const [view, setView] = useState('requests'), [phase, setPhase] = useState('duration_');
  const resource = useResource<MetricsReport>('/admin/metrics?hours=' + hours), report = resource.data;
  const summary = report?.summary;
  const from = report ? Date.parse(report.from) : 0;
  const to = report ? Date.parse(report.to) : 0;
  const traffic = useMemo(() => {
    const points: Row[] = [];
    if (report?.summary.requests) {
      const buckets = new Map(report.traffic.map(point => [Number(point.bucket) * 1000, point]));
      const step = report.stepSeconds * 1000;
      for (let time = bucketStart(from, step); time < to; time += step) points.push({ time, ...(buckets.get(time) || { requests: 0, tokens: 0, failed: 0 }) });
    }
    return points;
  }, [report, from, to]);
  const timingSeries = useMemo(() => {
    const grouped = new Map<string, Row[]>();
    report?.timings.forEach(row => { const model = String(row.model); const points = grouped.get(model) || []; points.push(row); grouped.set(model, points); });
    // TODO(stage 2): add daily member/model counts. Timing percentiles cannot be combined into Other.
    const order = new Map(report?.topModels.map((row,i)=>[String(row.label),i]));
    return [...grouped].sort(([a],[b])=>(order.get(a)??Infinity)-(order.get(b)??Infinity)).slice(0,6);
  }, [report]);
  const range = { from, to, stepSeconds: report?.stepSeconds ?? 60 };
  const line = (field: string, name: string, color?: string) => ({ name, color, points: traffic.map(point => ({ time: Number(point.time), value: Number(point[field]) })) });
  const timing = (prefix: string) => timingSeries.map(([model, rows]) => ({ name: model, points: rows.map(row => ({ time: Number(row.bucket) * 1000, value: row[prefix + percentile] == null ? null : Number(row[prefix + percentile]) })) }));
  const part = (value: unknown) => summary?.requests ? 100 * Number(value) / Number(summary.requests) : 0;
  const tiles = summary ? [
    ['requests', 'Requests', <Figure value={Number(summary.requests)} />, <>{figure(summary.completed)} complete · {figure(summary.pending)} pending</>],
    ['tokens', 'Tokens', <Figure value={Number(summary.tokens)} />, 'Input, output and cache'],
    ['failed', 'Failed', summary.requests ? part(summary.failed).toFixed(1) + '%' : '—', <>{figure(summary.failed)} requests</>],
    ['duration', 'Response time', duration(summary['duration_' + percentile]), percentile + ' of all requests'],
  ] as const : [];
  return <><Heading title="Metrics" subtitle="Traffic, failures and response times. Select a number to see it over time."><button onClick={resource.refresh} disabled={resource.loading}>Refresh metrics</button></Heading>
    <div className="cu-toolbar"><Segments label="Metrics time window" values={[{ value: 1, label: '1 h' }, { value: 6, label: '6 h' }, { value: 24, label: '24 h' }, { value: 168, label: '7 d' }]} value={hours} onChange={setHours} /><span className="cu-muted" aria-live="polite">{!resource.loading && report ? 'Updated ' + istTime(to) + ' IST · ' + report.stepSeconds / 60 + ' min intervals' : ''}</span></div>
    <Notice error>{resource.error}</Notice>
    <InvestigationRegion loading={resource.loading}>{report && summary && <>
      {!summary.requests && <Notice>No recorded requests in this window. Usage appears after requests are sent through the gateway. {hours !== 168 && <button onClick={() => setHours(168)}>View last 7 days</button>}</Notice>}
      <div className="cu-tiles" role="group" aria-label="Metric">{tiles.map(([id, name, value, note]) => <button type="button" key={id} aria-pressed={view === id} onClick={() => setView(id)}><span>{name}</span><strong>{value}</strong><small>{note}</small></button>)}</div>
      {view === 'duration' ? <>
        <div className="cu-toolbar"><Segments label="Timing" value={phase} onChange={setPhase} values={[{ value: 'duration_', label: 'Whole response' }, { value: 'first_byte_', label: 'First byte' }]} /><Segments label="Timing percentile" values={['p50', 'p95', 'p99'].map(value => ({ value, label: value }))} value={percentile} onChange={setPercentile} /></div>
        <Chart title={(phase === 'duration_' ? 'Response time' : 'First response byte') + ' by model · ' + percentile} {...range} format={duration} axisFormat={duration} series={timing(phase)} />
        <p className="cu-muted">Up to six busiest models. First byte is the first response data received, not the first generated token. Gaps mean no samples.</p></>
        : view === 'failed' ? <Chart title="Failed or incomplete requests per interval" {...range} series={[line('failed', 'Failed or incomplete', '#f85149')]} />
        : <Chart title={(view === 'tokens' ? 'Tokens' : 'Requests') + ' per interval'} {...range} series={[line(view, view === 'tokens' ? 'Tokens' : 'Requests')]} />}
      <div className="cu-grid cu-halves">{(['topMembers', 'topModels'] as const).map(key => {
        const most = Math.max(1, ...report[key].map(row => Number(row.requests)));
        return <Panel key={key} title={key === 'topMembers' ? 'Top members' : 'Top models'}><Table headings={[key === 'topMembers' ? 'Member' : 'Model', 'Requests', 'Tokens']} empty={!report[key].length}>{report[key].map((row, index) => <tr key={index}><td><button className="cu-link" onClick={() => openRequestScope(key === 'topMembers' ? { memberId: text(row.id) } : { model: text(row.label) }, report.from, report.to)}>{text(row.label)}</button></td><td><span className="cu-share"><Meter percent={100 * Number(row.requests) / most} />{figure(row.requests)}</span></td><td><Figure value={Number(row.tokens)} /></td></tr>)}</Table></Panel>; })}
        <Panel title="Failures by outcome"><Table headings={['Outcome', 'HTTP status', 'Requests']} empty={!report.errors.length}>{report.errors.map((row, index) => <tr key={index}><td><button className="cu-link" onClick={() => openRequestScope({ state: text(row.state), status: /^\d+$/.test(text(row.code)) ? text(row.code) : '' }, report.from, report.to)}>{text(row.state).replaceAll('_', ' ')}</button></td><td>{text(row.code)}</td><td>{figure(row.requests)}</td></tr>)}</Table></Panel>
        <Panel title="Record coverage"><dl className="cu-cover">{([['Usage reported by the provider', summary.usage_observed], ['Captures cut short', summary.truncated], ['No capture stored', summary.metadata_only]] as const).map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{figure(value)} of {figure(summary.requests)}</dd><Meter percent={part(value)} /></div>)}</dl><p className="cu-muted">Missing usage is not zero use. Token totals can be partial for interrupted responses.</p></Panel></div>
    </>}</InvestigationRegion></>;
}
