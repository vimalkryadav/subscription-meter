import http from 'node:http';
import { duplexPair } from 'node:stream';
// Run after npm run build. Use a private, ephemeral server so QA sessions are untouched.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readdir, readFile } from 'node:fs/promises';
import { routes, server } from './fixtures/mock-server.mjs';

const src = new URL('../src/', import.meta.url);
const literals = new Set();
for (const file of await readdir(src, { recursive: true })) {
  if (!/\.tsx?$/.test(file)) continue;
  const text = await readFile(new URL(file, src), 'utf8');
  for (const [, path] of text.matchAll(/['"`](\/(?:admin|portal\/api)\/[\w/-]+)/g)) {
    literals.add(path);
    assert(
      routes.some((r) => (path.endsWith('/') ? r.path.startsWith(path) : r.pattern.test(path))),
      file + ': missing ' + path,
    );
  }
}
// Expressions built from variables, conditional prefixes, and concatenated suffixes.
// Independent of the server registry so dropping a handler also fails this check.
const dynamic = [
  [
    'GET',
    '/admin/usage-overview /portal/api/usage-overview /admin/request-search/x/summary /admin/request-search/x/content /admin/requests/x/events /admin/requests/x/export /admin/requests/x/accounting /admin/accounts/x/sessions /admin/members/x/key /admin/api/members/x/keys /admin/broker/keys/x/secret',
  ],
  [
    'POST',
    '/portal/api/login /portal/api/register /admin/api/managed-members/x /admin/api/portal-accounts/x/enable /admin/api/portal-accounts/x/disable /admin/key-requests/x/decision /admin/key-requests/x/revoke /admin/api/profiles/x/assign /admin/api/profiles/x/archive /admin/api/profiles/x/duplicate /admin/routing/deployments/x /admin/virtual-key-requests/x/decision /admin/virtual-key-requests/x/provision /admin/virtual-key-requests/x/revoke',
  ],
  ['PUT', '/admin/api/connectors/x /admin/api/keys/x/y/profile /admin/api/profiles/x /admin/routing/deployments/x'],
  ['PATCH', '/admin/requests/x/classification /admin/broker/keys/x'],
  [
    'DELETE',
    '/admin/accounts/x/sessions /admin/accounts/x/sessions/y /admin/members/x /admin/api/managed-members/x /admin/routing/deployments/x /admin/broker/prices/x',
  ],
];
for (const base of ['/portal/api/gateway-keys', '/admin/api/managed-keys/x']) {
  dynamic.push(['POST', base + ' ' + base + '/y/rotate'], ['PATCH', base + '/y'], ['DELETE', base + '/y']);
}
for (const [method, paths] of dynamic)
  for (const path of paths.split(' ')) {
    assert(
      routes.some((r) => r.method === method && r.pattern.test(path)),
      method + ' ' + path,
    );
  }

const run = promisify(execFile);
const listening = await new Promise((resolve, reject) => {
  server.once('error', (error) => (error.code === 'EPERM' ? resolve(false) : reject(error)));
  server.listen(0, '127.0.0.1', () => resolve(true));
});
// Sandboxed runners may prohibit listen(). Still exercise HTTP parsing and streaming.
async function request(path, { method = 'GET', cookie, token, body, expected } = {}) {
  const headers = { Connection: 'close', 'Content-Type': 'application/json' };
  if (cookie) headers.Cookie = cookie;
  if (token) headers['X-CSRF-Token'] = token;
  const data = method === 'DELETE' ? undefined : JSON.stringify(body);
  let status, payload;
  if (listening) {
    const args = ['-qsS', '--noproxy', '*', '--max-time', '12', '-X', method, '-w', '%{http_code}'];
    for (const [key, value] of Object.entries(headers)) args.push('-H', key + ': ' + value);
    if (data) args.push('-d', data);
    if (expected === 302) args.push('-i');
    const { stdout } = await run('curl', [...args, 'http://127.0.0.1:' + server.address().port + path], {
      maxBuffer: 5_000_000,
    });
    status = Number(stdout.slice(-3));
    payload = stdout.slice(0, -3);
  } else {
    const [client, peer] = duplexPair();
    server.emit('connection', peer);
    const response = await new Promise((resolve, reject) => {
      http
        .request({ path, method, headers, createConnection: () => client }, resolve)
        .on('error', reject)
        .end(data);
    });
    status = response.statusCode;
    payload =
      expected === 302
        ? 'Set-Cookie: ' + response.headers['set-cookie'] + '\r\nLocation: ' + response.headers.location + '\r\n'
        : '';
    for await (const chunk of response) payload += chunk.toString();
  }
  assert(
    expected ? status === expected : status >= 200 && status < 300,
    method + ' ' + path + ' returned ' + status + ' ' + payload.slice(0, 180),
  );
  return payload;
}
const member = { cookie: 'preview_role=member' };
try {
  const assets = new Set();
  for (const path of ['/', '/manage', '/manage/']) {
    const html = await request(path);
    assert.match(html, /id="root"/);
    for (const [, url] of html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)) assets.add(url);
  }
  const chunks = await readdir(new URL('../../target/frontend-resources/static/assets/react/', import.meta.url));
  assert(chunks.some((name) => name.startsWith('AdminGuide-') && name.endsWith('.js')));
  for (const file of chunks) assets.add('/assets/react/' + file);
  for (const path of assets) assert((await request(path)).length);
  for (const role of ['admin', 'member']) {
    const redirect = await request('/__as/' + role, { expected: 302 });
    assert.match(redirect, new RegExp('Set-Cookie: preview_role=' + role));
    assert(redirect.includes('Location: ' + (role === 'admin' ? '/manage' : '/') + '\r\n'));
  }
  const { csrfToken, user } = JSON.parse(await request('/portal/api/session'));
  assert.equal(user.role, 'admin');
  assert.equal(JSON.parse(await request('/portal/api/session', member)).user.role, 'member');
  const auth = { token: csrfToken, ...member };
  const ids = {
    memberId: 'm3',
    keyId: 'm3',
    approvalId: 'approval-a13',
    accountId: 'a3',
    ref: 'desktop',
    profileId: 'admin',
    connectorId: 'gmail',
    requestId: 'req-10000',
    deploymentId: 'qa-plan',
    brokerId: 'bk2',
    model: 'gpt-5-mini',
    reviewId: 'v1',
  };
  const bodies = {
    '/admin/api/connectors/:connectorId': { enabled: false },
    '/admin/api/profiles/:profileId/assign': { keys: [{ memberId: 'm3', keyId: 'm3' }] },
    '/admin/api/keys/:memberId/:keyId/profile': { profileId: 'default' },
    '/admin/requests/:requestId/classification': { category: 'review' },
    '/admin/broker/settings': { weeklyCapUsd: 150 },
    '/admin/broker/prices': { model: 'qa-model', inputUsdPerMTok: 1, cachedInputUsdPerMTok: 0, outputUsdPerMTok: 2 },
    '/admin/broker/keys': { name: 'QA broker', purpose: 'other' },
    '/admin/broker/keys/:brokerId': { active: false },
    '/admin/openai-api': { weeklyCapUsd: 12 },
    '/admin/members': { name: 'QA member' },
    '/admin/members/:memberId/limits': { rpm: 80, concurrency: 4 },
    '/admin/api/profiles': { name: 'QA profile', allowedDeployments: ['claude-primary'] },
    '/admin/routing/deployments/:deploymentId': { name: 'QA plan', kind: 'codex', account: 'qa' },
    '/admin/key-requests/:approvalId/decision': { approve: true },
    '/portal/api/key-requests': { reason: 'QA access' },
    '/portal/api/virtual-key-requests': { reason: 'QA embeddings' },
  };
  const read = async (path) => JSON.parse(await request(path));
  const overview = await read('/admin/usage-overview');
  const report = await read('/admin/accounting?days=30');
  assert.equal(
    report.summary.requestCount,
    overview.own.reduce((n, t) => n + t.requests, 0),
  );
  assert.equal(
    report.summary.requestCount,
    report.members.reduce((n, m) => n + m.requests, 0),
  );
  const page = await read('/admin/request-search?limit=2');
  const next = await read('/admin/request-search?limit=2&cursor=' + page.nextCursor);
  assert.equal(page.items.length, 2);
  assert(!next.items.some((r) => page.items.some((first) => r.id === first.id)));
  const id = page.items[0].id;
  const summary = await read('/admin/request-search/' + id + '/summary');
  for (const section of ['input', 'output', 'headers']) {
    const content = await read(
      '/admin/request-search/' + id + '/content?startedAt=' + summary.capture_version + '&section=' + section,
    );
    assert.equal(content.startedAt, summary.capture_version);
    assert.equal(content.section, section.toUpperCase());
  }
  assert.equal((await read('/admin/requests/' + id + '/events')).length, summary.event_count);
  // Read all initial fixtures before exercising mutations.
  for (const { method, path } of [...routes].sort((a, b) => (a.method !== 'GET') - (b.method !== 'GET'))) {
    const url = path.replace(/:(\w+)/g, (_, key) => (path.startsWith('/portal/') ? 'm1' : ids[key]));
    const opts = { method, ...(path.startsWith('/portal/') ? member : {}) };
    if (method !== 'GET') {
      await request(url, { method, expected: 403 });
      opts.token = csrfToken;
      opts.body = bodies[path] ?? (path.includes('keys') ? { label: 'QA laptop' } : {});
    }
    const payload = await request(url, opts);
    if (path.endsWith('/stream-probe')) {
      const events = payload
        .trim()
        .split('\n\n')
        .map((line) => JSON.parse(line.slice(6)));
      assert.equal(events.length, 16);
      assert.equal(events.at(-1).complete, true);
      assert(events.at(-1).serverElapsedMs >= 2500);
    } else if (payload) JSON.parse(payload);
  }
  const base = '/portal/api/gateway-keys';
  const issued = JSON.parse(await request(base, { ...auth, method: 'POST', body: { label: 'Verification' } }));
  assert(issued.key);
  const keyPath = base + '/' + issued.gatewayKey.id;
  const rotated = JSON.parse(await request(keyPath + '/rotate', { ...auth, method: 'POST' }));
  assert.notEqual(issued.key, rotated.key);
  await request(keyPath, { ...auth, method: 'DELETE' });
  assert.equal(JSON.parse(await request(base, member)).keys.find((k) => k.id === issued.gatewayKey.id).active, false);
  assert(!JSON.parse(await request('/portal/api/connectors')).some((c) => c.id === 'gmail'));
  console.log(
    listening ? 'curl over loopback' : 'In-process HTTP (listen denied)',
    literals.size +
      ' source path literals, ' +
      routes.length +
      ' API routes (' +
      routes.filter((r) => r.method !== 'GET').length +
      ' CSRF checks), 3 HTML paths, ' +
      assets.size +
      ' assets, both roles, key lifecycle and quick SSE passed.',
  );
} finally {
  server.close();
}
