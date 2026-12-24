import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scale, projection } from '../src/shared/charts/math.ts';

import { topFive, toggle, tooltipValue, tooltipMode, lineRows, displayRows } from '../src/shared/charts/lines.ts';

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

test('phone display sums quarter hours into hours and leaves full-resolution rows intact', () => {
  const rows = Array.from({ length: 96 }, (_, i) => ({ time: i * 900000, values: [i, 1] }));
  const day = 86400000;
  const data = displayRows(rows, 900, 328, 'sum', day);
  assert.equal(data.length, 24);
  assert.deepEqual(data[0], { time: 0, end: 3600000, values: [6, 4] });
  assert.deepEqual(data.at(-1), { time: 23 * 3600000, end: day, values: [374, 4] });
  assert.equal(rows.length, 96);
  assert.deepEqual(rows[0], { time: 0, values: [0, 1] });
  assert.equal(displayRows(rows, 900, 576, 'sum', day), rows);
});

test('display aggregation skips missing samples, preserves gaps and clips partial intervals', () => {
  const rows = [0, 1, 3, 8, 9].map((i) => ({ time: i * 900000, values: [i === 1 ? null : i, null] }));
  const bucket = (mode) => displayRows(rows, 900, 18, mode, 8200000);
  assert.deepEqual(bucket('mean'), [
    { time: 0, end: 3600000, values: [1.5, null] },
    { time: 3600000, end: 7200000, values: [null, null] },
    { time: 7200000, end: 8200000, values: [8.5, null] },
  ]);
  assert.deepEqual(bucket('max')[0].values, [3, null]);
  assert.deepEqual(bucket('sum')[0].values, [3, null]);
});
