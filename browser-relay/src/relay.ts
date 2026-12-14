import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { AgentSession, playwrightTools } from './agentSession.js';
import type { Audit } from './audit.js';
import { bearer, keyHash, type Member, type MemberAuth } from './auth.js';
import { DeviceRegistry, InternalCdpServer } from './devices.js';
import { ExtensionLink } from './extensionLink.js';
import { zipFolder } from './zip.js';

export const PROTOCOL = 1;

export type RelayOptions = { port: number; host?: string; basePath?: string; auth: MemberAuth; audit: Audit; idleSessionMs?: number; extensionDir?: string };

type McpEntry = { transport: StreamableHTTPServerTransport; session: AgentSession; member: Member; lastUsed: number };

export class Relay {
  readonly devices: DeviceRegistry;
  private readonly internal = new InternalCdpServer();
  private readonly http: HttpServer;
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 * 1024 });
  private readonly sessions = new Map<string, McpEntry>();
  private readonly base: string;
  private sweeper?: NodeJS.Timeout;

  constructor(private readonly options: RelayOptions) {
    this.base = (options.basePath ?? '/browser').replace(/\/$/, '');
    this.devices = new DeviceRegistry(this.internal);
    this.http = createServer((req, res) => void this.request(req, res).catch(e => {
      console.error('request failed:', e);
      if (!res.headersSent) json(res, 500, { error: 'internal error' }); else res.end();
    }));
    this.http.on('upgrade', (req, socket, head) => {
      if (new URL(req.url ?? '', 'http://relay').pathname !== this.base + '/extension') { socket.destroy(); return; }
      this.wss.handleUpgrade(req, socket, head, ws => this.extension(ws));
    });
  }

  async start(): Promise<number> {
    await this.internal.start();
    await playwrightTools();
    await new Promise<void>(resolve => this.http.listen(this.options.port, this.options.host ?? '0.0.0.0', () => resolve()));
    const idle = this.options.idleSessionMs ?? 12 * 3600_000;
    this.sweeper = setInterval(() => {
      for (const [id, entry] of this.sessions) if (Date.now() - entry.lastUsed > idle) void this.endSession(id);
    }, Math.min(idle, 600_000));
    this.sweeper.unref();
    return (this.http.address() as AddressInfo).port;
  }

  async stop() {
    clearInterval(this.sweeper);
    for (const id of [...this.sessions.keys()]) await this.endSession(id);
    for (const client of this.wss.clients) client.close(1001, 'Relay restarting');
    await new Promise<void>(resolve => this.http.close(() => resolve()));
    this.http.closeAllConnections();
    await this.internal.stop();
  }

  /** A browser extension connecting. It must say who it is within 10 seconds. */
  private extension(socket: WebSocket) {
    const timer = setTimeout(() => socket.close(4408, 'No hello'), 10_000);
    socket.once('message', async data => {
      clearTimeout(timer);
      let hello: any;
      try { hello = JSON.parse(data.toString()); } catch { socket.close(4400, 'Malformed hello'); return; }
      const p = hello?.params ?? {};
      if (hello?.method !== 'hello' || typeof p.key !== 'string') { socket.close(4400, 'Expected hello'); return; }
      if (p.protocol !== PROTOCOL) { socket.close(4426, `Relay speaks protocol ${PROTOCOL}; update the extension`); return; }
      const deviceId = String(p.deviceId ?? '');
      if (!/^[A-Za-z0-9-]{8,64}$/.test(deviceId)) { socket.close(4400, 'Invalid device id'); return; }
      const member = await this.options.auth.verify(p.key).catch(() => null);
      if (!member) { socket.close(4401, 'Unknown or revoked member key'); return; }
      if (socket.readyState !== socket.OPEN) return;
      const verifyHash = this.options.auth.verifyHash?.bind(this.options.auth);
      const digest = keyHash(p.key);
      const stillAuthorized = verifyHash ? async () =>
        (await verifyHash(digest).catch(() => null))?.id === member.id : undefined;
      let recheck: NodeJS.Timeout | undefined;
      const name = String(p.name ?? '').trim().slice(0, 60) || 'Chrome';
      const os = String(p.os ?? 'unknown').slice(0, 30), version = String(p.version ?? '').slice(0, 20);
      let device: ReturnType<DeviceRegistry['add']> | undefined;
      const link = new ExtensionLink(socket, event => {
        if (event.method !== 'ping') device?.bridge.onEvent(event.method, event.params);
      }, reason => {
        clearInterval(recheck);
        if (!device) return;
        this.devices.remove(device, reason);
        this.options.audit.record({ memberId: member.id, kind: 'disconnect', deviceId, deviceName: name, summary: reason.slice(0, 200) });
      }, undefined, stillAuthorized);
      try { device = this.devices.add(member.id, deviceId, name, os, version, link); }
      catch (e) { socket.close(4429, (e as Error).message); return; }
      if (stillAuthorized) {
        let checking = false;
        recheck = setInterval(async () => {
          if (checking) return;
          checking = true;
          if (!await stillAuthorized()) link.close('Unknown or revoked member key');
          checking = false;
        }, 30_000);
        recheck.unref();
      }
      this.options.audit.record({ memberId: member.id, kind: 'connect', deviceId, deviceName: name, summary: `${os} extension ${version}` });
      link.notify('welcome', { member: member.name, deviceId, name });
    });
  }

  private async request(req: IncomingMessage, res: ServerResponse) {
    const path = new URL(req.url ?? '', 'http://relay').pathname;
    if (path === this.base + '/healthz') return json(res, 200, { ok: true, devices: this.devices.count(), sessions: this.sessions.size });
    if (path === this.base + '/devices' && req.method === 'GET') {
      const member = await this.member(req);
      if (!member) return json(res, 401, { error: 'Bearer member key required' });
      return json(res, 200, { devices: this.devices.list(member.id).map(d => d.info()) });
    }
    if (path === this.base + '/mcp') return this.mcp(req, res);
    if (path === this.base + '/extension.zip' && req.method === 'GET' && this.options.extensionDir) {
      // The download names this relay, so a member only adds their key and a browser name.
      const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? '').split(',')[0].trim();
      // Behind the tunnel the edge itself is plain http, so forwarded headers say http. Public hostnames
      // are always reached over https; only loopback and bare addresses (local runs) use http.
      const local = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|\d+\.\d+\.\d+\.\d+)(:\d+)?$/.test(host);
      const proto = local ? 'http' : 'https';
      const config = /^[A-Za-z0-9.:[\]-]+$/.test(host) ? { relayUrl: `${proto}://${host}${this.base}` } : {};
      const zip = zipFolder(this.options.extensionDir, { 'config.json': JSON.stringify(config, null, 2) + '\n' });
      res.writeHead(200, { 'content-type': 'application/zip', 'content-disposition': 'attachment; filename="control-usage-browser.zip"', 'cache-control': 'no-store' });
      return void res.end(zip);
    }
    json(res, 404, { error: 'not found' });
  }

  private async member(req: IncomingMessage) {
    const key = bearer(req.headers.authorization);
    return key ? this.options.auth.verify(key).catch(() => null) : null;
  }

  private async mcp(req: IncomingMessage, res: ServerResponse) {
    const member = await this.member(req);
    if (!member) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      return json(res, 401, { jsonrpc: '2.0', error: { code: -32001, message: 'Bearer member key required' }, id: null });
    }
    const sessionId = req.headers['mcp-session-id'];
    if (typeof sessionId === 'string') {
      const entry = this.sessions.get(sessionId);
      if (!entry || entry.member.id !== member.id) return json(res, 404, { jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null });
      entry.lastUsed = Date.now();
      const body = req.method === 'POST' ? await readJson(req) : undefined;
      await entry.transport.handleRequest(req, res, body);
      if (req.method === 'DELETE') await this.endSession(sessionId);
      return;
    }
    if (req.method !== 'POST') return json(res, 400, { jsonrpc: '2.0', error: { code: -32000, message: 'Start a session with initialize' }, id: null });
    const body = await readJson(req);
    if (!isInitializeRequest(body)) return json(res, 400, { jsonrpc: '2.0', error: { code: -32000, message: 'Start a session with initialize' }, id: null });
    if ([...this.sessions.values()].filter(e => e.member.id === member.id).length >= 50)
      return json(res, 429, { jsonrpc: '2.0', error: { code: -32000, message: 'Too many open sessions' }, id: null });
    const id = randomUUID();
    const session = new AgentSession(id, member, this.devices, this.options.audit);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => id });
    transport.onclose = () => { this.sessions.delete(id); void session.close(); };
    this.sessions.set(id, { transport, session, member, lastUsed: Date.now() });
    await session.server.connect(transport);
    await transport.handleRequest(req, res, body);
  }

  private async endSession(id: string) {
    const entry = this.sessions.get(id);
    if (!entry) return;
    this.sessions.delete(id);
    await entry.session.close();
    await entry.transport.close().catch(() => undefined);
  }
}

function json(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 4 * 1024 * 1024) throw new Error('Request too large');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return undefined;
  try { return JSON.parse(raw); } catch { return undefined; }
}
