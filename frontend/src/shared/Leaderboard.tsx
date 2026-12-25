import { bucketStart } from './format';
import { lazy, Suspense, useLayoutEffect, useRef, useState } from 'react';
import { ResponsiveTable, Segmented } from './design';
import { Figure } from './Figure';
import { Pagination, usePagination } from './Pagination';
import { palette } from './charts/palette';
import { DAY, movement, ranks, toggleSlot, track, type LeaderboardEntry, type Metric } from './ranking';

export type { LeaderboardEntry } from './ranking';
const TimeLines = lazy(() => import('./charts/TimeLines').then(({ TimeLines }) => ({ default: TimeLines })));
const medals = ['🥇', '🥈', '🥉'];

/** Slides rows to their new place when the ranking changes. */
function useReorder(order: string) {
  const rows = useRef(new Map<number, HTMLElement>()), tops = useRef(new Map<number, number>());
  useLayoutEffect(() => {
    const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const next = new Map<number, number>();
    for (const [id, row] of rows.current) {
      const top = row.offsetTop, last = tops.current.get(id);
      next.set(id, top);
      if (!still && last !== undefined && last !== top)
        row.animate([{ transform: `translateY(${last - top}px)` }, { transform: 'none' }], { duration: 350, easing: 'ease-out' });
    }
    tops.current = next;
  }, [order]);
  return (id: number) => (row: HTMLElement | null) => { if (row) rows.current.set(id, row); else rows.current.delete(id); };
}

export function Leaderboard({ entries }: { entries: LeaderboardEntry[] }) {
  const [metric, setMetric] = useState<Metric>('requests');
  const [running, setRunning] = useState(true);
  // Daily history is only sent to administrators, so only they can compare people over time.
  const compare = entries.length > 0 && entries.every((e) => e.daily);
  const today = bucketStart(Date.now(), DAY);
  const place = ranks(entries.map((e) => e[metric])), moved = movement(entries, metric, today);
  const order = entries.map((_, i) => i).sort((a, b) => entries[b][metric] - entries[a][metric] || a - b);
  const [slots, setSlots] = useState<(number | null)[]>(() => Array.from({ length: 6 }, (_, i) => (i < 5 ? (order[i] ?? null) : null)));
  const paging = usePagination(entries.length);
  const visible = order.slice(paging.start, paging.end);
  const row = useReorder(visible.join());
  const total = entries.reduce((sum, e) => sum + e[metric], 0);
  const share = (id: number) => (total ? ((100 * entries[id][metric]) / total).toFixed(1) + '%' : '—');
  const full = !slots.includes(null);
  const picked = slots.flatMap((id, slot) => (id === null || !entries[id] ? [] : [{ id, slot }]));
  const from = Math.min(today, ...entries.flatMap((e) => e.daily?.map((d) => d.day) ?? []));
  const unit = metric === 'requests' ? 'requests' : 'tokens';
  const toggle = (id: number) => setSlots((current) => toggleSlot(current, id));

  function next(id: number) {
    const ahead = order.filter((other) => entries[other][metric] > entries[id][metric]).at(-1);
    return ahead === undefined ? 'Leading' : <><Figure value={entries[ahead][metric] - entries[id][metric]} /> behind {entries[ahead].label}</>;
  }
  function change(id: number) {
    const by = moved[id];
    if (!by) return by === null ? null : <span className="cu-muted" title="Same place as 7 days ago">–</span>;
    return <span className={'lb-move ' + (by > 0 ? 'up' : 'down')} title={(by > 0 ? 'Up ' : 'Down ') + Math.abs(by) + ' since 7 days ago'}>
      {by > 0 ? '▲' : '▼'} <Figure value={Math.abs(by)} /><span className="sr-only"> {by > 0 ? 'up' : 'down'} since 7 days ago</span></span>;
  }
  if (!entries.length) return <p className="ux-state">No leaderboard activity yet.</p>;
  return <>
    <div className="ux-filters ux-ranking">
      <Segmented label="Rank by" value={metric} onChange={(value) => { setMetric(value); paging.setPage(0); }}
        values={[{ value: 'requests', label: 'Requests' }, { value: 'tokens', label: 'Tokens' }]} />
    </div>
    <ol className="lb-podium" aria-label="Top three">{order.slice(0, 3).map((id, i) => {
      const slot = slots.indexOf(id), body = <>
        <span className="lb-medal" aria-hidden="true">{medals[place[id] - 1] ?? place[id]}</span>
        <strong className="cu-clip" title={entries[id].label}>{entries[id].label}</strong>
        {entries[id].you && <span className="pill">You</span>}
        <span className="lb-score"><Figure value={entries[id][metric]} /> <small>{unit}</small></span>
        <span className="cu-muted">{share(id)} of the team {!!moved[id] && change(id)}</span>
      </>;
      return <li key={id} className={i === 0 ? 'first' : undefined}>{compare
        ? <button type="button" aria-pressed={slot >= 0} disabled={slot < 0 && full} onClick={() => toggle(id)} style={slot >= 0 ? { borderColor: palette[slot] } : undefined}>{body}</button>
        : <div>{body}</div>}</li>;
    })}</ol>
    {compare && <section className="lb-race cu-panel">
      <div className="cu-bar"><h3>{running ? 'The race so far' : 'Day by day'}</h3>
        <Segmented label="Chart" value={running ? 'running' : 'daily'} onChange={(value) => setRunning(value === 'running')}
          values={[{ value: 'running', label: 'Running total' }, { value: 'daily', label: 'Per day' }]} />
        <span className="cu-muted">{full ? 'Six people compared. Remove one to add another.' : 'Select people above or below to compare up to six.'}</span></div>
      {picked.length ? <Suspense fallback={<p>Loading trend…</p>}><TimeLines title={(running ? 'Running total of ' : 'Daily ') + unit} from={from} to={today + DAY} stepSeconds={86400}
        series={picked.map(({ id, slot }) => ({ name: entries[id].label, color: palette[slot], points: track(entries[id].daily!, metric, from, today, running) }))} /></Suspense>
        : <p className="ux-state">Select someone to see their line.</p>}
    </section>}
    <div className="ux-table" tabIndex={0} role="region" aria-label="Leaderboard results"><ResponsiveTable>
      <thead><tr><th scope="col">Rank</th><th scope="col">User</th>
        <th scope="col" aria-sort={metric === 'requests' ? 'descending' : 'none'}>Requests</th>
        <th scope="col" aria-sort={metric === 'tokens' ? 'descending' : 'none'}>Observed tokens</th>
        <th scope="col">Team share</th><th scope="col">To next place</th>{compare && <th scope="col">Compare</th>}</tr></thead>
      <tbody>{visible.map((id) => {
        const entry = entries[id], slot = slots.indexOf(id);
        return <tr key={id} ref={row(id)} className={entry.you ? 'ux-you' : undefined}>
          <td><span className="lb-rank">{medals[place[id] - 1] ?? place[id]}{place[id] <= 3 && <span className="sr-only">{place[id]}</span>}</span> {change(id)}</td>
          <th scope="row">{entry.label}{entry.you && ' (You)'}</th>
          <td><Figure value={entry.requests} /></td><td><Figure value={entry.tokens} /></td>
          <td>{share(id)}</td><td className="cu-muted">{next(id)}</td>
          {compare && <td><button type="button" className="sm" aria-pressed={slot >= 0} disabled={slot < 0 && full} aria-label={'Compare ' + entry.label} onClick={() => toggle(id)}>
            <i className="lb-dot" style={slot >= 0 ? { background: palette[slot] } : undefined} />{slot >= 0 ? 'On chart' : 'Add'}</button></td>}
        </tr>;
      })}</tbody></ResponsiveTable></div>
    <Pagination total={entries.length} paging={paging} label="Leaderboard" />
  </>;
}
