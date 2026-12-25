import { bucketStart } from '../../src/shared/format.ts';
// Local QA only. Restart to reset all changes. Never proxies requests or reads credentials.
import { createServer } from 'node:http';
import { readFile, realpath } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const resources = resolve(root, 'src/main/resources');
const build = resolve(root, 'target/frontend-resources');
const connectors = JSON.parse(await readFile(resolve(resources, 'connectors.json'), 'utf8')).map((c) => ({
  ...c,
  enabled: true,
}));
const csrfToken = randomUUID();
const now = Date.now(),
  hour = 3600000,
  day = 24 * hour;
const iso = (t) => new Date(t).toISOString(),
  ago = (days) => iso(now - days * day);
const generatedAt = ago(0),
  audit = { updatedAt: ago(2), updatedBy: 'admin' };
const monday = Math.floor(now / day) * day - ((new Date(now).getUTCDay() + 6) % 7) * day;
const week = { weekStart: iso(monday), weekEnd: iso(monday + 7 * day) };
const sum = (rows, f) => rows.reduce((s, r) => s + f(r), 0);
const group = (rows, key, fn) => Array.from(Map.groupBy(rows, key), ([k, items]) => fn(k, items));
const find = (rows, id) => {
  const row = rows.find((r) => r.id === id);
  if (!row) throw Object.assign(new Error('Unknown fixture'), { status: 404 });
  return row;
};
const secret = (k) => k.keyPrefix + '-preview-only-' + k.id;
const mode = 'subscription';

// The route list is also consumed by mock-coverage.mjs.
export const routes = [];
function route(method, path, handle, status = 200) {
  const pattern = new RegExp('^' + path.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$');
  routes.push({ method, path, pattern, handle, status });
}
const get = (path, fn) => route('GET', path, fn);
const post = (path, fn, status) => route('POST', path, fn, status);
const put = (path, fn) => route('PUT', path, fn);
const patch = (path, fn) => route('PATCH', path, fn);
const del = (path, fn) => route('DELETE', path, fn);

const deployments = [
  ['claude-primary', 'Claude primary', 'anthropic', 'primary', 64],
  ['claude-second', 'Claude second', 'anthropic', 'second', 31],
  ['himanshu-claude', 'Himanshu Claude', 'anthropic', 'himanshu', 82],
  ['codex-primary', 'Codex primary', 'codex', 'codex', 42],
  ['himanshu-codex', 'Himanshu Codex', 'codex', 'himanshu-codex', 18],
  ['openai-api-key', 'OpenAI API key', 'broker', 'broker', null],
].map(([id, name, kind, account, usedPercent], i) => {
  const seeded = [0, 3, 5].includes(i);
  return {
    id,
    name,
    kind,
    account,
    usedPercent,
    priority: i === 5 ? 2 : 1,
    weight: 100,
    enabled: true,
    maxConcurrency: 8,
    contextWindowTokens: 200000,
    credentialFile: seeded ? null : id + '.json',
    reservedFor: id.startsWith('himanshu') ? 'm2' : null,
    reservedExclusive: false,
    spareBelowPercent: 50,
    seeded,
    connected: true,
    inFlight: i % 3,
    sessions: [6, 4, 1, 5, 1, 1][i],
    firstByteMs: 340 + i * 96,
    errorRate: i / 500,
    cooldownUntil: null,
    quotaBlockedUntil: null,
    lastError: null,
  };
});
const profiles = ['Default', 'Admin'].map((name, i) => ({
  id: name.toLowerCase(),
  name,
  description: i ? 'Managed engineering keys' : 'Team subscription access',
  rpm: i ? null : 120,
  concurrency: i ? null : 10,
  allowedDeployments: deployments.slice(0, 5).map((d) => d.id),
  scriptDeployment: deployments.find((d) => d.kind === 'codex').id,
  accountMode: i ? 'in_order' : 'rotate',
  paidFallbackEnabled: !!i,
  paidWeeklyBudgetUsd: i ? 50 : null,
  archivedAt: null,
  createdBy: 'admin',
  createdAt: ago(90),
  ...audit,
  spentUsd: 0,
}));
const members = [],
  keys = new Map(),
  created = new Map();
function issue(memberId, label, profileId = 'default', legacy = false) {
  const id = legacy ? memberId : randomUUID(),
    key = { id, label, keyPrefix: 'sm_' + randomUUID().slice(0, 7), active: true, legacy, profileId };
  keys.get(memberId).push(key);
  created.set(id, iso(Date.now()));
  return { gatewayKey: metadata(key), key: secret(key) };
}
function metadata(key) {
  const { name, rpm, concurrency } = find(profiles, key.profileId);
  return { ...key, rpm, concurrency, profileName: name };
}
function addMember({ name, rpm = 120, concurrency = 10 }, managed = false) {
  const id = 'm' + members.length;
  keys.set(id, []);
  const {
    gatewayKey: { keyPrefix },
    key,
  } = issue(id, 'Personal', managed ? 'admin' : 'default', true);
  const member = { id, name, keyPrefix, active: true, rpm, concurrency };
  members.push({ ...member, managed, managedByMe: managed, loginDisabled: false });
  return { member, key };
}
const names = [
  'Admin',
  'Aditi Rao',
  'Himanshu',
  'Neha Shah',
  'Rohan Mehta',
  'Sara Khan',
  'Dev Patel',
  'Mira Das',
  'Kabir Singh',
  'Ananya Bose',
  'Arjun Nair',
  'Isha Gupta',
  'Nikhil Roy',
  'Priya Joshi',
  'Sam Lee',
];
names.slice(0, 13).forEach((name, i) => {
  const managed = [0, 3, 5, 7].includes(i);
  const {
    member: { id },
  } = addMember({ name }, managed);
  issue(id, 'Development laptop', managed ? 'admin' : 'default');
  if (i < 5) {
    issue(id, 'Old workstation');
    keys.get(id).at(-1).active = false;
  }
  for (const k of keys.get(id)) created.set(k.id, ago(63));
});
const accounts = names.map((display_name, i) => ({
  id: 'a' + i,
  username: display_name.split(' ')[0].toLowerCase(),
  display_name,
  role: i ? 'member' : 'admin',
  disabled_at: null,
  created_at: ago(80 - i),
  member_id: members[i]?.id ?? null,
}));
const approvals = accounts.map((a) => ({
  id: 'approval-' + a.id,
  accountId: a.id,
  username: a.username,
  displayName: a.display_name,
  state: a.member_id ? 'active' : 'pending',
  reason: 'Use Claude Code for service migration and test coverage.',
  rpm: 120,
  concurrency: 10,
  memberId: a.member_id,
  requestedAt: a.member_id ? ago(65) : ago(0.25),
  decidedAt: a.member_id ? ago(64) : null,
}));
const approval = (a) => approvals.find((r) => r.accountId === a.id);
function revoke(id) {
  find(members, id).active = false;
  for (const k of keys.get(id)) k.active = false;
  for (const r of approvals) if (r.memberId === id) r.state = 'revoked';
}
function session({ account }) {
  const { id, username, display_name: displayName, role } = account;
  return { user: { id, username, displayName, role }, csrfToken };
}
get('/portal/api/session', session);
for (const action of ['login', 'register', 'refresh'])
  post('/portal/api/' + action, (ctx) => ({ ...session(ctx), accessExpiresIn: 900 }), action === 'register' ? 201 : 200);
post('/portal/api/logout', () => ({ signedOut: true }));
get('/admin/members', () => members);
post('/admin/members', ({ body }) => addMember(body), 201);
get('/admin/members/:memberId/key', ({ memberId }) => ({ key: secret(keys.get(memberId)[0]) }));
del('/admin/members/:memberId', ({ memberId }) => {
  revoke(memberId);
  return { revoked: memberId, note: 'New requests blocked; in-flight requests may finish.' };
});
post('/admin/members/:memberId/restore', ({ memberId }) => {
  find(members, memberId).active = true;
  keys.get(memberId)[0].active = true;
  for (const r of approvals) if (r.memberId === memberId) r.state = 'active';
  return { restored: memberId };
});
patch('/admin/members/:memberId/limits', ({ memberId, body: { rpm, concurrency } }) => {
  Object.assign(find(members, memberId), { rpm, concurrency });
  return { state: 'updated' };
});
get('/admin/api/member-keys', () => Object.fromEntries(members.map((m) => [m.id, keys.get(m.id).map((k) => {
  const used = recent(7).filter((r) => r.gateway_key_id === k.id);
  return { ...metadata(k), lastUsedAt: used[0]?.started_at ?? null, ...totals(used) };
})])));
get('/admin/api/members/:memberId/keys', ({ memberId }) => keys.get(memberId).map(metadata));
get('/admin/key-requests', () => approvals.map((request) => ({ request, state: request.state })));
post('/admin/key-requests/:approvalId/decision', ({ approvalId, body }) => {
  const r = find(approvals, approvalId);
  Object.assign(r, {
    state: body.approve ? 'approved' : 'rejected',
    rpm: body.rpm ?? 120,
    concurrency: body.concurrency ?? 10,
    decidedAt: iso(Date.now()),
  });
  return { saved: true };
});
post('/admin/key-requests/:approvalId/revoke', ({ approvalId }) => {
  const r = find(approvals, approvalId);
  if (r.memberId) revoke(r.memberId);
  r.state = 'revoked';
  return { revoked: true };
});
get('/admin/accounts', ({ q }) =>
  accounts
    .filter((a) => (a.username + ' ' + a.display_name).toLowerCase().includes((q.search || '').toLowerCase()))
    .map((a) => {
      const m = members.find((m) => m.id === a.member_id);
      return {
        ...a,
        access_state: approval(a)?.state ?? null,
        member_active: m?.active ?? null,
        key_prefix: m?.keyPrefix ?? null,
      };
    }),
);
const sessionsByAccount = new Map(
  accounts.map((a) => [
    a.id,
    [
      { sessionRef: 'desktop', lastSeenAt: ago(0.01), expiresAt: null, persistent: true, active: true },
      { sessionRef: 'mobile', lastSeenAt: ago(0.02), expiresAt: ago(-0.01), persistent: false, active: true },
    ],
  ]),
);
get('/admin/accounts/:accountId/sessions', ({ accountId }) => sessionsByAccount.get(accountId));
function endSessions({ accountId, ref }) {
  const rows = sessionsByAccount.get(accountId),
    keep = rows.filter((s) => ref && s.sessionRef !== ref);
  sessionsByAccount.set(accountId, keep);
  return { revoked: rows.length - keep.length };
}
del('/admin/accounts/:accountId/sessions', endSessions);
del('/admin/accounts/:accountId/sessions/:ref', endSessions);
const actions = members.map((m, i) => ({
  id: randomUUID(),
  actor_id: 'a0',
  action: 'member.create',
  target_id: m.id,
  details_json: '{"profileId":"default"}',
  occurred_at: ago(65 + i),
}));
get('/admin/action-log', ({ q }) => actions.filter((r) => !q.action || q.action === r.action).slice(0, q.limit || 50));
function disable(a, value) {
  a.disabled_at = value ? iso(Date.now()) : null;
  if (a.member_id) find(members, a.member_id).loginDisabled = value;
  if (value) endSessions({ accountId: a.id });
}
for (const action of ['enable', 'disable'])
  post('/admin/api/portal-accounts/:accountId/' + action, ({ accountId }) =>
    disable(find(accounts, accountId), action === 'disable'),
  );
post('/admin/api/managed-members/:memberId', ({ memberId, body }) => {
  Object.assign(find(members, memberId), { managed: true, managedByMe: true });
  if (body.disableLogin) accounts.filter((a) => a.member_id === memberId).forEach((a) => disable(a, true));
});
del('/admin/api/managed-members/:memberId', ({ memberId }) => {
  Object.assign(find(members, memberId), { managed: false, managedByMe: false });
});

function profile(p) {
  const refs = members.flatMap((m) =>
    keys
      .get(m.id)
      .filter((k) => k.profileId === p.id)
      .map((k) => ({ memberId: m.id, keyId: k.id })),
  );
  return { ...p, keys: refs };
}
function saveProfile(body) {
  const p = {
    ...body,
    id: randomUUID(),
    createdAt: iso(Date.now()),
    createdBy: 'admin',
    updatedAt: iso(Date.now()),
    updatedBy: 'admin',
    archivedAt: null,
    spentUsd: 0,
  };
  profiles.push(p);
  return profile(p);
}
get('/admin/api/profiles', () => profiles.map(profile));
post('/admin/api/profiles', ({ body }) => saveProfile(body), 201);
put('/admin/api/profiles/:profileId', ({ profileId, body }) =>
  profile(Object.assign(find(profiles, profileId), body, { updatedAt: iso(Date.now()) })),
);
post(
  '/admin/api/profiles/:profileId/duplicate',
  ({ profileId }) => {
    const p = find(profiles, profileId);
    return saveProfile({ ...p, name: p.name + ' copy' });
  },
  201,
);
post('/admin/api/profiles/:profileId/archive', ({ profileId }) => {
  find(profiles, profileId).archivedAt = iso(Date.now());
});
function assign({ memberId, keyId }, profileId) {
  find(keys.get(memberId), keyId).profileId = profileId;
}
put('/admin/api/keys/:memberId/:keyId/profile', (ctx) => assign(ctx, ctx.body.profileId));
post('/admin/api/profiles/:profileId/assign', ({ profileId, body }) => body.keys.forEach((k) => assign(k, profileId)));
get('/admin/api/connectors', () => connectors);
put('/admin/api/connectors/:connectorId', ({ connectorId, body }) => {
  find(connectors, connectorId).enabled = body.enabled;
});
get('/portal/api/connectors', () => connectors.filter((c) => c.enabled).map(({ enabled, ...entry }) => entry));

// A single ledger backs search, charts, quotas, sessions and key reports.
const tasks = [
  ['implementation', 'Add pagination to the team directory', 'Added cursor pagination and preserved the selected team.'],
  [
    'debugging',
    'Trace duplicate webhooks after a retry',
    'Identified a missing idempotency check and fixed the retry handler.',
  ],
  ['testing', 'Test the CSV importer with empty fields', 'Added regression cases for empty columns and quoted commas.'],
  ['documentation', 'Document the staging rollout', 'Updated the release guide with smoke tests and rollback steps.'],
  ['review', 'Review the cache invalidation change', 'Reviewed cache keys and flagged a stale-read race.'],
];
const provider = (d) => (d.kind === 'anthropic' ? 'anthropic' : 'openai');
// Generate the underlying events once, so all views agree on counts and usage.
let seed = 173;
function random() {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed / 2 ** 32;
}
function walk(value) {
  return Math.max(0.55, Math.min(1.6, 1 + (value - 1) * 0.92 + (random() - 0.5) * 0.24));
}
const events = [];
let demand = 1, size = 1, latency = 1;
const interval = hour / 4;
for (let end = now; end > now - 30 * day; end -= interval) {
  const mid = new Date(end - interval / 2);
  const localHour = mid.getHours() + mid.getMinutes() / 60;
  const work = Math.exp(-0.5 * ((localHour - 14) / 4.2) ** 2);
  const weekday = [0, 6].includes(mid.getDay()) ? 0.52 : 1;
  demand = walk(demand);
  size = walk(size);
  latency = walk(latency);
  const volume = Math.round((3 + 11 * work) * weekday * demand);
  for (let j = 0; j < volume; j++) {
    const time = end - ((j + random()) / volume) * interval;
    events.push({ time, size, latency: latency * (1 + work * 0.3) });
  }
}
const requests = events.map(({ time, size, latency }, i) => {
  const d = deployments[[0, 1, 3, 0, 2, 4, 1, 0, 3, 0, 1, 5][i % 12]];
  const m = d.kind === 'broker' ? members[0] : d.reservedFor ? members[2] : members[(i * 7 + Math.floor(i / 12)) % 13];
  const k = keys.get(m.id)[Math.floor(i / 7) % 3 ? 0 : 1];
  const failed = i !== 0 && random() < 0.022;
  const model = d.kind === 'anthropic' ? ['claude-sonnet-4-6', 'claude-opus-4-6', 'claude-fable-5'][(i % 7) % 3] : 'gpt-5.4';
  const input_tokens = failed ? 0 : Math.round(size * (2200 + random() * 2800)),
    output_tokens = failed ? 0 : Math.round(size * (300 + random() * 650));
  const cache_creation_input_tokens = failed || d.kind !== 'anthropic' ? 0 : 390,
    cache_read_input_tokens = failed ? 0 : Math.round(size * (2400 + random() * 4400));
  const usage = { input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens };
  return {
    id: 'req-' + (10000 + i),
    member_id: m.id,
    name: m.name,
    started_at: iso(time),
    path: '/v1/messages',
    model,
    served_model: model,
    state: failed ? 'upstream_error' : 'complete',
    status_code: failed ? 429 : 200,
    duration_ms: failed ? 330 : Math.round(latency * (4800 + random() * 3600)),
    upstream_request_id: 'up-' + (10000 + i),
    usage_seen: !failed,
    usage_complete: !failed,
    usage_components: failed ? null : JSON.stringify(usage),
    ...usage,
    provider: provider(d),
    upstream_account: d.account,
    client_family: 'claude_code',
    member_key_prefix: k.keyPrefix,
    gateway_key_id: k.id,
    owner_instance: 'preview',
    client_session_id: 'session-' + m.id + '-' + Math.floor(i / 48),
    client_agent_id: null,
    capture_state: failed ? 'upstream_error' : 'complete',
    capture_status: 'available',
    event_count: failed ? 1 : 3,
    response_bytes: failed ? 88 : output_tokens * 4,
    truncated: false,
    upstream_mode: mode,
    first_byte_ms: failed ? 230 : Math.round(latency * (400 + random() * 500)),
    work_category: tasks[Number(m.id.slice(1)) % tasks.length][0],
  };
});
const recent = (days) => requests.filter((r) => r.started_at >= ago(days));
const tokens = (r) => r.input_tokens + r.output_tokens + r.cache_creation_input_tokens + r.cache_read_input_tokens;
const totals = (rows) => ({ requests: rows.length, tokens: sum(rows, tokens) });
const counters = (rows) =>
  Object.fromEntries(
    ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'].map((k) => [
      k,
      sum(rows, (r) => r[k]),
    ]),
  );
function analytics(rows, admin) {
  return group(
    rows,
    (r) => [r.member_id, r.model, r.state].join('/'),
    (_, items) => {
      const { member_id, name, model, state, started_at } = items[0];
      return {
        ...(admin ? { member_id, name, last_activity: started_at } : {}),
        model,
        state,
        requests: items.length,
        ...counters(items),
      };
    },
  );
}
get('/admin/analytics', ({ q }) => ({
  mode,
  rows: analytics(recent(q.days || 7), true),
  note: 'Observed tokens; not subscription allowance or a bill. Partial usage may be incomplete.',
}));
function access({ account, memberId }) {
  const request = approval(account);
  const { id, name, keyPrefix, active } = find(members, memberId);
  const { rpm, concurrency } = metadata(keys.get(memberId)[0]);
  const member = { id, name, keyPrefix, active, rpm, concurrency };
  return {
    mode,
    access: {
      state: request.state,
      request,
      member,
      token: request.state === 'active' && keys.get(memberId)[0].active ? secret(keys.get(memberId)[0]) : undefined,
      usage: analytics(
        requests.filter((r) => r.member_id === memberId),
        false,
      ),
    },
  };
}
get('/portal/api/access', access);
post('/portal/api/key-requests', (ctx) => {
  Object.assign(approval(ctx.account), {
    reason: ctx.body.reason,
    state: 'pending',
    requestedAt: iso(Date.now()),
    decidedAt: null,
  });
  return access(ctx);
});
post('/portal/api/token', (ctx) => {
  const a = approval(ctx.account);
  a.state = 'active';
  const m = find(members, ctx.memberId);
  m.active = true;
  const k = keys.get(m.id)[0];
  k.active = true;
  k.keyPrefix = m.keyPrefix = 'sm_' + randomUUID().slice(0, 7);
  return { member: access(ctx).access.member, key: secret(keys.get(m.id)[0]) };
});
function keyUsage(k, days) {
  const rows = recent(days).filter((r) => r.gateway_key_id === k.id);
  return {
    requests: rows.length,
    inputTokens: sum(rows, (r) => r.input_tokens),
    outputTokens: sum(rows, (r) => r.output_tokens),
  };
}
get('/portal/api/gateway-keys', ({ memberId }) => {
  const list = keys.get(memberId);
  return { keys: list.map(metadata), usage: list.map((k) => ({ gatewayKeyId: k.id, ...keyUsage(k, 30) })) };
});
get('/admin/api/profiles/:profileId/keys', ({ profileId }) =>
  members.filter((m) => m.active).flatMap((m) =>
    keys
      .get(m.id)
      .map((k) => ({ k, meta: metadata(k) }))
      .filter(({ meta }) => meta.active && meta.profileId === profileId)
      .map(({ k, meta }) => ({
        memberId: m.id,
        memberName: m.name,
        ...meta,
        createdAt: created.get(k.id),
        lastUsedAt: requests.find((r) => r.gateway_key_id === k.id)?.started_at ?? null,
        ...keyUsage(k, 7),
      })),
  ),
);
get('/admin/api/managed-keys', () =>
  members
    .filter((m) => m.managedByMe)
    .map(({ id, name, active }) => ({
      id,
      name,
      active,
      accounts: accounts
        .filter((a) => a.member_id === id)
        .map((a) => ({ id: a.id, username: a.username, disabled: !!a.disabled_at, admin: a.role === 'admin' })),
      keys: keys
        .get(id)
        .map((k) => ({
          ...metadata(k),
          createdAt: created.get(k.id),
          lastUsedAt: requests.find((r) => r.gateway_key_id === k.id)?.started_at ?? null,
          ...keyUsage(k, 7),
        })),
    })),
);
for (const path of ['/portal/api/gateway-keys', '/admin/api/managed-keys/:memberId']) {
  post(path, ({ memberId, body }) => issue(memberId, body.label), 201);
  patch(path + '/:keyId', ({ memberId, keyId, body }) => {
    find(keys.get(memberId), keyId).label = body.label;
  });
  del(path + '/:keyId', ({ memberId, keyId }) => {
    find(keys.get(memberId), keyId).active = false;
  });
  post(path + '/:keyId/rotate', ({ memberId, keyId }) => {
    const k = find(keys.get(memberId), keyId);
    k.keyPrefix = 'sm_' + randomUUID().slice(0, 7);
    if (k.legacy) find(members, memberId).keyPrefix = k.keyPrefix;
    return { gatewayKey: metadata(k), key: secret(k) };
  });
}
function overview(viewer) {
  const owner = (id) => (find(members, id).managedByMe ? 'm0' : id);
  const rows = requests.filter((r) => !viewer || r.member_id === viewer);
  const tier = (r) => (r.provider === 'anthropic' ? 'claude' : r.upstream_account === 'broker' ? 'paid' : 'codex');
  const own = ['claude', 'codex', 'paid', 'other'].map((t) => ({ tier: t, ...totals(rows.filter((r) => tier(r) === t)) }));
  const leaderboard = group(
    requests.filter((r) => !viewer || find(members, r.member_id).active),
    (r) => owner(r.member_id),
    (id, items) => ({ label: find(members, id).name, ...totals(items), you: !!viewer && owner(viewer) === id,
      // Only administrators receive the day-by-day history.
      ...(!viewer && { daily: group(items, (r) => bucketStart(Date.parse(r.started_at), day), (day, rows) => ({ day: Number(day), ...totals(rows) })).sort((a, b) => a.day - b.day) }) }),
  ).sort((a, b) => b.tokens - a.tokens);
  return { own, leaderboard };
}
get('/admin/usage-overview', () => overview());
get('/portal/api/usage-overview', ({ memberId }) => overview(memberId));

const filterColumns = {
  memberId: 'member_id',
  model: 'model',
  requestId: 'id',
  upstreamRequestId: 'upstream_request_id',
  state: 'state',
  status: 'status_code',
  captureState: 'capture_status',
  usageSeen: 'usage_seen',
  provider: 'provider',
  upstreamAccount: 'upstream_account',
  clientFamily: 'client_family',
  keyPrefix: 'member_key_prefix',
  category: 'work_category',
};
// Keep paid fixtures out of all gateway reports.
const directRows = requests.filter(r => r.state === 'complete').slice(0, 3).map((r, i) => ({
  ...r, id: 'direct-' + i, started_at: ago((i + 1) / 100), path: '/api/v1/responses',
  provider: 'openai', model: 'gpt-6-luna', upstream_account: 'broker', client_family: 'direct-api',
  gateway_key_id: null, member_key_prefix: null, upstream_request_id: 'broker-' + i, work_category: 'unknown',
  capture_status: 'available', event_count: 0, actual_cost_usd: 0.000125,
}));
const investigations = [...requests, ...directRows].sort((a, b) => b.started_at.localeCompare(a.started_at));
function search(q) {
  const source = q.source || 'gateway';
  if (!['gateway', 'direct', 'all'].includes(source)) throw Object.assign(new Error('Invalid source'), { status: 400 });
  const from = q.from || ago(q.days || 7),
    to = q.to || iso(Date.now());
  const rows = investigations.filter(
    (r) =>
      (source === 'all' || (source === 'direct') === r.path.startsWith('/api/v1/')) &&
      r.started_at >= from &&
      r.started_at < to &&
      Object.entries(filterColumns).every(([key, column]) => !q[key] || String(r[column]) === q[key]) &&
      (!q.modelFamily || r.model.includes(q.modelFamily)) &&
      (!q.minDurationMs || r.duration_ms >= +q.minDurationMs) &&
      (!q.maxDurationMs || r.duration_ms <= +q.maxDurationMs),
  );
  const start = Number(q.cursor || 0),
    end = start + Number(q.limit || 25);
  return {
    items: rows.slice(start, end),
    nextCursor: rows.length > end ? String(end) : null,
    from,
    to,
    asOf: to,
    generatedAt: iso(Date.now()),
  };
}
get('/admin/request-search', ({ q }) => search(q));
get('/admin/request-search/activity', ({ q }) => {
  const all = (query) => search({ ...query, cursor: 0, limit: 1e9 }).items;
  const rows = all(q), seconds = (Date.parse(q.to) - Date.parse(q.from)) / 1000;
  const step = [60, 300, 900, 3600, 14400, 86400].find((size) => seconds / size <= 100) ?? 604800;
  const kind = (r) => (r.state === 'complete' ? 'completed' : r.state === 'pending' ? 'pending' : 'failed');
  const number = (items, k) => items.filter((r) => kind(r) === k).length;
  const facet = (items, field) => group(items, (r) => r[field], (value, found) => ({ value, requests: found.length })).sort((a, b) => b.requests - a.requests);
  return {
    from: q.from, to: q.to, stepSeconds: step, requests: rows.length, failed: number(rows, 'failed'), pending: number(rows, 'pending'), tokens: sum(rows, tokens),
    averageDurationMs: rows.length ? Math.round(sum(rows, (r) => r.duration_ms) / rows.length) : null,
    points: group(rows, (r) => bucketStart(Date.parse(r.started_at), step * 1000), (time, items) => ({ time: iso(Number(time)), completed: number(items, 'completed'), failed: number(items, 'failed'), pending: number(items, 'pending') })).sort((a, b) => a.time.localeCompare(b.time)),
    states: facet(all({ ...q, state: '' }), 'state'), models: facet(all({ ...q, model: '' }), 'model'),
  };
});
const transport = { method: 'POST', protocol: 'HTTP/2', peer_address: '127.0.0.1', query_string: null };
const headers = JSON.stringify({ 'content-type': 'application/json', authorization: '[redacted]' });
get('/admin/access', ({ q }) =>
  recent(q.days || 7)
    .slice(0, q.limit || 50)
    .map(({ id, started_at, member_id, path, status_code, duration_ms, gateway_key_id }) => ({
      request_id: id,
      started_at,
      member_id,
      path,
      status_code,
      duration_ms,
      gateway_key_id,
      ...transport,
      request_headers: headers,
    })),
);
function capture(id) {
  const { work_category, ...r } = find(investigations, id);
  const [, prompt, text] = tasks[Number(r.member_id.slice(1)) % tasks.length];
  const error = r.status_code >= 400;
  const direct = r.client_family === 'direct-api';
  const request_body = JSON.stringify(direct ? { model: r.model, instructions: 'Be concise.', input: prompt } : {
    model: r.model,
    messages: [{ role: 'user', content: prompt }],
    stream: true,
    max_tokens: 4096,
  });
  const response_body = JSON.stringify(
    direct ? { output: [{ type: 'message', content: [{ type: 'output_text', text }] }] } : error
      ? { type: 'error', error: { type: 'rate_limit_error', message: 'Too many requests' } }
      : { type: 'message', role: 'assistant', content: [{ type: 'text', text }], usage: JSON.parse(r.usage_components) },
  );
  const response_headers = JSON.stringify({ 'content-type': 'text/event-stream', 'request-id': r.upstream_request_id });
  const summary = {
    ...r,
    ...transport,
    detail_id: id,
    capture_started_at: r.started_at,
    request_bytes: request_body.length,
    captured_bytes: r.response_bytes,
    upstream_headers_ms: r.first_byte_ms - 10,
    error_type: null,
    error_message: null,
  };
  const events = (error ? ['error'] : ['message_start', 'content_block_delta', 'message_stop']).map((event_type, i) => {
    const elapsed_ms = [r.first_byte_ms, Math.floor((r.first_byte_ms + r.duration_ms) / 2), r.duration_ms][i];
    return {
      request_id: id,
      request_started_at: r.started_at,
      observed_at: iso(Date.parse(r.started_at) + elapsed_ms),
      sequence: i + 1,
      elapsed_ms,
      event_type,
      event_data: error
        ? response_body
        : JSON.stringify({ type: event_type, ...(i === 1 ? { delta: { type: 'text_delta', text } } : {}) }),
      truncated: false,
    };
  });
  return {
    summary,
    detail: { ...summary, request_body, response_body, request_headers: headers, response_headers },
    events: direct ? [] : events,
  };
}
get('/admin/request-search/:requestId/summary', ({ requestId }) => {
  const { summary } = capture(requestId);
  return { ...summary, capture_version: summary.capture_started_at };
});
get('/admin/request-search/:requestId/content', ({ requestId, q }) => {
  const { detail: d } = capture(requestId),
    section = (q.section || 'input').toUpperCase();
  return {
    startedAt: d.started_at,
    section,
    body: section === 'HEADERS' ? null : section === 'INPUT' ? d.request_body : d.id.endsWith('0') ? '' : d.response_body, // Some answers stream: their text is only in the events.
    requestHeaders: section === 'HEADERS' ? headers : null,
    responseHeaders: section === 'HEADERS' ? d.response_headers : null,
  };
});
get('/admin/requests/:requestId/events', ({ requestId, q }) =>
  capture(requestId)
    .events.filter((e) => e.sequence > Number(q.after || 0))
    .slice(0, q.limit || 100),
);
get('/admin/requests/:requestId/export', ({ requestId, res }) => {
  const { detail: request, events } = capture(requestId);
  res.setHeader('Content-Disposition', 'attachment; filename="request-' + requestId + '.json"');
  return {
    manifest: {
      exportedAt: iso(Date.now()),
      captureStatus: request.capture_status,
      eventSequenceLimit: events.length,
      notice: 'Redacted retained capture.',
    },
    request,
    events: events.map(({ request_id, request_started_at, ...e }) => e),
    exportedThroughSequence: events.length,
  };
});
const value = (r) =>
  (r.input_tokens * 3 + r.output_tokens * 15 + r.cache_read_input_tokens * 0.3 + r.cache_creation_input_tokens * 3.75) / 1e6;
const suggestions = new Map(requests.map((r) => [r.id, r.work_category]));
function assessment({ requestId }) {
  const r = find(requests, requestId),
    suggestedCategory = suggestions.get(requestId),
    manual = r.work_category !== suggestedCategory;
  return {
    usageComponents: JSON.parse(r.usage_components || '{}'),
    usageComplete: r.usage_complete,
    estimate: {
      status: r.usage_seen ? 'complete' : 'unpriced',
      knownSubtotalUsd: value(r),
      priceVersion: r.usage_seen ? 'preview-v1' : null,
      missingComponents: [],
    },
    classification: {
      category: r.work_category,
      suggestedCategory,
      method: manual ? 'admin_override' : 'rules',
      confidence: manual ? 'manual' : 'high',
      version: 'v1',
    },
    note: 'API-equivalent estimate; not a subscription bill.',
    classificationNote: 'Suggested from the latest user instruction.',
  };
}
get('/admin/requests/:requestId/accounting', assessment);
patch('/admin/requests/:requestId/classification', (ctx) => {
  find(requests, ctx.requestId).work_category = ctx.body.category;
  return assessment(ctx);
});
get('/admin/sessions', ({ q }) =>
  group(
    recent(q.days || 7),
    (r) => r.client_session_id,
    (sessionId, rows) => {
      const r = rows[0];
      return {
        memberId: r.member_id,
        memberName: r.name,
        sessionId,
        firstRequestAt: rows.at(-1).started_at,
        lastRequestAt: r.started_at,
        requestCount: rows.length,
        status: 'ok',
        summary: tasks[Number(r.member_id.slice(1)) % tasks.length][2],
        category: r.work_category,
        model: 'gpt-5-mini',
        costUsd: 0.0015,
        lastError: null,
        summarizedThrough: r.started_at,
        updatedAt: r.started_at,
      };
    },
  ),
);

const routing = {
  gptModelsEnabled: true,
  fallbackEnabled: true,
  strategy: 'balanced',
  mapOpus: 'gpt-5.4',
  mapSonnet: 'gpt-5.4',
  mapHaiku: 'gpt-5-mini',
  memberWeeklyBudgetUsd: 15,
  allowedFails: 3,
  cooldownSeconds: 60,
  transientRetries: 1,
  firstByteTimeoutSeconds: 30,
  ...audit,
  deployments,
  memberKeys: 1,
  state: { sessionsOnClaude: 11, sessionsOnCodex: 6, sessionsOnBroker: 1 },
  servedLast24h: group(
    recent(1),
    (r) => r.upstream_account,
    (account, rows) => ({ account, provider: rows[0].provider, requests: rows.length }),
  ),
};
get('/admin/routing', () => routing);
put('/admin/routing', ({ body }) => Object.assign(routing, body, { updatedAt: iso(Date.now()) }));
function saveDeployment({ deploymentId, body }) {
  let d = deployments.find((d) => d.id === deploymentId);
  if (!d) {
    d = {
      id: deploymentId,
      seeded: false,
      connected: true,
      usedPercent: null,
      inFlight: 0,
      sessions: 0,
      firstByteMs: null,
      errorRate: 0,
      cooldownUntil: null,
      quotaBlockedUntil: null,
      lastError: null,
    };
    deployments.push(d);
  }
  Object.assign(d, body);
  return routing;
}
post('/admin/routing/deployments/:deploymentId', saveDeployment);
put('/admin/routing/deployments/:deploymentId', saveDeployment);
del('/admin/routing/deployments/:deploymentId', ({ deploymentId }) => {
  deployments.splice(deployments.indexOf(find(deployments, deploymentId)), 1);
  for (const p of profiles) p.allowedDeployments = p.allowedDeployments.filter((id) => id !== deploymentId);
  return routing;
});

const prices = [];
function price(body) {
  const previous = prices.find((p) => p.model === body.model);
  const p = {
    longContextTokens: null,
    longInputUsdPerMTok: null,
    longCachedInputUsdPerMTok: null,
    longOutputUsdPerMTok: null,
    ...body,
    updatedBy: 'admin',
  };
  if (previous) Object.assign(previous, p);
  else prices.push(p);
  return { updated: true };
}
price({
  model: 'gpt-5.4',
  inputUsdPerMTok: 2.5,
  cachedInputUsdPerMTok: 0.25,
  outputUsdPerMTok: 15,
  longContextTokens: 272000,
  longInputUsdPerMTok: 5,
  longCachedInputUsdPerMTok: 0.5,
  longOutputUsdPerMTok: 22.5,
});
price({ model: 'gpt-5-mini', inputUsdPerMTok: 0.25, cachedInputUsdPerMTok: 0.025, outputUsdPerMTok: 2 });
price({ model: 'text-embedding-3-small', inputUsdPerMTok: 0.02, cachedInputUsdPerMTok: 0, outputUsdPerMTok: 0 });
const brokerKeys = [];
const brokerSecret = (k) => k.prefix + '-preview-only-' + k.id;
function brokerKey(body) {
  const id = 'bk' + brokerKeys.length,
    prefix = 'sk-mock-' + id;
  const k = {
    id,
    prefix,
    active: true,
    viewable: true,
    profileManaged: false,
    weeklyBudgetUsd: 25,
    rpm: 30,
    allowedModels: ['gpt-5.4'],
    maxOutputTokens: 8192,
    expiresAt: null,
    createdAt: iso(Date.now()),
    createdBy: 'admin',
    spentUsd: 0,
    callsThisWeek: 0,
    memberId: null,
    ...body,
  };
  brokerKeys.push(k);
  return { id, prefix, key: brokerSecret(k) };
}
brokerKey({ name: 'Session summaries', purpose: 'session_summary', allowedModels: ['gpt-5-mini'], createdAt: ago(40) });
brokerKey({ name: 'Admin fallback', purpose: 'member_fallback', memberId: 'm0', profileManaged: true, createdAt: ago(40) });
brokerKey({
  name: 'Aditi · search prototype',
  purpose: 'member_direct',
  memberId: 'm1',
  allowedModels: ['gpt-5.4', 'text-embedding-3-small'],
  createdAt: ago(10),
});
brokerKey({ name: 'Retired evaluation', purpose: 'other', active: false, createdAt: ago(40) });
const calls = Array.from({ length: 90 }, (_, i) => {
  const k = brokerKeys[i % 3],
    summary = i % 3 === 0,
    embedding = i % 6 === 2;
  const model = embedding ? 'text-embedding-3-small' : k.allowedModels[0];
  const p = prices.find((p) => p.model === model),
    inputTokens = 2000 + i * 79,
    outputTokens = embedding ? 0 : 500 + i * 7;
  const costUsd = (inputTokens * p.inputUsdPerMTok + outputTokens * p.outputUsdPerMTok) / 1e6;
  const createdAt = iso(now - (i + 1) * Math.min(hour, (now - monday) / 91));
  k.callsThisWeek++;
  k.spentUsd += costUsd;
  return {
    id: 'call-' + i,
    createdAt,
    keyId: k.id,
    keyName: k.name,
    purpose: k.purpose,
    memberId: k.memberId,
    model,
    streaming: !summary && !embedding,
    state: 'settled',
    statusCode: 200,
    reservedUsd: costUsd * 2,
    costUsd,
    inputTokens,
    cachedInputTokens: 0,
    outputTokens,
    durationMs: 450 + i * 59,
    errorType: null,
  };
});
profiles[1].spentUsd = brokerKeys[1].spentUsd;
const budget = (weeklyCapUsd, spentUsd) => ({
  ...week,
  weeklyCapUsd,
  spentUsd,
  remainingUsd: Math.max(0, weeklyCapUsd - spentUsd),
});
const broker = {
  realKeyConfigured: true,
  upstreamHost: 'api.openai.com',
  ...budget(
    100,
    sum(calls, (c) => c.costUsd),
  ),
  settings: { ...audit },
  keys: brokerKeys,
  prices,
};
get('/admin/broker/state', () => broker);
get('/admin/broker/calls', ({ q }) => calls.filter((c) => !q.keyId || q.keyId === c.keyId).slice(0, q.limit || 100));
get('/admin/broker/keys/:brokerId/secret', ({ brokerId }) => ({ key: brokerSecret(find(brokerKeys, brokerId)) }));
post('/admin/broker/keys', ({ body }) => brokerKey(body), 201);
patch('/admin/broker/keys/:brokerId', ({ brokerId, body }) => {
  const k = find(brokerKeys, brokerId);
  Object.assign(k, body);
  if (k.purpose === 'member_direct' && !k.active) {
    const owner = accounts.find((a) => a.member_id === k.memberId);
    const review = reviews.find((r) => r.username === owner?.username);
    if (review) review.request.state = 'revoked';
  }
  return { updated: true };
});
put('/admin/broker/settings', ({ body }) => {
  Object.assign(broker, budget(body.weeklyCapUsd, broker.spentUsd));
  broker.settings.updatedAt = iso(Date.now());
  return { updated: true };
});
put('/admin/broker/prices', ({ body }) => price(body));
del('/admin/broker/prices/:model', ({ model }) => {
  const i = prices.findIndex((p) => p.model === model);
  if (i >= 0) prices.splice(i, 1);
  return { deleted: true };
});
const summaryApi = {
  keyConfigured: true,
  summariesEnabled: true,
  summaryModel: 'gpt-5-mini',
  inputUsdPerMTok: 0.25,
  cachedInputUsdPerMTok: 0.025,
  outputUsdPerMTok: 2,
  ...audit,
  ...budget(25, brokerKeys[0].spentUsd),
  recent: calls
    .filter((c) => c.purpose === 'session_summary')
    .map(({ createdAt, purpose, model, state, reservedUsd, costUsd, inputTokens, cachedInputTokens, outputTokens }) => ({
      createdAt,
      purpose,
      model,
      state,
      reservedUsd,
      costUsd,
      inputTokens,
      cachedInputTokens,
      outputTokens,
    })),
};
get('/admin/openai-api', () => summaryApi);
put('/admin/openai-api', ({ body }) =>
  Object.assign(summaryApi, body, budget(body.weeklyCapUsd, summaryApi.spentUsd), { updatedAt: iso(Date.now()) }),
);

const reviews = ['active', 'pending', 'approved_awaiting_provisioning', 'rejected', 'revoked'].map((state, i) => ({
  username: accounts[i + 1].username,
  displayName: accounts[i + 1].display_name,
  request: {
    id: 'v' + i,
    state,
    reason: 'Build a semantic search prototype for our engineering handbook.',
    requestedAt: ago(12),
    decidedAt: state === 'pending' ? null : ago(10),
  },
}));
const directKey = (memberId) => brokerKeys.findLast((k) => k.memberId === memberId && k.purpose === 'member_direct');
function virtualStatus({ account }) {
  const request = reviews.find((r) => r.username === account.username)?.request ?? null;
  return { state: request?.state ?? 'none', request };
}
get('/portal/api/virtual-key-requests', virtualStatus);
post(
  '/portal/api/virtual-key-requests',
  (ctx) => {
    const {
      account: { username, display_name: displayName },
      body,
    } = ctx;
    const request = {
      id: randomUUID(),
      state: 'pending',
      reason: body.reason,
      requestedAt: iso(Date.now()),
      decidedAt: null,
    };
    const row = reviews.find((r) => r.username === username);
    if (row) row.request = request;
    else reviews.push({ username, displayName, request });
    return virtualStatus(ctx);
  },
  201,
);
get('/portal/api/virtual-key-requests/key', ({ memberId }) => {
  const key = directKey(memberId);
  if (!key?.active) throw Object.assign(new Error('No active virtual key'), { status: 404 });
  return { key: brokerSecret(key) };
});
get('/portal/api/virtual-key-requests/embedding-usage', ({ memberId }) =>
  group(
    calls.filter((c) => c.memberId === memberId && c.model.startsWith('text-embedding')),
    (c) => c.model,
    (model, rows) => {
      const totalTokens = sum(rows, (c) => c.inputTokens);
      return { model, requests: rows.length, items: rows.length * 3, promptTokens: totalTokens, totalTokens };
    },
  ),
);
get('/admin/virtual-key-requests', ({ q }) => reviews.filter((r) => r.request.state === (q.state || 'pending')));
for (const action of ['decision', 'provision', 'revoke'])
  post('/admin/virtual-key-requests/:reviewId/' + action, ({ reviewId, body }) => {
    const { request, username } = reviews.find((r) => r.request.id === reviewId);
    const memberId = accounts.find((a) => a.username === username).member_id;
    request.decidedAt = iso(Date.now());
    if (action === 'decision') {
      request.state = body.approve ? 'approved_awaiting_provisioning' : 'rejected';
      return request;
    }
    if (action === 'provision') {
      brokerKey({ name: username + ' direct', memberId, purpose: 'member_direct', ...body });
      request.state = 'active';
    } else {
      const k = directKey(memberId);
      if (k) k.active = false;
      request.state = 'revoked';
    }
    return { state: request.state };
  });

function observed(rows) {
  return {
    requests: rows.length,
    usageObserved: sum(rows, (r) => +r.usage_seen),
    usageComplete: sum(rows, (r) => +r.usage_complete),
    reportedTokens: sum(rows, tokens),
  };
}
function quota(filter) {
  const plans = deployments.filter((d) => d.kind !== 'broker' && (!filter || provider(d) === filter));
  const accounts = plans.map((d) => ({
    provider: provider(d),
    account: d.account,
    name: d.name,
    reservedFor: members.find((m) => m.id === d.reservedFor)?.name ?? null,
    reservedExclusive: d.reservedExclusive,
  }));
  const windows = plans.flatMap((d) => {
    const claude = d.kind === 'anthropic';
    return (claude ? ['five_hour', 'seven_day', 'seven_day_fable'] : ['seven_day']).map((bucket, i) => {
      const session = bucket === 'five_hour';
      const startsAt = iso(now - (session ? 4 * hour : 5 * day)),
        resetsAt = iso(now + (session ? hour : 2 * day)),
        observedAt = iso(now - 60000);
      const rows = requests.filter(
        (r) =>
          r.upstream_account === d.account &&
          r.started_at >= startsAt &&
          r.started_at < observedAt &&
          (i !== 2 || r.model.includes('fable')),
      );
      const total = observed(rows);
      return {
        provider: provider(d),
        account: d.account,
        bucket,
        modelScope: i === 2 ? 'fable' : 'all_models',
        usedPercent: d.usedPercent === null ? null : Math.round(d.usedPercent * [1, 0.8, 0.35][i]),
        observedAt,
        resetsAt,
        source: claude ? 'upstream_headers_v1' : 'codex_headers_v1',
        freshness: 'recent',
        startsAt,
        gatewayThrough: observedAt,
        ...total,
        members: group(
          rows,
          (r) => r.member_id,
          (memberId, list) => ({
            memberId,
            name: list[0].name,
            ...observed(list),
            gatewayTokenSharePercent: total.reportedTokens ? (100 * sum(list, tokens)) / total.reportedTokens : null,
            allowanceUsedPercent: null,
          }),
        ),
      };
    });
  });
  const apiKey =
    filter === 'anthropic'
      ? null
      : {
          ...week,
          weeklyCapUsd: broker.weeklyCapUsd,
          calls: calls.length,
          failedCalls: 0,
          spentUsd: broker.spentUsd,
          keys: brokerKeys
            .filter((k) => k.callsThisWeek)
            .map((k) => ({
              keyId: k.id,
              name: k.name,
              purpose: k.purpose,
              memberName: members.find((m) => m.id === k.memberId)?.name ?? null,
              calls: k.callsThisWeek,
              failedCalls: 0,
              spentUsd: k.spentUsd,
              weeklyBudgetUsd: k.weeklyBudgetUsd,
              lastCallAt: calls.find((c) => c.keyId === k.id).createdAt,
            })),
        };
  return { generatedAt, outsideUsage: 'unknown', windows, apiKey, accounts };
}
get('/admin/quota-usage', ({ q }) => quota(q.provider));
get('/admin/accounting', ({ q }) => {
  const from = ago(q.days || 7),
    rows = requests.filter(
      (r) =>
        r.started_at >= from && (!q.provider || q.provider === r.provider) && (!q.memberId || q.memberId === r.member_id),
    );
  function priced(items) {
    const counts = observed(items);
    return {
      ...counts,
      knownValueUsd: sum(items, value),
      pricedRequests: counts.usageComplete,
      partiallyPricedRequests: 0,
      unpricedRequests: items.length - counts.usageComplete,
    };
  }
  const { requests: requestCount, reportedTokens, ...stats } = priced(rows);
  const snapshots = quota(q.provider).windows.map((w) => ({
    id: w.account + '-' + w.bucket,
    provider: w.provider,
    upstream_account: w.account,
    bucket: w.bucket,
    used_percentage: w.usedPercent,
    resets_at: w.resetsAt,
    observed_at: w.observedAt,
    source: w.source,
    trusted: true,
    state: 'available',
    ageSeconds: 60,
  }));
  return {
    from,
    to: generatedAt,
    generatedAt,
    summary: { requestCount, ...stats },
    members: group(
      rows,
      (r) => r.member_id,
      (memberId, list) => ({
        memberId,
        name: list[0].name,
        ...priced(list),
        observedTokenSharePercent: reportedTokens ? (100 * sum(list, tokens)) / reportedTokens : null,
      }),
    ),
    categories: group(
      rows,
      (r) => r.work_category,
      (category, list) => ({
        category,
        requests: list.length,
        reportedTokens: sum(list, tokens),
        knownValueUsd: sum(list, value),
      }),
    ),
    stepSeconds: q.days === '1' ? 3600 : 86400,
    timeline: group(rows, (r) => bucketStart(Date.parse(r.started_at), q.days === '1' ? hour : day) + '|' + r.work_category, (key, list) => ({ bucket: Number(key.split('|')[0]) / 1000, category: list[0].work_category, requests: list.length, reportedTokens: sum(list, tokens), knownValueUsd: sum(list, value) })),
    quota: { state: 'available', snapshots },
    notes: [
      'Member percentages are shares of recorded tokens, not shares of subscription allowance.',
      'Known subtotals exclude unpriced components.',
    ],
  };
});
function counts(rows) {
  const failed = rows.filter((r) => r.status_code >= 400).length;
  return { ...totals(rows), failed, completed: rows.length - failed, pending: 0 };
}
function timings(rows, summary = false) {
  const fields = {};
  for (const key of summary ? ['duration'] : ['duration', 'first_byte']) {
    const values = rows.map((r) => r[key + '_ms']).sort((a, b) => a - b);
    for (const p of [50, 95, 99]) fields[key + '_p' + p] = values[Math.floor((values.length * p) / 100)] ?? null;
  }
  return fields;
}
get('/admin/metrics', ({ q }) => {
  const hours = Number(q.hours || 6),
    stepSeconds = { 1: 60, 6: 300, 24: 900, 168: 3600 }[hours] || 900;
  const rows = recent(hours / 24).reverse();
  const bucket = (r) => bucketStart(Date.parse(r.started_at), stepSeconds * 1000) / 1000;
  const top = (items) => items.sort((a, b) => b.requests - a.requests).slice(0, 10);
  const {
    input_tokens,
    output_tokens,
    cache_creation_input_tokens: cache_write_tokens,
    cache_read_input_tokens: cache_read_tokens,
  } = counters(rows);
  return {
    from: ago(hours / 24),
    to: generatedAt,
    stepSeconds,
    mode: q.mode || 'all',
    summary: {
      ...counts(rows),
      ...timings(rows, true),
      input_tokens,
      output_tokens,
      cache_write_tokens,
      cache_read_tokens,
      usage_observed: observed(rows).usageObserved,
      truncated: 0,
      metadata_only: 0,
    },
    traffic: group(rows, bucket, (bucket, list) => ({ bucket, ...counts(list) })),
    timings: group(
      rows,
      (r) => bucket(r) + '/' + r.model,
      (_, list) => ({ bucket: bucket(list[0]), model: list[0].model, ...timings(list) }),
    ),
    errors: group(
      rows.filter((r) => r.status_code >= 400),
      (r) => r.status_code,
      (code, list) => ({ code: String(code), state: list[0].state, requests: list.length }),
    ),
    topMembers: top(
      group(
        rows,
        (r) => r.member_id,
        (id, list) => ({ id, label: list[0].name, ...totals(list) }),
      ),
    ),
    topModels: top(
      group(
        rows,
        (r) => r.model,
        (label, list) => ({ label, ...totals(list) }),
      ),
    ),
  };
});
get('/admin/status', () => {
  const { started_at, model, state, status_code } = requests[0];
  return {
    mode,
    credentialConfigured: true,
    subscriptionCompatibility: 'generation observed',
    lastSuccessfulGeneration: { started_at, model },
    latestGeneration: { started_at, state, status_code },
    runtime: '25.0.1',
    limits: 'shared PostgreSQL admission',
    thread: 'virtual',
    fullCapture: false,
    capturePolicy: 'bounded redacted capture; best effort after admission',
    auditReady: true,
    detailRetentionDays: 30,
    timescaleEnabled: true,
  };
});
const checks = [
  ['gateway', 'Gateway readiness'],
  ['prometheus', 'Gateway metrics collection'],
  ['worker_ready', 'Audit worker readiness'],
  ['worker_lag', 'Audit projection lag', 2, 'records'],
  ['worker_backlog', 'Audit worker keeping up', 0, 'records'],
  ['audit_guard', 'Audit admission guard'],
  ['upstream_auth', 'Upstream authentication responses', 0, 'responses / 10 min'],
  ['disk', 'Workspace disk headroom', 173, 'GiB free'],
  ['backup', 'Latest backup', 3, 'hours'],
  ['restore', 'Latest restore rehearsal', 56, 'hours'],
  ['backup_capacity', 'Backup capacity headroom'],
  ['body_integrity', 'Stored request bodies rebuild exactly', 415, 'rows / hour'],
  ['growth_runway', 'Days until storage limits', 145, 'days'],
  ['offsite_backup', 'Latest off-site backup copy', 4, 'hours'],
  ['offsite_archive', 'Off-site archive of old days', 18, 'hours'],
  ['wal_backup', 'Continuous backup', 1.4, 'minutes'],
  ['codex_logins', 'Codex logins', 212, 'hours left'],
].map(([id, label, value = null, unit = '']) => ({
  id,
  label,
  value,
  unit,
  state: 'ok',
  consecutiveFailures: 0,
  alerting: false,
}));
get('/admin/operations', () => ({ generatedAt: iso(Date.now()), status: 'ok', stale: false, checks }));
get('/admin/recovery', () => ({ generatedAt, status: 'healthy', action: 'none', failedChecks: [], stale: false }));
get('/admin/backup-capacity', () => ({
  generatedAt,
  archiveObservedAt: ago(0.1),
  status: 'ok',
  stale: false,
  rows: ['archive', 'database', 'store', 'backup_free', 'docker_free'].map((id, i) => {
    const usedBytes = [42, 18, 65, 76, 51][i] * 2 ** 30,
      limitBytes = 200 * 2 ** 30,
      reserveBytes = 20 * 2 ** 30;
    return { id, usedBytes, limitBytes, reserveBytes, remainingBytes: limitBytes - usedBytes - reserveBytes, state: 'ok' };
  }),
}));
post('/admin/operations/stream-probe', ({ res, q }) => {
  const [total, interval] = q.profile === 'deployment' ? [71, 500] : [16, 200];
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Control-Usage-Release': 'preview' });
  const start = Date.now();
  let sequence = 0;
  function send() {
    const complete = sequence === total - 1;
    res.write('data: ' + JSON.stringify({ sequence, total, serverElapsedMs: Date.now() - start, complete }) + '\n\n');
    sequence++;
    if (complete) res.end();
  }
  const timer = setInterval(send, interval);
  res.on('close', () => clearInterval(timer));
  send();
});

const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
};
async function serveStatic(path, res) {
  const admin = path === '/manage' || path === '/manage/';
  const file = path === '/' ? 'index.html' : path.slice(1);
  if (file.startsWith('/') || !/^[\w./-]+$/.test(file) || file.split('/').includes('..')) return false;
  const source = admin
    ? resolve(build, 'admin/manage.html')
    : file === 'assets/vimal-code.svg'
      ? resolve(resources, 'static', file)
      : resolve(build, 'static', file);
  try {
    const bytes = await readFile(source);
    res.writeHead(200, { 'Content-Type': types[extname(source)] || 'application/octet-stream' });
    res.end(bytes);
    return true;
  } catch (error) {
    if (['ENOENT', 'EISDIR', 'ENOTDIR'].includes(error.code)) return false;
    throw error;
  }
}
function json(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(value));
}
export const server = createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const { pathname: path, searchParams } = new URL(req.url, 'http://127.0.0.1');
    const { method } = req;
    if (method === 'GET' && ['/__as/admin', '/__as/member'].includes(path)) {
      const role = path.split('/').at(-1);
      res.writeHead(302, {
        'Set-Cookie': 'preview_role=' + role + '; Path=/; HttpOnly; SameSite=Lax',
        Location: role === 'admin' ? '/manage' : '/',
      });
      return res.end();
    }
    const match = routes.find((r) => r.method === method && r.pattern.test(path));
    if (!match) {
      if (method === 'GET' && (await serveStatic(path, res))) return;
      console.log('UNMOCKED ' + method + ' ' + path);
      return json(res, 501, { error: 'Unmocked endpoint' });
    }
    if (method !== 'GET' && req.headers['x-csrf-token'] !== csrfToken)
      return json(res, 403, { error: 'Invalid CSRF token' });
    const account = accounts[/(?:^|;\s*)preview_role=member(?:;|$)/.test(req.headers.cookie || '') ? 1 : 0];
    const params = Object.fromEntries(
      Object.entries(match.pattern.exec(path).groups || {}).map(([k, v]) => [k, decodeURIComponent(v)]),
    );
    req.setEncoding('utf8');
    let raw = '';
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 1048576) return json(res, 413, { error: 'Request too large' });
    }
    const body = raw ? JSON.parse(raw) : {};
    const result = await match.handle({
      account,
      memberId: account.member_id,
      ...params,
      body,
      q: Object.fromEntries(searchParams),
      res,
    });
    if (res.headersSent) return;
    if (method !== 'GET' && path.startsWith('/admin/')) {
      const action = match.path
        .split('/')
        .filter((part) => part && part !== 'admin' && part !== 'api' && !part.startsWith(':'))
        .join('.');
      actions.unshift({
        id: randomUUID(),
        actor_id: account.id,
        action: action + '.' + method.toLowerCase(),
        target_id: Object.values(params).at(-1) ?? result?.id ?? result?.member?.id ?? 'settings',
        details_json: '{}',
        occurred_at: iso(Date.now()),
      });
    }
    if (result === undefined) {
      res.writeHead(204);
      res.end();
    } else json(res, match.status, result);
  } catch (error) {
    const status = error.status || (error instanceof SyntaxError || error instanceof URIError ? 400 : 500);
    if (status === 500) console.error(error);
    if (!res.headersSent) json(res, status, { error: error.message });
    else res.destroy();
  }
});
if (import.meta.main ?? (process.argv[1] && (await realpath(process.argv[1])) === fileURLToPath(import.meta.url))) {
  server.listen(Number(process.env.PORT || 5178), '127.0.0.1', () => {
    const url = 'http://127.0.0.1:' + server.address().port;
    console.log('Admin  ' + url + '/__as/admin');
    console.log('Member ' + url + '/__as/member');
  });
}
