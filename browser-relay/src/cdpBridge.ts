import type { ExtensionLink } from './extensionLink.js';

/**
 * Presents one laptop's shared tabs to Playwright as if they were a whole Chrome reached over the
 * DevTools protocol. Browser-level target management is emulated here; everything else is forwarded
 * through the extension to chrome.debugger on the tab it belongs to.
 *
 * Only tabs the extension reports (its agent tab group) exist for Playwright. The extension enforces
 * the same boundary on its side, so a compromised relay still cannot reach other tabs.
 */
type TabSession = { tabId: number; sessionId: string; targetInfo: any; children: Set<string> };
export type CdpMessage = { id?: number; sessionId?: string; method?: string; params?: any; result?: any; error?: { message: string } };

export class CdpBridge {
  private readonly knownTabs = new Set<number>();
  private readonly sessions = new Map<number, TabSession>();
  private autoAttach = false;
  private nextSession = 1;
  private client: ((message: CdpMessage) => void) | null = null;

  constructor(private readonly link: ExtensionLink, private readonly background: () => boolean = () => false) {}

  /** Exactly one Playwright connection at a time; a new one replaces the old (its pages re-attach). */
  connect(send: (message: CdpMessage) => void) {
    this.client = send;
    this.autoAttach = false;
    // Session ids are per connection: the new client re-discovers tabs through Target.setAutoAttach.
    this.sessions.clear();
  }

  disconnect(send: (message: CdpMessage) => void) {
    if (this.client === send) { this.client = null; this.autoAttach = false; this.sessions.clear(); }
  }

  tabCount() { return this.knownTabs.size; }

  async handle(message: CdpMessage): Promise<CdpMessage> {
    const { id, sessionId, method = '', params } = message;
    try {
      return { id, sessionId, result: await this.command(method, params, sessionId) ?? {} };
    } catch (e) {
      return { id, sessionId, error: { message: (e as Error).message } };
    }
  }

  private async command(method: string, params: any, sessionId?: string): Promise<any> {
    switch (method) {
      case 'Browser.getVersion':
        return { protocolVersion: '1.3', product: 'Chrome/ControlUsageRelay', revision: '', userAgent: 'ControlUsageRelay/1', jsVersion: '' };
      case 'Browser.setDownloadBehavior':
      case 'Browser.close':
        return {};
      case 'Target.setDiscoverTargets':
        if (!sessionId) return {};
        break;
      case 'Target.setAutoAttach':
        if (sessionId) break;
        this.autoAttach = true;
        await Promise.all([...this.knownTabs].map(tab => this.attach(tab).catch(() => undefined)));
        return {};
      case 'Target.getBrowserContexts':
        return { browserContextIds: [] };
      case 'Target.createTarget': {
        const tab = await this.link.send('chrome.tabs.create', [{ url: params?.url || 'about:blank', active: !this.background() }]);
        if (typeof tab?.id !== 'number') throw new Error('The browser did not open a tab');
        this.knownTabs.add(tab.id);
        const session = await this.attach(tab.id);
        return { targetId: session.targetInfo?.targetId };
      }
      case 'Target.closeTarget': {
        const session = this.find(s => s.targetInfo?.targetId === params?.targetId);
        if (!session) return { success: false };
        await this.link.send('chrome.tabs.remove', [session.tabId]);
        return { success: true };
      }
      case 'Target.getTargetInfo':
        if (sessionId) return { targetInfo: this.find(s => s.sessionId === sessionId)?.targetInfo };
        return { targetInfo: { targetId: 'browser', type: 'browser', title: '', url: '', attached: true, canAccessOpener: false } };
      case 'Target.getTargets':
        return { targetInfos: [...this.sessions.values()].map(s => ({ ...s.targetInfo, attached: true })) };
      case 'Page.bringToFront':
      case 'Target.activateTarget':
        if (this.background()) return {};
        break;
    }
    return this.link.send('chrome.debugger.sendCommand', [this.debuggee(method, sessionId), method, params ?? {}]);
  }

  /** Which chrome.debugger target a command goes to (see class comment). */
  private debuggee(method: string, sessionId?: string) {
    if (!sessionId) {
      const any = this.sessions.values().next().value;
      if (!any) throw new Error(`No shared tab is attached to run ${method}`);
      return { tabId: any.tabId };
    }
    const own = this.find(s => s.sessionId === sessionId);
    if (own) return { tabId: own.tabId };
    const parent = this.find(s => s.children.has(sessionId));
    if (parent) return { tabId: parent.tabId, sessionId };
    throw new Error(`Unknown session ${sessionId}`);
  }

  /** Events from the extension. */
  onEvent(method: string, params: any) {
    switch (method) {
      case 'tabs.added': {
        const tabId = params?.tabId;
        if (typeof tabId !== 'number') return;
        this.knownTabs.add(tabId);
        if (this.autoAttach) void this.attach(tabId).catch(() => undefined);
        return;
      }
      case 'tabs.removed': {
        const tabId = params?.tabId;
        this.knownTabs.delete(tabId);
        this.detach(tabId);
        return;
      }
      case 'debugger.detached':
        this.knownTabs.delete(params?.tabId);
        this.detach(params?.tabId);
        return;
      case 'debugger.event': {
        const { source, method: cdpMethod, params: cdpParams } = params ?? {};
        const session = typeof source?.tabId === 'number' ? this.sessions.get(source.tabId) : undefined;
        if (!session || typeof cdpMethod !== 'string') return;
        const child = cdpParams?.sessionId;
        if (cdpMethod === 'Target.attachedToTarget' && child) session.children.add(child);
        else if (cdpMethod === 'Target.detachedFromTarget' && child) session.children.delete(child);
        this.client?.({ sessionId: source.sessionId || session.sessionId, method: cdpMethod, params: cdpParams });
        return;
      }
    }
  }

  private async attach(tabId: number): Promise<TabSession> {
    const existing = this.sessions.get(tabId);
    if (existing) return existing;
    await this.link.send('chrome.debugger.attach', [{ tabId }]);
    const info = await this.link.send('chrome.debugger.sendCommand', [{ tabId }, 'Target.getTargetInfo', {}]);
    const raced = this.sessions.get(tabId);
    if (raced) return raced;
    const session: TabSession = { tabId, sessionId: `tab-${this.nextSession++}`, targetInfo: info?.targetInfo, children: new Set() };
    this.sessions.set(tabId, session);
    this.client?.({ method: 'Target.attachedToTarget', params: { sessionId: session.sessionId, targetInfo: { ...session.targetInfo, attached: true }, waitingForDebugger: false } });
    return session;
  }

  private detach(tabId: number) {
    const session = this.sessions.get(tabId);
    if (!session) return;
    this.sessions.delete(tabId);
    this.client?.({ method: 'Target.detachedFromTarget', params: { sessionId: session.sessionId, targetId: session.targetInfo?.targetId } });
  }

  private find(predicate: (s: TabSession) => boolean) {
    for (const s of this.sessions.values()) if (predicate(s)) return s;
    return undefined;
  }
}
