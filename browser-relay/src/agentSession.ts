import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { createConnection } from '@playwright/mcp';
import type { Audit } from './audit.js';
import { summarize } from './audit.js';
import type { Member } from './auth.js';
import type { Device, DeviceRegistry } from './devices.js';

/** Tools that would act on the relay server itself rather than the member's browser. */
export const BLOCKED = new Set(['browser_run_code_unsafe', 'browser_file_upload', 'browser_close', 'browser_install']);

const PLAYWRIGHT_CONFIG = (outputDir: string) => ({
  browser: { isolated: false },
  snapshot: { mode: 'full' as const },
  imageResponses: 'allow' as const,
  filePaths: 'absolute' as const,
  codegen: 'none' as const,
  outputDir,
  saveSession: false,
  webmcp: false,
});

const OWN_TOOLS: Tool[] = [
  {
    name: 'browser_list',
    description: 'List the Chrome browsers (laptops) connected for you through the Control Usage extension, and which one this session uses. '
      + 'Call it when you need to know which browsers exist, or when a browser tool says none is selected.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { title: 'List connected browsers', readOnlyHint: true },
  },
  {
    name: 'browser_select',
    description: 'Choose which connected browser every other browser_* tool in this session acts on. '
      + 'When several browsers are connected and the user has not said which to use, ask the user first; never pick one yourself.',
    inputSchema: { type: 'object', properties: { browser: { type: 'string', description: 'The browser id or its exact name from browser_list' } }, required: ['browser'] },
    annotations: { title: 'Select a browser', readOnlyHint: false },
  },
];

/** The browser tools Playwright MCP offers, minus the blocked ones. Read once. */
let catalog: Promise<Tool[]> | null = null;
export function playwrightTools(): Promise<Tool[]> {
  catalog ??= (async () => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-catalog-'));
    const server = await createConnection(PLAYWRIGHT_CONFIG(dir) as any, async () => { throw new Error('catalog only'); });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await (server as any).connect(a);
    const client = new Client({ name: 'relay-catalog', version: '1' });
    await client.connect(b);
    const { tools } = await client.listTools();
    await client.close();
    rmSync(dir, { recursive: true, force: true });
    return tools.filter(t => !BLOCKED.has(t.name));
  })();
  return catalog;
}

type Inner = { device: Device; client: Client; outputDir: string; release: () => void };

/**
 * One agent's MCP session. It sees the member's connected browsers, selects one, and every
 * Playwright tool call is forwarded to that browser.
 */
export class AgentSession {
  readonly server: Server;
  private selected: string | null = null;
  private inner: Inner | null = null;

  constructor(readonly id: string, readonly member: Member, private readonly devices: DeviceRegistry, private readonly audit: Audit) {
    this.server = new Server({ name: 'control-usage-browser', version: '0.1.0' }, {
      capabilities: { tools: {} },
      instructions: 'Browser tools act on one of your own Chrome browsers, connected through the Control Usage extension. '
        + 'Only tabs in its "Agent" tab group are visible. If more than one browser is connected, browser_list shows them; '
        + 'ask the user which to use and call browser_select before other browser tools.',
    });
    this.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [...OWN_TOOLS, ...await playwrightTools()] }));
    this.server.setRequestHandler(CallToolRequestSchema, async request => this.call(request.params.name, request.params.arguments ?? {}));
  }

  async call(name: string, args: Record<string, unknown>): Promise<CallToolResult> {
    const started = Date.now();
    let result: CallToolResult;
    let device: Device | undefined;
    try {
      if (name === 'browser_list') result = this.list();
      else if (name === 'browser_select') { result = this.select(String(args.browser ?? '')); device = this.current(); }
      else if (BLOCKED.has(name)) result = error(`${name} is not available through the browser relay.`);
      else {
        const chosen = this.choose();
        if ('error' in chosen) result = chosen.error;
        else { device = chosen.device; result = await this.forward(chosen.device, name, args); }
      }
    } catch (e) {
      result = error((e as Error).message);
    }
    if (name !== 'browser_list') {
      this.audit.record({ memberId: this.member.id, kind: 'tool', sessionId: this.id, tool: name, deviceId: device?.deviceId,
        deviceName: device?.name, summary: summarize(args), ok: !result.isError,
        error: result.isError ? textOf(result).slice(0, 500) : undefined, durationMs: Date.now() - started });
    }
    return result;
  }

  private current() { return this.selected ? this.devices.get(this.member.id, this.selected) : undefined; }

  private list(): CallToolResult {
    const devices = this.devices.list(this.member.id);
    if (!devices.length) return text('No browser is connected. Open Chrome with the Control Usage extension, signed in with your member key.');
    const lines = devices.map(d => `- ${d.name} (id: ${d.deviceId}) · ${d.os} · ${d.bridge.tabCount()} shared tab(s) · connected ${d.connectedAt.toISOString()}`
      + (d.deviceId === this.selected ? ' · SELECTED' : ''));
    return text(`Connected browsers:\n${lines.join('\n')}` + (this.selected ? '' : '\nNone is selected yet.'));
  }

  private select(wanted: string): CallToolResult {
    const devices = this.devices.list(this.member.id);
    const matches = devices.filter(d => d.deviceId === wanted || d.name === wanted);
    if (matches.length !== 1) return error(matches.length ? `Several browsers are named "${wanted}"; use the id.` : `No connected browser "${wanted}". Call browser_list.`);
    const device = matches[0];
    if (this.selected !== device.deviceId) this.drop();
    this.selected = device.deviceId;
    return text(`Selected ${device.name}. Browser tools now act on it.`);
  }

  /** The selected browser; with nothing selected and exactly one connected, that one. */
  private choose(): { device: Device } | { error: CallToolResult } {
    const devices = this.devices.list(this.member.id);
    if (this.selected) {
      const device = this.devices.get(this.member.id, this.selected);
      if (device) return { device };
      return { error: error('The selected browser is not connected any more. Call browser_list, and ask the user which browser to use.') };
    }
    if (devices.length === 1) { this.selected = devices[0].deviceId; return { device: devices[0] }; }
    if (!devices.length) return { error: error('No browser is connected. Ask the user to open Chrome with the Control Usage extension connected.') };
    return { error: error(`Several browsers are connected (${devices.map(d => d.name).join(', ')}). Ask the user which one to use, then call browser_select.`) };
  }

  private async forward(device: Device, name: string, args: Record<string, unknown>): Promise<CallToolResult> {
    const inner = await this.innerFor(device);
    const result = await inner.client.callTool({ name, arguments: args }, undefined, { timeout: 180_000 }) as CallToolResult;
    return inlineFiles(result, inner.outputDir);
  }

  private async innerFor(device: Device): Promise<Inner> {
    if (this.inner?.device === device) return this.inner;
    this.drop();
    const outputDir = mkdtempSync(join(tmpdir(), 'relay-session-'));
    const server = await createConnection(PLAYWRIGHT_CONFIG(outputDir) as any, () => device.context());
    const [a, b] = InMemoryTransport.createLinkedPair();
    await (server as any).connect(a);
    const client = new Client({ name: 'relay-' + this.id, version: '1' });
    await client.connect(b);
    const release = device.onGone(() => { if (this.inner?.device === device) this.drop(); });
    this.inner = { device, client, outputDir, release };
    return this.inner;
  }

  /** Forget the Playwright session (not the browser's tabs). Its temporary transport files go with it. */
  private drop() {
    const inner = this.inner;
    this.inner = null;
    if (!inner) return;
    inner.release();
    void inner.client.close().catch(() => undefined);
    rmSync(inner.outputDir, { recursive: true, force: true });
  }

  async close() { this.drop(); await this.server.close().catch(() => undefined); }
}

const text = (value: string): CallToolResult => ({ content: [{ type: 'text', text: value }] });
const error = (value: string): CallToolResult => ({ content: [{ type: 'text', text: `### Error\n${value}` }], isError: true });
const textOf = (r: CallToolResult) => r.content.map(c => c.type === 'text' ? c.text : '').join('\n');

/**
 * Playwright MCP writes snapshots to files and links them; a remote agent cannot open those, so the
 * text is put in the reply. Images are already attached as image content, so their links are dropped.
 */
export function inlineFiles(result: CallToolResult, outputDir: string): CallToolResult {
  const root = resolve(outputDir) + sep;
  const content = result.content.map(c => {
    if (c.type !== 'text') return c;
    const replaced = c.text.replace(/\[([^\]\n]+)\]\(([^)\n]+)\)/g, (whole, label: string, path: string) => {
      const file = resolve(path);
      if (!file.startsWith(root)) return whole;
      if (/\.(png|jpe?g|webp)$/i.test(file)) return `${label} (attached)`;
      if (/\.(ya?ml|md|txt|json|log)$/i.test(file)) {
        try {
          if (statSync(file).size > 2_000_000) return `${label}: too large to return`;
          return `${label}:\n\`\`\`${file.endsWith('.yml') || file.endsWith('.yaml') ? 'yaml' : ''}\n${readFileSync(file, 'utf8').trimEnd()}\n\`\`\``;
        } catch { return `${label}: unavailable`; }
      }
      return `${label}: kept on the relay, not returned`;
    });
    return { ...c, text: replaced };
  });
  return { ...result, content };
}
