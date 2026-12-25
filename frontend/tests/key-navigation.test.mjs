import test from 'node:test';
import assert from 'node:assert/strict';
import { keepKeysMounted, whileIssuingKey } from '../src/shared/keyNavigation.ts';
import { reservationFields, supportsReservation } from '../src/admin/reservation.ts';

test('Back during key issuance restores the issuing page without storing a reveal or locking later navigation', async t => {
  const pushes = [];
  globalThis.location = { hash: '#/settings/managed-keys/m1' };
  globalThis.history = { pushState(...args) { pushes.push(args); location.hash = args[2]; } };
  t.after(() => { delete globalThis.location; delete globalThis.history; });
  const create = Promise.withResolvers();
  const rotate = Promise.withResolvers();
  const first = whileIssuingKey(() => create.promise);
  const second = whileIssuingKey(() => rotate.promise);
  location.hash = '#/overview';
  assert.equal(keepKeysMounted(), true);
  assert.equal(keepKeysMounted(), true); // popstate followed by hashchange
  assert.deepEqual(pushes, [[null, '', '#/settings/managed-keys/m1']]);
  create.resolve('one-time fixture');
  assert.equal(await first, 'one-time fixture');
  location.hash = '#/setup';
  assert.equal(keepKeysMounted(), true);
  rotate.reject(new Error('request failed'));
  await assert.rejects(second, /request failed/);
  location.hash = '#/overview';
  assert.equal(keepKeysMounted(), false);
  assert.equal(location.hash, '#/overview');
  assert.deepEqual(pushes[1], [null, '', '#/settings/managed-keys/m1']);
});

test('only extra subscriptions can be reserved and hidden thresholds cannot invalidate a save', () => {
  assert.equal(supportsReservation({ seeded: true, kind: 'codex' }), false);
  assert.equal(supportsReservation({ seeded: false, kind: 'broker' }), false);
  assert.equal(supportsReservation({ seeded: false, kind: 'anthropic' }), true);
  assert.deepEqual(reservationFields(false, 'member', false, '5'), {
    reservedFor: null, reservedExclusive: true, spareBelowPercent: 80,
  });
  for (const draft of ['', '9', '101', '12.5']) {
    assert.equal(reservationFields(true, '', false, draft, 70).spareBelowPercent, 70);
    assert.equal(reservationFields(true, 'member', true, draft, 0).spareBelowPercent, 80);
  }
  assert.deepEqual(reservationFields(true, 'member', false, '60'), {
    reservedFor: 'member', reservedExclusive: false, spareBelowPercent: 60,
  });
});
