import test from 'node:test';
import assert from 'node:assert/strict';
import { DAY, movement, ranks, toggleSlot, track } from '../src/shared/ranking.ts';

test('ties share a rank and movement compares with a week ago', () => {
  assert.deepEqual(ranks([5, 9, 5, 1]), [2, 1, 2, 4]);
  const today = 100 * DAY, day = (n, requests) => ({ day: today - n * DAY, requests, tokens: 0 });
  const entries = [
    { label: 'A', requests: 30, tokens: 0, you: false, daily: [day(20, 5), day(1, 25)] },
    { label: 'B', requests: 20, tokens: 0, you: false, daily: [day(20, 20)] },
    { label: 'New', requests: 1, tokens: 0, you: false, daily: [day(0, 1)] },
  ];
  assert.deepEqual(movement(entries, 'requests', today), [1, -1, null]);
  assert.deepEqual(movement(entries.map(({ daily, ...e }) => e), 'requests', today), [null, null, null]);
});
test('tracks fill quiet days and end on the total', () => {
  const daily = [{ day: 0, requests: 2, tokens: 0 }, { day: 2 * DAY, requests: 3, tokens: 0 }];
  assert.deepEqual(track(daily, 'requests', 0, 3 * DAY, false).map((p) => p.value), [2, 0, 3, 0]);
  assert.deepEqual(track(daily, 'requests', 0, 3 * DAY, true).map((p) => p.value), [2, 2, 5, 5]);
});
test('comparing keeps each colour slot and stops at six', () => {
  let slots = [4, 1, null, null, null, null];
  slots = toggleSlot(slots, 7);
  assert.deepEqual(slots, [4, 1, 7, null, null, null]);
  slots = toggleSlot(slots, 1);
  assert.deepEqual(slots, [4, null, 7, null, null, null]);
  assert.deepEqual(toggleSlot([1, 2, 3, 4, 5, 6], 9), [1, 2, 3, 4, 5, 6]);
});
