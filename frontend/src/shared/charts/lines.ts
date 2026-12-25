import { indiaTime } from '../format.ts';

export type Series = { name: string; color?: string; points: { time: number; value: number | null }[] };

// For additive counts only. Percentiles cannot be summed across models.
export function topFive(series: Series[]): Series[] {
  const ranked = series
    .map((s) => ({ s, total: s.points.reduce((sum, p) => sum + (p.value ?? 0), 0) }))
    .sort((a, b) => b.total - a.total)
    .map(({ s }) => s);
  if (ranked.length <= 5) return ranked;
  const other = new Map<number, number | null>();
  for (const s of ranked.slice(5))
    for (const { time, value } of s.points) {
      if (value !== null) other.set(time, (other.get(time) ?? 0) + value);
      else if (!other.has(time)) other.set(time, null);
    }
  return [
    ...ranked.slice(0, 5),
    { name: 'Other', points: [...other].sort(([a], [b]) => a - b).map(([time, value]) => ({ time, value })) },
  ];
}

export function toggle(hidden: number[], index: number, count: number) {
  if (hidden.includes(index)) return hidden.filter((i) => i !== index);
  return hidden.length >= count - 1 ? hidden : [...hidden, index];
}

export function tooltipValue(value: unknown, format: (v: number) => string = (v) => v.toLocaleString()) {
  return typeof value === 'number' && Number.isFinite(value) ? format(value) : 'No sample';
}

export function tooltipMode(pointer: string, inside: boolean) {
  return {
    trigger: pointer === 'touch' ? ('click' as const) : ('hover' as const),
    active: inside ? undefined : false,
  };
}

export function lineRows(series: Series[], stepSeconds: number) {
  const maps = series.map(
    (s) => new Map(s.points.map((p) => [p.time, Number.isFinite(p.value) ? p.value : null])),
  );
  const times = [...new Set(maps.flatMap((m) => [...m.keys()]))].sort((a, b) => a - b);
  // Break paths across intervals missing from every series as well as explicit nulls.
  return times.flatMap((time, i) => {
    const row = { time, values: maps.map((m) => m.get(time) ?? null) };
    return stepSeconds > 0 && time - times[i - 1] > stepSeconds * 1500
      ? [{ time: times[i - 1] + stepSeconds * 1000, values: maps.map(() => null) }, row]
      : [row];
  });
}

export type LineRow = { time: number; end: number; values: (number | null)[] };

// Keep source buckets intact. Only their covered time range is clipped.
export function intervalRows(series: Series[], stepSeconds: number, from: number, to: number): LineRow[] {
  const step = stepSeconds * 1000;
  return lineRows(series, stepSeconds)
    .filter(({ time }) => time < to && time + step > from)
    .map(({ time, values }) => ({ time: Math.max(time, from), end: Math.min(time + step, to), values }));
}

export function isolated(rows: LineRow[], index: number, series: number) {
  return rows[index]?.values[series] != null &&
    rows[index - 1]?.values[series] == null && rows[index + 1]?.values[series] == null;
}

export function istTime(time: number) {
  const iso = indiaTime(time);
  return iso.slice(0, 10) + ' ' + iso.slice(11, time % 1000 ? 23 : time % 60000 ? 19 : 16);
}

export function intervalLabel({ time, end }: LineRow, stepSeconds: number) {
  const partial = end - time < stepSeconds * 1000;
  const start = istTime(time);
  if (!partial && stepSeconds === 86400) return start.slice(0, 10) + ' IST';
  const stop = istTime(end);
  const sameDay = start.slice(0, 10) === stop.slice(0, 10);
  return start + ' – ' + (sameDay ? stop.slice(11) : stop) + ' IST' + (partial ? ' (partial)' : '');
}

export function axisTime(time: number, stepSeconds: number, span: number) {
  const label = istTime(time);
  if (stepSeconds >= 86400) return label.slice(5, 10) + ' IST';
  return label.slice(span >= 86400000 ? 5 : 11) + ' IST';
}
