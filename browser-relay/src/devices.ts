import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import { chromium, type Browser, type BrowserContext } from 'playwright';
import { CdpBridge, type CdpMessage } from './cdpBridge.js';
import { ExtensionLink } from './extensionLink.js';

export type DeviceInfo = { deviceId: string; name: string; os: string; extensionVersion: string; connectedAt: string; sharedTabs: number };

/** One connected browser (one laptop's Chrome profile). */
export class Device {
  readonly connectedAt = new Date();
  readonly bridge: CdpBridge;
  private browser: Promise<Browser> | null = null;
  private readonly cdpPath = `/cdp/${randomUUID()}`;
  private readonly listeners = new Set<() => void>();

  constructor(readonly memberId: string, readonly deviceId: string, readonly name: string, readonly os: string,
              readonly extensionVersion: string, readonly link: ExtensionLink, private readonly internal: InternalCdpServer) {
    this.bridge = new CdpBridge(link);
    internal.register(this.cdpPath, this.bridge);
  }

  info(): DeviceInfo {
    return { deviceId: this.deviceId, name: this.name, os: this.os, extensionVersion: this.extensionVersion,
      connectedAt: this.connectedAt.toISOString(), sharedTabs: this.bridge.tabCount() };
  }

  /** The Playwright view of this browser, connected on first use and shared by every agent session. */
  async context(): Promise<BrowserContext> {
    if (!this.link.open) throw new Error(`Browser "${this.name}" is not connected`);
    if (!this.browser) {
      const attempt = chromium.connectOverCDP(this.internal.url(this.cdpPath), { timeout: 30_000 });
      this.browser = attempt;
      attempt.then(b => b.on('disconnected', () => { if (this.browser === attempt) this.browser = null; }),
        () => { if (this.browser === attempt) this.browser = null; });
    }
    const browser = await this.browser;
    return browser.contexts()[0] ?? browser.newContext();
  }

  onGone(listener: () => void) { this.listeners.add(listener); return () => this.listeners.delete(listener); }

  /** Called once the extension socket is gone or replaced. */
  dispose(reason: string) {
    this.link.close(reason);
    this.internal.unregister(this.cdpPath);
    const pending = this.browser;
    this.browser = null;
    void pending?.then(b => b.close().catch(() => undefined), () => undefined);
    for (const l of this.listeners) l();
    this.listeners.clear();
  }
}

/**
 * Loopback-only DevTools endpoint that Playwright connects to. Each device gets an unguessable path;
 * nothing outside this process can reach it.
 */
export class InternalCdpServer {
  private server: WebSocketServer | null = null;
  private readonly bridges = new Map<string, CdpBridge>();
  private port = 0;

  async start() {
    this.server = new WebSocketServer({ host: '127.0.0.1', port: 0, maxPayload: 256 * 1024 * 1024 });
    await new Promise<void>(resolve => this.server!.once('listening', () => resolve()));
    this.port = (this.server.address() as AddressInfo).port;
    this.server.on('connection', (socket, request) => this.accept(socket, request.url ?? ''));
  }

  async stop() { await new Promise<void>(resolve => this.server ? this.server.close(() => resolve()) : resolve()); }

  url(path: string) { return `ws://127.0.0.1:${this.port}${path}`; }
  register(path: string, bridge: CdpBridge) { this.bridges.set(path, bridge); }
  unregister(path: string) { this.bridges.delete(path); }

  private accept(socket: WebSocket, path: string) {
    const bridge = this.bridges.get(path);
    if (!bridge) { socket.close(1008, 'Unknown browser'); return; }
    const send = (message: CdpMessage) => { if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message)); };
    bridge.connect(send);
    socket.on('message', async data => {
      let message: CdpMessage;
      try { message = JSON.parse(data.toString()); } catch { return; }
      send(await bridge.handle(message));
    });
    socket.on('close', () => bridge.disconnect(send));
  }
}

/** Connected browsers, by member. A member only ever sees their own. */
export class DeviceRegistry {
  private readonly byMember = new Map<string, Map<string, Device>>();
  static readonly MAX_PER_MEMBER = 10;

  constructor(private readonly internal: InternalCdpServer) {}

  add(memberId: string, deviceId: string, name: string, os: string, version: string, link: ExtensionLink): Device {
    let devices = this.byMember.get(memberId);
    if (!devices) this.byMember.set(memberId, devices = new Map());
    // The same browser reconnecting replaces its old connection.
    devices.get(deviceId)?.dispose('Replaced by a new connection from the same browser');
    if (devices.size >= DeviceRegistry.MAX_PER_MEMBER && !devices.has(deviceId)) throw new Error('Too many connected browsers');
    const device = new Device(memberId, deviceId, name, os, version, link, this.internal);
    devices.set(deviceId, device);
    return device;
  }

  remove(device: Device, reason: string) {
    const devices = this.byMember.get(device.memberId);
    if (devices?.get(device.deviceId) === device) devices.delete(device.deviceId);
    device.dispose(reason);
  }

  list(memberId: string): Device[] {
    return [...(this.byMember.get(memberId)?.values() ?? [])].filter(d => d.link.open)
      .sort((a, b) => a.name.localeCompare(b.name) || a.deviceId.localeCompare(b.deviceId));
  }

  get(memberId: string, deviceId: string): Device | undefined {
    const d = this.byMember.get(memberId)?.get(deviceId);
    return d?.link.open ? d : undefined;
  }

  count() { let n = 0; for (const m of this.byMember.values()) n += m.size; return n; }
}
