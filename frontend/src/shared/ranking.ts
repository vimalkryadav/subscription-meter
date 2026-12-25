export type Metric = 'requests' | 'tokens';
export interface Daily { day: number; requests: number; tokens: number }
export interface LeaderboardEntry { label: string; requests: number; tokens: number; you: boolean; daily?: Daily[] }
export const DAY = 86_400_000;

/** Equal totals share a rank. */
export function ranks(values: number[]): number[] {
  return values.map((value) => 1 + values.filter((other) => other > value).length);
}
/** Places gained (positive) or lost since the end of `days` days ago; null when it can't be known. */
export function movement(entries: LeaderboardEntry[], metric: Metric, today: number, days = 7): (number | null)[] {
  if (entries.some((e) => !e.daily)) return entries.map(() => null);
  const cutoff = today - days * DAY;
  const before = entries.map((e) => e.daily!.reduce((sum, d) => sum + (d.day <= cutoff ? d[metric] : 0), 0));
  const then = ranks(before), now = ranks(entries.map((e) => e[metric]));
  return entries.map((_, i) => (before[i] ? then[i] - now[i] : null));
}
/** One point per India day, filling quiet days, as daily counts or a running total. */
export function track(daily: Daily[], metric: Metric, from: number, today: number, running: boolean) {
  const byDay = new Map(daily.map((d) => [d.day, d[metric]]));
  const points: { time: number; value: number }[] = [];
  for (let time = from, sum = 0; time <= today; time += DAY) {
    const value = byDay.get(time) ?? 0;
    sum += value;
    points.push({ time, value: running ? sum : value });
  }
  return points;
}
/** Six fixed colour slots: a person keeps their colour while others come and go. */
export function toggleSlot(slots: (number | null)[], id: number): (number | null)[] {
  const at = slots.indexOf(id);
  if (at >= 0) return slots.map((s, i) => (i === at ? null : s));
  const free = slots.indexOf(null);
  return free < 0 ? slots : slots.map((s, i) => (i === free ? id : s));
}
