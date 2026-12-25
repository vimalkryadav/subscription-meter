import { bucketStart } from '../shared/format.ts';
import { topFive } from '../shared/charts/lines.ts';

type Session = { lastRequestAt: string; category: string | null };
export const sessionLimit = 500;

export function sessionTrend(records: Session[], visible: Session[], days: number, to: number) {
  const stepSeconds = days === 1 ? 3600 : 86400;
  const step = stepSeconds * 1000;
  const from = to - days * 86400000;
  const first = bucketStart(from, step);
  // The server limits the newest records before local member, category and search filters.
  const capped = records.length >= sessionLimit;
  const oldest = capped ? Math.min(...records.map(row => Date.parse(row.lastRequestAt))) : from;
  const times = Array.from({ length: Math.ceil((to - first) / step) }, (_, i) => first + i * step);
  const byCategory = new Map<string, (number | null)[]>();
  for (const row of visible) {
    const time = Date.parse(row.lastRequestAt);
    if (!row.category || !(time >= from && time < to)) continue;
    const bucket = Math.floor((time - first) / step);
    const values = byCategory.get(row.category) ?? times.map(t => capped && t <= oldest ? null : 0);
    values[bucket] = (values[bucket] ?? 0) + 1;
    byCategory.set(row.category, values);
  }
  const series = topFive([...byCategory].map(([name, values]) => ({
    name, points: values.map((value, i) => ({ time: times[i], value })),
  })));
  return { series, from, to, stepSeconds, capped };
}
