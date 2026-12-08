import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, type BrowserContext, type Worker } from 'playwright';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { Relay } from '../src/relay.js';
import { StaticMemberAuth } from '../src/auth.js';
import { MemoryAudit } from '../src/audit.js';

declare const chrome: any;
const EXTENSION = resolve(import.meta.dirname, '../../../browser-extension');
const ALICE = 'alice-key-0123456789', BOB = 'bob-key-0123456789';
const audit = new MemoryAudit();
const relay = new Relay({ port: 0, host: '127.0.0.1', extensionDir: EXTENSION, auth: new StaticMemberAuth({ [ALICE]: { id: 'alice', name: 'Alice' }, [BOB]: { id: 'bob', name: 'Bob' } }), audit });
let relayUrl = '', siteUrl = '';
let site: Server;
const browsers: BrowserContext[] = [];

const PAGES: Record<string, string> = {
  '/form': `<!doctype html><title>Form page</title><h1>Order form</h1>
    <label>Your name <input id="name" aria-label="Your name"></label>
    <button onclick="document.getElementById('out').textContent='Hello, '+document.getElementById('name').value">Submit</button>
    <p id="out">Not submitted</p><a href="/second">Go to second page</a> <a href="/popup" target="_blank">Open help</a>`,
  '/popup': `<!doctype html><title>Help popup</title><h1>Help</h1>`,
  '/second': `<!doctype html><title>Second page</title><h1>Second page</h1><p>Arrived.</p>`,
  '/private': `<!doctype html><title>Private page</title><h1>Not shared</h1>`,
};

async function launch(name: string, key = ALICE, extension = EXTENSION, withUrl = true): Promise<{ context: BrowserContext; worker: Worker }> {
  const context = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), 'relay-e2e-')), {
    channel: 'chromium', headless: true,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  browsers.push(context);
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  const settings: Record<string, string> = { key, name };
  if (withUrl) settings.relayUrl = relayUrl;
  await worker.evaluate(s => chrome.storage.local.set(s), settings);
  return { context, worker };
}

async function waitFor<T>(what: string, probe: () => T | undefined | false | Promise<T | undefined | false>, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > end) throw new Error('Timed out waiting for ' + what);
    await new Promise(r => setTimeout(r, 100));
  }
}

async function agent(key = ALICE) {
  const client = new Client({ name: 'e2e', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(relayUrl + '/mcp'), { requestInit: { headers: { Authorization: `Bearer ${key}` } } }));
  return client;
}

const call = async (client: Client, name: string, args: Record<string, unknown> = {}) =>
  await client.callTool({ name, arguments: args }) as CallToolResult;
const textOf = (r: CallToolResult) => r.content.map(c => c.type === 'text' ? c.text : `[${c.type}]`).join('\n');
const refOf = (snapshot: string, pattern: RegExp) => {
  const line = snapshot.split('\n').find(l => pattern.test(l));
  const ref = line && /\[ref=([^\]]+)\]/.exec(line)?.[1];
  assert.ok(ref, `no ref for ${pattern} in:\n${snapshot}`);
  return ref!;
};

before(async () => {
  site = createServer((req, res) => {
    const page = PAGES[req.url ?? ''];
    res.writeHead(page ? 200 : 404, { 'content-type': 'text/html' });
    res.end(page ?? 'missing');
  });
  await new Promise<void>(r => site.listen(0, '127.0.0.1', () => r()));
  siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  const port = await relay.start();
  relayUrl = `http://127.0.0.1:${port}/browser`;
});

after(async () => {
  for (const b of browsers) await b.close().catch(() => undefined);
  await relay.stop();
  site.close();
});

describe('browser relay end to end', () => {
  let laptopA: { context: BrowserContext; worker: Worker };
  let alice: Client;

  it('connects an extension under the member who owns the key', async () => {
    laptopA = await launch('Laptop A');
    const [device] = await waitFor('laptop A', () => relay.devices.list('alice').length === 1 && relay.devices.list('alice'));
    assert.equal(device.name, 'Laptop A');
    assert.equal(relay.devices.list('bob').length, 0);
    const status = await waitFor('connected status', () => laptopA.worker.evaluate(async () => {
      const { status } = await chrome.storage.session.get('status');
      return status?.state === 'connected' ? status : undefined;
    }));
    assert.equal(status.member, 'Alice');
    assert.ok(audit.events.some(e => e.kind === 'connect' && e.memberId === 'alice' && e.deviceName === 'Laptop A'));
  });

  it('offers the Playwright tools plus browser selection, without the server-side ones', async () => {
    alice = await agent();
    const names = (await alice.listTools()).tools.map(t => t.name);
    for (const expected of ['browser_list', 'browser_select', 'browser_navigate', 'browser_snapshot', 'browser_click', 'browser_type', 'browser_take_screenshot', 'browser_tabs'])
      assert.ok(names.includes(expected), expected);
    for (const blocked of ['browser_run_code_unsafe', 'browser_file_upload', 'browser_close']) assert.ok(!names.includes(blocked), blocked);
    const blocked = await call(alice, 'browser_run_code_unsafe', { code: 'process.exit(1)' });
    assert.equal(blocked.isError, true);
  });

  it('drives the only connected browser: navigate, read, type, click, follow a link', async () => {
    const nav = await call(alice, 'browser_navigate', { url: siteUrl + '/form' });
    const snapshot = textOf(nav);
    assert.equal(nav.isError, undefined, snapshot);
    assert.match(snapshot, /Order form/);
    assert.doesNotMatch(snapshot, /\]\(\/.*\.yml\)/, 'snapshot must be inline, not a server file link');
    // The page opened in the agent group of that laptop's Chrome.
    const groupTabs = await laptopA.worker.evaluate(async () => {
      const [group] = await chrome.tabGroups.query({ title: 'Agent' });
      return group ? (await chrome.tabs.query({ groupId: group.id })).map((t: any) => t.url) : [];
    });
    assert.ok(groupTabs.some((u: any) => u?.endsWith('/form')), JSON.stringify(groupTabs));

    const typed = await call(alice, 'browser_type', { target: refOf(snapshot, /textbox "Your name"/), text: 'Vimal' });
    assert.equal(typed.isError, undefined, textOf(typed));
    const clicked = await call(alice, 'browser_click', { target: refOf(snapshot, /button "Submit"/) });
    assert.match(textOf(clicked), /Hello, Vimal/);
    const link = await call(alice, 'browser_click', { target: refOf(textOf(clicked), /link "Go to second page"/) });
    assert.match(textOf(link), /Second page/);
    const shot = await call(alice, 'browser_take_screenshot', {});
    assert.ok(shot.content.some(c => c.type === 'image'), 'screenshot is returned as an image');
  });

  it('follows a pop-up the shared page opens', async () => {
    const page = await call(alice, 'browser_navigate', { url: siteUrl + '/form' });
    const opened = await call(alice, 'browser_click', { target: refOf(textOf(page), /link "Open help"/) });
    assert.equal(opened.isError, undefined, textOf(opened));
    const tabs = await waitFor('popup in agent tabs', async () => {
      const t = textOf(await call(alice, 'browser_tabs', { action: 'list' }));
      return /Help popup/.test(t) && t;
    });
    assert.match(tabs, /Form page[\s\S]*Help popup/);
  });

  it('never exposes tabs outside the Agent group', async () => {
    const own = await laptopA.context.newPage();
    await own.goto(siteUrl + '/private');
    const tabs = textOf(await call(alice, 'browser_tabs', { action: 'list' }));
    assert.doesNotMatch(tabs, /Private page|\/private/, tabs);
    // Even a direct debugger command for that tab is refused by the extension itself.
    const tabId = await laptopA.worker.evaluate(async url => (await chrome.tabs.query({ url }))[0]?.id, siteUrl + '/private');
    const device = relay.devices.list('alice')[0];
    await assert.rejects(device.link.send('chrome.debugger.sendCommand', [{ tabId }, 'Runtime.evaluate', { expression: 'document.title' }]), /not shared/);
    await own.close();
  });

  it('keeps members apart', async () => {
    const bob = await agent(BOB);
    assert.match(textOf(await call(bob, 'browser_list')), /No browser is connected/);
    assert.equal((await call(bob, 'browser_navigate', { url: siteUrl + '/form' })).isError, true);
    const devices = await fetch(relayUrl + '/devices', { headers: { Authorization: `Bearer ${BOB}` } }).then(r => r.json());
    assert.deepEqual(devices, { devices: [] });
    assert.equal((await fetch(relayUrl + '/devices')).status, 401);
    assert.equal((await fetch(relayUrl + '/mcp', { method: 'POST', headers: { Authorization: 'Bearer wrong-key-0123456789' } })).status, 401);
    await bob.close();
  });

  it('with two laptops, asks which one and then acts only on the chosen one', async () => {
    const laptopB = await launch('Laptop B');
    await waitFor('two laptops', () => relay.devices.list('alice').length === 2);
    const fresh = await agent();
    const ambiguous = await call(fresh, 'browser_navigate', { url: siteUrl + '/second' });
    assert.equal(ambiguous.isError, true);
    assert.match(textOf(ambiguous), /Several browsers are connected.*Laptop A.*Laptop B/s);
    assert.match(textOf(await call(fresh, 'browser_list')), /Laptop A[\s\S]*Laptop B/);
    assert.match(textOf(await call(fresh, 'browser_select', { browser: 'Laptop B' })), /Selected Laptop B/);
    const nav = await call(fresh, 'browser_navigate', { url: siteUrl + '/second' });
    assert.equal(nav.isError, undefined, textOf(nav));
    assert.ok(laptopB.context.pages().some(p => p.url().endsWith('/second')), 'opened on laptop B');

    // Laptop B goes away: the session says so instead of silently switching browsers.
    await laptopB.context.close();
    await waitFor('laptop B gone', () => relay.devices.list('alice').length === 1);
    const gone = await call(fresh, 'browser_snapshot');
    assert.equal(gone.isError, true);
    assert.match(textOf(gone), /not connected any more/);
    await fresh.close();
  });

  it('refuses an unknown key and says why', async () => {
    const stranger = await launch('Stranger', 'not-a-member-key-000');
    const status = await waitFor('rejection', () => stranger.worker.evaluate(async () => {
      const { status } = await chrome.storage.session.get('status');
      return status?.state === 'error' ? status : undefined;
    }));
    assert.match(status.detail, /Unknown or revoked member key/);
    assert.equal(relay.devices.list('alice').length, 1);
  });

  it('serves the extension as a download that already names this relay', async () => {
    const response = await fetch(relayUrl + '/extension.zip');
    assert.equal(response.status, 200);
    const dir = mkdtempSync(join(tmpdir(), 'relay-zip-'));
    writeFileSync(join(dir, 'ext.zip'), Buffer.from(await response.arrayBuffer()));
    execFileSync('unzip', ['-q', join(dir, 'ext.zip'), '-d', dir]);
    const unpacked = join(dir, 'control-usage-browser');
    assert.deepEqual(JSON.parse(readFileSync(join(unpacked, 'config.json'), 'utf8')), { relayUrl });
    // Only the key and a name are entered; the relay address comes from the download.
    const before = relay.devices.list('alice').length;
    const copy = await launch('Downloaded copy', ALICE, unpacked, false);
    const devices = await waitFor('downloaded copy', () => relay.devices.list('alice').length === before + 1 && relay.devices.list('alice'))
      .catch(async e => { throw new Error(e.message + ' before=' + before + ' now=' + JSON.stringify(relay.devices.list('alice').map(d => d.info())) + JSON.stringify(await copy.worker.evaluate(async () => [await chrome.storage.session.get('status'), await chrome.storage.local.get(null)]))); });
    assert.ok(devices.some(d => d.name === 'Downloaded copy'));
  });

  it('audits actions without keeping typed text', async () => {
    const typed = audit.events.find(e => e.tool === 'browser_type');
    assert.ok(typed);
    assert.match(typed!.summary ?? '', /text=<hidden>/);
    assert.doesNotMatch(JSON.stringify(audit.events), /Vimal/);
    assert.ok(audit.events.some(e => e.tool === 'browser_navigate' && e.ok && e.deviceName === 'Laptop A'));
    await alice.close();
  });
});
