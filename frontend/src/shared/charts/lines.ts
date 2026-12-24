export type Series = { name: string; points: { time: number; value: number | null }[] };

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

export type Aggregation = 'sum' | 'mean' | 'max';
export type LineRow = { time: number; end?: number; values: (number | null)[] };

export function displayRows(
  rows: LineRow[],
  stepSeconds: number,
  plotWidth: number,
  aggregation: Aggregation,
  to: number,
): LineRow[] {
  const capacity = Math.max(2, Math.floor(plotWidth / 6));
  if (plotWidth <= 0 || rows.length <= capacity || stepSeconds <= 0) return rows;

  // Prefer familiar intervals, in particular whole hours for dense quarter-hour samples.
  const minimum = Math.ceil(rows.length / capacity) * stepSeconds;
  const intervals = [5, 10, 15, 30, 60, 120, 300, 600, 900, 3600, 7200, 10800, 21600, 43200, 86400, 604800];
  const seconds = intervals.find((s) => s >= minimum && s <= minimum * 2 && s % stepSeconds === 0) ?? minimum;
  const span = seconds * 1000;
  const start = rows[0].time;
  const groups = new Map<number, LineRow[]>();
  for (const row of rows) {
    const time = start + Math.floor((row.time - start) / span) * span;
    const group = groups.get(time);
    if (group) group.push(row);
    else groups.set(time, [row]);
  }
  const result: LineRow[] = [];
  for (const [time, group] of groups) {
    const previous = result.at(-1);
    if (previous && time > previous.time + span) {
      result.push({ time: previous.time + span, end: time, values: previous.values.map(() => null) });
    }
    const values = group[0].values.map((_, i) => {
      const samples = group.map((r) => r.values[i]).filter((v) => v !== null);
      if (!samples.length) return null;
      if (aggregation === 'max') return Math.max(...samples);
      const sum = samples.reduce((total, v) => total + v, 0);
      return aggregation === 'mean' ? sum / samples.length : sum;
    });
    const end = Math.min(time + span, to);
    result.push({ time, end, values });
  }
  return result;
}
