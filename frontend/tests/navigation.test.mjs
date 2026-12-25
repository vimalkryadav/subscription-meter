import { test } from 'node:test';
import assert from 'node:assert/strict';
import { destinations, link, resolvePage, resolveRoute } from '../src/admin/navigation.ts';

test('old bookmarks and bare hashes lead to reachable canonical destinations', () => {
  const old = {
    overview: 'overview',
    activity: 'requests',
    accounting: 'usage/value',
    leaderboard: 'usage/leaderboard',
    metrics: 'usage/metrics',
    sessions: 'usage/sessions',
    members: 'members',
    'my-keys': 'settings/managed-keys',
    'usage/by-route': 'overview',
    usage: 'usage/leaderboard',
    profiles: 'settings/profiles',
    approvals: 'settings/access-requests',
    accounts: 'settings/accounts',
    'virtual-keys': 'settings/virtual-keys',
    connectors: 'settings/connectors',
    routing: 'settings/subscription-accounts',
    openai: 'settings/budget',
    operations: 'settings/health',
    connection: 'settings/claude-code',
    guide: 'settings/guide',
  };
  for (const [id, target] of Object.entries(old)) {
    assert.equal(resolvePage('#view/' + id), target);
    assert.equal(resolvePage('#' + id), target);
    assert.equal(resolvePage('#/' + target), target);
  }
  const paths = destinations.map(([id]) => id);
  assert.equal(new Set(paths).size, paths.length);
  for (const path of paths) assert.ok(paths.includes(resolvePage('#/' + path)));
  assert.equal(resolvePage('#/unknown'), 'overview');
});

test('configuration links open one item and survive odd ids', () => {
  for (const item of ['default', '3520f79e-cdc5', 'a/b c%'])
    assert.deepEqual(resolveRoute(link('settings/profiles', item)), { page: 'settings/profiles', item });
  assert.deepEqual(resolveRoute('#/settings/members'), { page: 'settings/members', item: '' });
  assert.deepEqual(resolveRoute('#/settings/profiles/%'), { page: 'settings/profiles', item: '' });
  assert.deepEqual(resolveRoute('#/settings/health/x'), { page: 'overview', item: '' });
});
