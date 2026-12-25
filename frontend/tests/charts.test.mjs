import { sessionTrend } from '../src/admin/sessionTrend.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scale, projection } from '../src/shared/charts/math.ts';

import { topFive, toggle, tooltipValue, tooltipMode, lineRows, intervalRows, isolated, intervalLabel, axisTime } from '../src/shared/charts/lines.ts';

test('scale supports inverted ranges, clamping and a lone sample', () => {
  const y = scale(2, 6, 100, 0);
  assert.deepEqual([1, 2, 3, 6, 8].map(y), [100, 100, 75, 0, 0]);
  assert.equal(scale(4, 4, 2, 12)(4), 7);
});
test('spend marker stops at cap while the estimate can exceed it', () => {
  assert.deepEqual(projection(60, 100, 0.5), { used: 0.6, projected: 120, marker: 1 });
  assert.deepEqual(projection(0, 0, 0), { used: 0, projected: null, marker: null });
  assert.deepEqual(projection(10, 0, 2), { used: 1, projected: 10, marker: 1 });
  assert.equal(projection(10, 100, 0.5).marker, 0.2);
});

test('rank counts across the window and fold only the tail by timestamp', () => {
  const series = [1, 2, 3, 4, 5, 6, 7].map((value) => ({
    name: String(value),
    points: [{ time: 10, value }],
  }));
  series[0].points.push({ time: 20, value: 0 }, { time: 30, value: null });
  const ranked = topFive(series);
  assert.deepEqual(
    ranked.map((s) => s.name),
    ['7', '6', '5', '4', '3', 'Other'],
  );
  assert.deepEqual(ranked.at(-1).points, [
    { time: 10, value: 3 },
    { time: 20, value: 0 },
    { time: 30, value: null },
  ]);
  assert.equal(topFive(series.slice(0, 5)).length, 5);
  assert.equal(series[0].name, '1');
});
test('legend can restore a hidden series but never hide the last one', () => {
  assert.deepEqual(toggle([], 0, 1), []);
  const hidden = toggle([], 1, 2);
  assert.deepEqual(hidden, [1]);
  assert.deepEqual(toggle(hidden, 0, 2), [1]);
  assert.deepEqual(toggle(hidden, 1, 2), []);
});
test('tooltip preserves zero and caller units, marks missing values and breaks gaps', () => {
  assert.equal(
    tooltipValue(0, (v) => v + ' ms'),
    '0 ms',
  );
  assert.equal(tooltipValue(12345), (12345).toLocaleString());
  for (const value of [null, undefined, NaN, Infinity]) assert.equal(tooltipValue(value), 'No sample');
  assert.deepEqual(
    lineRows(
      [
        {
          points: [
            { time: 0, value: 2 },
            { time: 3000, value: 0 },
          ],
        },
      ],
      1,
    ).map((r) => r.values),
    [[2], [null], [0]],
  );
});
test('tap uses click selection, outside tap dismisses, new tap and mouse restore inspection', () => {
  assert.deepEqual(tooltipMode('touch', true), { trigger: 'click', active: undefined });
  assert.equal(tooltipMode('touch', false).active, false);
  assert.equal(tooltipMode('touch', true).active, undefined);
  assert.deepEqual(tooltipMode('mouse', true), { trigger: 'hover', active: undefined });
});

test('dense counts and percentiles keep each source interval, including partial edges', () => {
  const step = 900000;
  const series = ['requests', 'p95'].map((name, j) => ({
    name, points: Array.from({ length: 98 }, (_, i) => ({ time: i * step, value: j ? (i % 2 ? 900 : 20) : i })),
  }));
  const rows = intervalRows(series, 900, 12345, 96 * step + 12345);
  assert.equal(rows.length, 97);
  assert.deepEqual(rows[0], { time: 12345, end: step, values: [0, 20] });
  assert.deepEqual(rows[1], { time: step, end: 2 * step, values: [1, 900] });
  assert.deepEqual(rows.at(-1), { time: 96 * step, end: 96 * step + 12345, values: [96, 20] });
  assert.equal(intervalLabel(rows[0], 900), '1970-01-01 05:30:12.345 – 05:45 IST (partial)');
  assert.equal(intervalLabel(rows[95], 900), '1970-01-02 05:15 – 05:30 IST');
  assert.equal(axisTime(step, 900, 86400000), '01-01 05:45 IST');
  assert.equal(axisTime(0, 86400, 7 * 86400000), '01-01 IST');
});

test('markers are per series, including zero, lone points and both sides of missing intervals', () => {
  const series = [[0, null, 2, 3], [1, 2, null, 0]].map(values => ({
    points: values.map((value, i) => ({ time: [0, 1000, 2000, 5000][i], value })),
  }));
  const rows = intervalRows(series, 1, 0, 6000);
  assert.deepEqual(rows.map(r => r.time), [0, 1000, 2000, 3000, 5000]);
  assert.deepEqual(rows.map((_, i) => isolated(rows, i, 0)), [true, false, true, false, true]);
  assert.deepEqual(rows.map((_, i) => isolated(rows, i, 1)), [false, false, false, false, true]);
  assert.equal(isolated(rows.slice(0, 1), 0, 0), true);
});

test('session cap precedes filtering and leaves unavailable buckets blank', () => {
  const hour = 3600000;
  const session = time => ({ category: 'Code', lastRequestAt: new Date(time).toISOString() });
  const records = [...Array(499).fill(session(24 * hour)), session(22 * hour + 1)];
  const to = 24.5 * hour;
  const trend = sessionTrend(records, [records[0]], 1, to);
  assert.equal(trend.capped, true);
  assert.deepEqual(trend.series[0].points.slice(-4).map(p => p.value), [null, null, 0, 1]);
  const rows = intervalRows(trend.series, trend.stepSeconds, trend.from, trend.to);
  assert.equal(intervalLabel(rows.at(-1), 3600), '1970-01-02 05:30 – 06:00 IST (partial)');
  assert.equal(sessionTrend(records, records, 1, to).series[0].points[22].value, 1);
  assert.equal(sessionTrend(records.slice(1), [records[0]], 1, to).series[0].points[0].value, 0);
  const daily = sessionTrend(records, records, 7, to);
  assert.equal(daily.stepSeconds, 86400);
  assert.deepEqual(daily.series[0].points.slice(-3).map(p => p.value), [null, null, 500]);
});
