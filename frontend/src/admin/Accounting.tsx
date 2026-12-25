import { bucketStart } from '../shared/format.ts';
import { useState } from 'react';
import { figure, date, Heading, money, Notice, Panel, providers, Segments, Select, Table, text, useResource } from './ui';
import type { Row } from './ui';
import { Meter, Strip } from './parts';
import { Chart } from './Charts';
import { topFive } from '../shared/charts/lines';
import { Figure } from '../shared/Figure';
import { openRequestScope } from './search';
import InvestigationRegion from './InvestigationRegion';
import './investigation.css';

type Measure = 'knownValueUsd' | 'reportedTokens' | 'requests';
interface Report { from: string; to: string; generatedAt: string; stepSeconds: number; summary: Row; members: Row[]; categories: Row[]; timeline: Row[]; notes: string[] }
const measures = [{ value: 'knownValueUsd', label: 'Value' }, { value: 'reportedTokens', label: 'Tokens' }, { value: 'requests', label: 'Requests' }] as const;
const dollars = (value: number) => money(value);

/** Value & categories: what the work would have cost at API prices, by member and kind of work. */
export default function Accounting() {
  const [provider, setProvider] = useState(''), [days, setDays] = useState('7'), [member, setMember] = useState(''), [measure, setMeasure] = useState<Measure>('knownValueUsd');
  const resource = useResource<Report>('/admin/accounting?' + new URLSearchParams({ days, provider, memberId: member }));
  const people = useResource<Row[]>('/admin/members');
  const report = resource.data, summary = report?.summary;
  const number = (row: Row, field: string = measure) => Number(row[field]) || 0;
  const show = (value: number) => measure === 'knownValueUsd' ? money(value) : <Figure value={value} />;
  const ranked = (rows: Row[]) => [...rows].sort((a, b) => number(b) - number(a));
  function lines({ from, to, stepSeconds, timeline }: Report) {
    const step = stepSeconds * 1000, times: number[] = [], found = new Map(timeline.map(row => [text(row.category) + '/' + Number(row.bucket) * 1000, number(row)]));
    for (let time = bucketStart(Date.parse(from), step); time < Date.parse(to); time += step) times.push(time);
    return topFive([...new Set(timeline.map(row => text(row.category)))].map(name => ({ name, points: times.map(time => ({ time, value: found.get(name + '/' + time) ?? 0 })) })));
  }
  function table(title: string, rows: Row[], name: (row: Row) => string, open: (row: Row) => void, note: string) {
    const total = rows.reduce((sum, row) => sum + number(row), 0);
    return <Panel title={title}><Table label={title} headings={[title === 'By member' ? 'Member' : 'Category', 'Share', measures.find(m => m.value === measure)!.label, 'Requests']} empty={!rows.length}>{ranked(rows).map(row => {
      const share = total ? 100 * number(row) / total : 0;
      return <tr key={name(row)}><td><button className="cu-link" onClick={() => open(row)}>{name(row)}</button></td><td><span className="cu-share"><Meter percent={share} />{share.toFixed(1)}%</span></td><td>{show(number(row))}</td><td>{figure(row.requests)}</td></tr>;
    })}</Table><p className="cu-muted">{note}</p></Panel>;
  }
  return <><Heading title="Value & categories" subtitle="What this work would have cost at API prices, and what kind of work it was."><button disabled={resource.loading} onClick={resource.refresh}>Refresh</button></Heading>
    <div className="cu-toolbar"><Segments label="Report window" value={days} onChange={setDays} values={[{ value: '1', label: '24 h' }, { value: '7', label: '7 d' }, { value: '30', label: '30 d' }, { value: '90', label: '90 d' }]} />
      <Select label="Member" value={member} onChange={setMember} items={[{ value: '', label: 'All members' }, ...(people.data ?? []).map(row => ({ value: text(row.id), label: text(row.name) }))]} />
      <Select label="Provider" value={provider} onChange={setProvider} items={providers} /></div>
    <Notice error>{resource.error}</Notice>
    <InvestigationRegion loading={resource.loading}>{report && summary && <>
      <section className="cu-panel"><Strip items={[['Value at API prices', money(summary.knownValueUsd), 'Not your subscription bill'], ['Requests', <Figure value={Number(summary.requestCount)} />, <>{figure(summary.usageComplete)} with complete usage</>],
        ['Priced', figure(summary.pricedRequests), <>{figure(summary.partiallyPricedRequests)} partly · {figure(summary.unpricedRequests)} not priced</>], ['Members', figure(report.members.length)]]} /></section>
      <div className="cu-toolbar"><Segments label="Compare by" value={measure} onChange={setMeasure} values={[...measures]} /></div>
      <Chart title={measures.find(m => m.value === measure)!.label + ' by category per ' + (report.stepSeconds === 3600 ? 'hour' : 'day')} series={lines(report)} from={Date.parse(report.from)} to={Date.parse(report.to)} stepSeconds={report.stepSeconds} {...(measure === 'knownValueUsd' ? { format: dollars, axisFormat: dollars } : {})} />
      <div className="cu-grid cu-halves">
        {table('By member', report.members, row => text(row.name), row => openRequestScope({ memberId: text(row.memberId), provider }, report.from, report.to), 'Shares compare the people shown. They are not percentages of a subscription limit.')}
        {table('By category', report.categories, row => text(row.category), row => openRequestScope({ category: text(row.category), provider, memberId: member }, report.from, report.to), 'A local rule suggests each category from the request; it does not measure productivity.')}
      </div>
      <details><summary>How value is estimated</summary><ul className="cu-muted">{report.notes.map((note, i) => <li key={i}>{note}</li>)}<li>Updated {date(report.generatedAt)}.</li></ul></details>
    </>}</InvestigationRegion>
  </>;
}
