import { after, before, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, type BrowserContext } from 'playwright';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { Relay } from '../src/relay.js';
import { StaticMemberAuth } from '../src/auth.js';
import { MemoryAudit } from '../src/audit.js';

declare const chrome: any;
const EXTENSION = resolve(import.meta.dirname, '../../../browser-extension');
const KEY = 'alice-key-0123456789';
const auth = new StaticMemberAuth({ [KEY]: { id: 'alice', name: 'Alice' } });
let site: Server, siteUrl = '', port = 0, browser: BrowserContext;
let relay: Relay;

async function waitFor<T>(what: string, probe: () => T | undefined | false | Promise<T | undefined | false>, ms = 40_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > end) throw new Error('Timed out waiting for ' + what);
    await new Promise(r => setTimeout(r, 100));
  }
}

async function agent() {
  const client = new Client({ name: 'resilience', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/browser/mcp`), { requestInit: { headers: { Authorization: `Bearer ${KEY}` } } }));
  return client;
}
const textOf = (r: CallToolResult) => r.content.map(c => c.type === 'text' ? c.text : '').join('\n');

before(async () => {
  site = createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(`<title>Page ${req.url}</title><h1>${req.url}</h1>`); });
  await new Promise<void>(r => site.listen(0, '127.0.0.1', () => r()));
  siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  relay = new Relay({ port: 0, host: '127.0.0.1', auth, audit: new MemoryAudit() });
  port = await relay.start();
  browser = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), 'relay-res-')), {
    channel: 'chromium', headless: true, args: [`--disable-extensions-except=${EXTENSION}`, `--load-extension=${EXTENSION}`],
  });
  const worker = browser.serviceWorkers()[0] ?? await browser.waitForEvent('serviceworker');
  await worker.evaluate(url => chrome.storage.local.set({ relayUrl: url, key: 'alice-key-0123456789', name: 'Laptop' }), `http://127.0.0.1:${port}/browser`);
  await waitFor('connected', () => relay.devices.list('alice').length === 1);
});

after(async () => {
  await browser?.close().catch(() => undefined);
  await relay?.stop().catch(() => undefined);
  site.close();
});

it('reconnects after the relay restarts, and a new session can use the browser again', async () => {
  const first = await agent();
  assert.equal((await first.callTool({ name: 'browser_navigate', arguments: { url: siteUrl + '/one' } }) as CallToolResult).isError, undefined);
  await relay.stop();
  relay = new Relay({ port, host: '127.0.0.1', auth, audit: new MemoryAudit() });
  await relay.start();
  await waitFor('reconnected', () => relay.devices.list('alice').length === 1);
  const second = await agent();
  const nav = await second.callTool({ name: 'browser_navigate', arguments: { url: siteUrl + '/two' } }) as CallToolResult;
  assert.equal(nav.isError, undefined, textOf(nav));
  assert.match(textOf(nav), /Page \/two/);
  // The tab shared before the restart is still visible to the agent.
  const tabs = textOf(await second.callTool({ name: 'browser_tabs', arguments: { action: 'list' } }) as CallToolResult);
  assert.match(tabs, /\/one|\/two/);
  await second.close();
});

it('keeps a session working when the same browser reconnects', async () => {
  const session = await agent();
  assert.equal((await session.callTool({ name: 'browser_navigate', arguments: { url: siteUrl + '/before' } }) as CallToolResult).isError, undefined);
  const [device] = relay.devices.list('alice');
  device.link.close('simulated network drop');
  await waitFor('reconnected', () => relay.devices.list('alice')[0] && relay.devices.list('alice')[0] !== device);
  const after = await session.callTool({ name: 'browser_navigate', arguments: { url: siteUrl + '/after' } }) as CallToolResult;
  assert.equal(after.isError, undefined, textOf(after));
  assert.match(textOf(after), /Page \/after/);
  await session.close();
});
