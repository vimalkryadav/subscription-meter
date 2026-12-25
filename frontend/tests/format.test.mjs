import test from 'node:test';
import assert from 'node:assert/strict';
import { date } from '../src/admin/format.ts';
import { inputInstant, localDateInput } from '../src/admin/search.ts';
import { sessionTrend } from '../src/admin/sessionTrend.ts';
import { intervalLabel } from '../src/shared/charts/lines.ts';

test('India midnight and filter milliseconds are independent of the browser timezone', () => {
  const instant = '2025-01-01T18:30:00.123Z';
  assert.match(date(instant), /2 Jan 2025.*12:00:00\s*am IST/i);
  assert.equal(localDateInput(instant), '2025-01-02T00:00:00.123');
  assert.equal(inputInstant(localDateInput(instant)), instant);
  assert.equal(inputInstant('2025-01-02T00:00'), '2025-01-01T18:30:00.000Z');
  assert.equal(inputInstant(''), '');
  assert.equal(localDateInput(''), '');
});

test('session days change at 18:30 UTC and fill quiet India days', () => {
  const midnight = Date.parse('2025-01-01T18:30Z');
  const rows = [midnight - 1, midnight].map(time => ({ lastRequestAt: new Date(time).toISOString(), category: 'Code' }));
  const trend = sessionTrend(rows, rows, 7, midnight + 2 * 86400000);
  const points = trend.series[0].points.slice(-3);
  assert.deepEqual(points.map(p => p.value), [1, 1, 0]);
  assert.equal(points[1].time, midnight);
  assert.equal(intervalLabel({ time: midnight, end: points[2].time }, 86400), '2025-01-02 IST');
});
