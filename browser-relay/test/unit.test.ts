import { it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CdpBridge, type CdpMessage } from '../src/cdpBridge.js';
import { inlineFiles } from '../src/agentSession.js';
import { summarize } from '../src/audit.js';
import { bearer, keyHash } from '../src/auth.js';

/** A stand-in for the extension: records what the relay asks of it. */
function fakeLink() {
  const calls: [string, unknown[]][] = [];
  let nextTab = 100;
  const link = {
    open: true,
    async send(method: string, params: unknown[]) {
      calls.push([method, params]);
      if (method === 'chrome.tabs.create') return { id: nextTab++ };
      if (method === 'chrome.debugger.sendCommand' && params[1] === 'Target.getTargetInfo')
        return { targetInfo: { targetId: 'T' + (params[0] as any).tabId, type: 'page', url: 'about:blank', title: '' } };
      return { echoed: params };
    },
  };
  return { link: link as any, calls };
}

it('emulates browser-level targets and routes page commands to the right tab', async () => {
  const { link, calls } = fakeLink();
  const bridge = new CdpBridge(link);
  const sent: CdpMessage[] = [];
  bridge.connect(m => sent.push(m));
  bridge.onEvent('tabs.added', { tabId: 7 });
  assert.equal((await bridge.handle({ id: 1, method: 'Browser.getVersion' })).result.protocolVersion, '1.3');
  assert.deepEqual((await bridge.handle({ id: 2, method: 'Target.setAutoAttach', params: { autoAttach: true } })).result, {});
  const attached = sent.find(m => m.method === 'Target.attachedToTarget');
  assert.equal(attached?.params.targetInfo.targetId, 'T7');
  const session = attached!.params.sessionId;
  await bridge.handle({ id: 3, sessionId: session, method: 'Runtime.evaluate', params: { expression: '1' } });
  assert.deepEqual(calls.at(-1), ['chrome.debugger.sendCommand', [{ tabId: 7 }, 'Runtime.evaluate', { expression: '1' }]]);
  // Child sessions (iframes, workers) keep their id and go through their owning tab.
  bridge.onEvent('debugger.event', { source: { tabId: 7 }, method: 'Target.attachedToTarget', params: { sessionId: 'child-1' } });
  await bridge.handle({ id: 4, sessionId: 'child-1', method: 'Runtime.enable' });
  assert.deepEqual(calls.at(-1)?.[1][0], { tabId: 7, sessionId: 'child-1' });
  // Unknown sessions are refused, not sent to some other tab.
  assert.match((await bridge.handle({ id: 5, sessionId: 'nope', method: 'Runtime.enable' })).error!.message, /Unknown session/);
  // New targets open as tabs through the extension and are attached.
  const created = await bridge.handle({ id: 6, method: 'Target.createTarget', params: { url: 'https://example.com' } });
  assert.equal(created.result.targetId, 'T100');
  assert.deepEqual(calls.find(c => c[0] === 'chrome.tabs.create')?.[1], [{ url: 'https://example.com', active: true }]);
  // A tab leaving the group disappears for Playwright.
  bridge.onEvent('tabs.removed', { tabId: 7 });
  assert.equal(sent.at(-1)?.method, 'Target.detachedFromTarget');
  assert.match((await bridge.handle({ id: 7, sessionId: session, method: 'Runtime.enable' })).error!.message, /Unknown session/);
});

it('ignores debugger events from tabs that are not attached', () => {
  const { link } = fakeLink();
  const bridge = new CdpBridge(link);
  const sent: CdpMessage[] = [];
  bridge.connect(m => sent.push(m));
  bridge.onEvent('debugger.event', { source: { tabId: 999 }, method: 'Page.loadEventFired', params: {} });
  assert.equal(sent.length, 0);
});

it('puts snapshot text in the reply and never reads files outside the session folder', () => {
  const dir = mkdtempSync(join(tmpdir(), 'inline-'));
  writeFileSync(join(dir, 'page.yml'), '- button "Go" [ref=e2]');
  const result = inlineFiles({ content: [{ type: 'text', text: `- [Snapshot](${join(dir, 'page.yml')})\n- [Shot](${join(dir, 'a.png')})\n- [Secret](/etc/passwd)\n- [Trace](${join(dir, 't.zip')})` }] }, dir);
  const text = (result.content[0] as any).text as string;
  assert.match(text, /Snapshot:\n```yaml\n- button "Go" \[ref=e2\]\n```/);
  assert.match(text, /Shot \(attached\)/);
  assert.match(text, /\[Secret\]\(\/etc\/passwd\)/);
  assert.match(text, /Trace: kept on the relay/);
});

it('audit summaries never contain typed text', () => {
  const s = summarize({ target: 'e5', text: 'my password', fields: [{ value: 'x' }], url: 'https://a.example/' });
  assert.match(s, /target=e5/);
  assert.match(s, /text=<hidden>/);
  assert.match(s, /fields=<hidden>/);
  assert.doesNotMatch(s, /my password/);
});

it('reads bearer keys and hashes them like the gateway', () => {
  assert.equal(bearer('Bearer abc'), 'abc');
  assert.equal(bearer('Basic abc'), null);
  assert.equal(keyHash('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

it('names public relays with https in the download, local ones with http', async () => {
  const { Relay } = await import('../src/relay.js');
  const { StaticMemberAuth } = await import('../src/auth.js');
  const { MemoryAudit } = await import('../src/audit.js');
  const { resolve } = await import('node:path');
  const { inflateRawSync } = await import('node:zlib');
  const relay = new Relay({ port: 0, host: '127.0.0.1', auth: new StaticMemberAuth({}), audit: new MemoryAudit(), extensionDir: resolve(import.meta.dirname, '../../../browser-extension') });
  const port = await relay.start();
  try {
    const config = async (host?: string) => {
      const zip = Buffer.from(await (await fetch(`http://127.0.0.1:${port}/browser/extension.zip`, { headers: host ? { 'x-forwarded-host': host, 'x-forwarded-proto': 'http' } : {} })).arrayBuffer());
      const at = zip.indexOf('control-usage-browser/config.json');
      const start = at + 'control-usage-browser/config.json'.length, size = zip.readUInt32LE(at - 30 + 18);
      void inflateRawSync;
      return JSON.parse(zip.subarray(start, start + size).toString());
    };
    assert.equal((await config('team.trycloudflare.com')).relayUrl, 'https://team.trycloudflare.com/browser');
    assert.equal((await config()).relayUrl, `http://127.0.0.1:${port}/browser`);
  } finally { await relay.stop(); }
});

it('looks up both key types without caching successful or ambiguous credentials', async () => {
  const { PgMemberAuth } = await import('../src/auth.js');
  const owner = { id: 'owner', name: 'Owner' };
  const original = 'original-key-0123456789', extra = 'additional-key-0123456789';
  const keys = new Map([[keyHash(original), [owner]], [keyHash(extra), [owner]]]);
  const pool = { async query(sql: string, [digest]: [string]) {
    assert.match(sql, /gateway_key_active=TRUE/);
    assert.match(sql, /member_gateway_keys.*JOIN members/);
    assert.match(sql, /m.active=TRUE AND k.revoked_at IS NULL/);
    assert.match(digest, /^[0-9a-f]{64}$/);
    return { rows: keys.get(digest) ?? [] };
  } };
  const auth = new PgMemberAuth(pool as unknown as import('pg').Pool);
  assert.deepEqual(await auth.verify(original), owner);
  assert.deepEqual(await auth.verify(extra), owner);
  keys.set(keyHash(extra), [owner, owner]);
  assert.equal(await auth.verify(extra), null);
  keys.delete(keyHash(original));
  assert.equal(await auth.verify(original), null);
});

it('rejects revoked HTTP keys and blocks commands on an already-connected revoked extension', async () => {
  const { once } = await import('node:events');
  const { WebSocket } = await import('ws');
  const { Relay } = await import('../src/relay.js');
  const { MemoryAudit } = await import('../src/audit.js');
  const extensionKey = 'extra-key-0123456789', siblingKey = 'original-key-0123456789';
  const member = { id: 'member', name: 'Member' };
  const keys = new Set([keyHash(extensionKey), keyHash(siblingKey)]);
  const verifyHash = async (hash: string) => keys.has(hash) ? member : null;
  const relay = new Relay({ port: 0, host: '127.0.0.1', audit: new MemoryAudit(), auth: {
    verify: key => verifyHash(keyHash(key)), verifyHash,
  } });
  const port = await relay.start();
  const socket = new WebSocket(`ws://127.0.0.1:${port}/browser/extension`);
  try {
    await once(socket, 'open');
    const welcome = once(socket, 'message');
    socket.send(JSON.stringify({ method: 'hello', params: { key: extensionKey, protocol: 1, deviceId: 'test-device' } }));
    const [message] = await welcome;
    assert.equal(JSON.parse(message.toString()).method, 'welcome');
    const list = (key: string) => fetch(`http://127.0.0.1:${port}/browser/devices`, { headers: { authorization: `Bearer ${key}` } });
    assert.equal((await (await list(siblingKey)).json()).devices.length, 1);
    keys.delete(keyHash(extensionKey));
    assert.equal((await list(extensionKey)).status, 401);
    const [device] = relay.devices.list(member.id);
    const closed = once(socket, 'close');
    await assert.rejects(device.link.send('chrome.tabs.create'), /no longer authorized/);
    await closed;
    assert.equal((await (await list(siblingKey)).json()).devices.length, 0);
  } finally {
    socket.terminate();
    await relay.stop();
  }
});
