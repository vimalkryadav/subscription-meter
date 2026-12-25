const timeZone = 'Asia/Kolkata';
const offsetMs = 330 * 60_000;
const timestamp = new Intl.DateTimeFormat('en-IN', { timeZone, dateStyle: 'medium', timeStyle: 'medium' });
const reset = new Intl.DateTimeFormat('en-IN', {
  timeZone, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
});

export function date(value: unknown): string {
  if (value == null || value === '') return '—';
  const parsed = typeof value === 'number' ? new Date(value).getTime() : Date.parse(String(value));
  return Number.isFinite(parsed) ? timestamp.format(parsed) + ' IST' : '—';
}

export const resetTime = (iso: string) => reset.format(Date.parse(iso)) + ' IST';

// India has a fixed offset. Shift only the wall-clock representation, never the API instant.
export const indiaTime = (time: number) => new Date(time + offsetMs).toISOString().slice(0, -1);
export const localDateInput = (iso: string) => iso ? indiaTime(Date.parse(iso)) : '';
export const inputInstant = (value: string) => value ? new Date(value + '+05:30').toISOString() : '';

export function bucketStart(time: number, stepMs: number) {
  const offset = stepMs === 86_400_000 ? offsetMs : 0;
  return Math.floor((time + offset) / stepMs) * stepMs - offset;
}
