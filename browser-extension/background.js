// Control Usage Browser: connects this Chrome to your relay so your own agents can use the tabs you share.
// Only tabs in the "Agent" tab group are visible to agents; every command for any other tab is refused here.

const PROTOCOL = 1;
const GROUP_TITLE = 'Agent';
const VERSION = chrome.runtime.getManifest().version;

/** Tabs in the agent group, and those this extension has attached the debugger to. */
const shared = new Set();
const attached = new Set();
let socket = null;
let welcomed = false;
let retryDelay = 1000;
let retryTimer = null;
let pingTimer = null;

// ---------- settings and status ----------

// One at a time: concurrent first runs must not mint two device ids for the same browser.
let settingsChain = Promise.resolve();
function settings() {
  const next = settingsChain.then(readSettings);
  settingsChain = next.catch(() => undefined);
  return next;
}

async function readSettings() {
  const s = await chrome.storage.local.get(['relayUrl', 'key', 'name', 'deviceId']);
  if (!s.relayUrl) {
    // A download from the relay names it in config.json, so only the key and a browser name are left to enter.
    const bundled = await fetch(chrome.runtime.getURL('config.json')).then(r => r.ok ? r.json() : {}).catch(() => ({}));
    if (typeof bundled.relayUrl === 'string' && bundled.relayUrl) { s.relayUrl = bundled.relayUrl; await chrome.storage.local.set({ relayUrl: s.relayUrl }); }
  }
  if (!s.deviceId) {
    s.deviceId = crypto.randomUUID();
    await chrome.storage.local.set({ deviceId: s.deviceId });
  }
  return s;
}

function extensionUrl(relayUrl) {
  const url = new URL(relayUrl.trim());
  url.protocol = url.protocol === 'http:' ? 'ws:' : url.protocol === 'https:' ? 'wss:' : url.protocol;
  url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/extension$/, '') + '/extension';
  return url.toString();
}

async function setStatus(state, detail = '', member = '') {
  await chrome.storage.session.set({ status: { state, detail, member, at: Date.now() } });
  chrome.action.setBadgeText({ text: state === 'connected' ? (shared.size ? String(shared.size) : 'on') : state === 'unconfigured' ? '' : '!' });
  chrome.action.setBadgeBackgroundColor({ color: state === 'connected' ? '#15803d' : '#b91c1c' });
}

// ---------- agent tab group ----------

async function agentGroupId() {
  const { groupId } = await chrome.storage.session.get('groupId');
  if (typeof groupId === 'number') {
    try { await chrome.tabGroups.get(groupId); return groupId; } catch { /* group closed */ }
  }
  const [existing] = await chrome.tabGroups.query({ title: GROUP_TITLE });
  if (existing) { await chrome.storage.session.set({ groupId: existing.id }); return existing.id; }
  return null;
}

async function addToGroup(tabId) {
  let groupId = await agentGroupId();
  if (groupId === null) {
    groupId = await chrome.tabs.group({ tabIds: [tabId] });
    await chrome.tabGroups.update(groupId, { title: GROUP_TITLE, color: 'green' });
    await chrome.storage.session.set({ groupId });
  } else {
    await chrome.tabs.group({ tabIds: [tabId], groupId });
  }
  await share(tabId);
}

async function share(tabId) {
  if (shared.has(tabId)) return;
  shared.add(tabId);
  send({ method: 'tabs.added', params: { tabId } });
  await refreshBadge();
}

async function unshare(tabId) {
  if (!shared.has(tabId)) return;
  shared.delete(tabId);
  if (attached.delete(tabId)) { await chrome.debugger.detach({ tabId }).catch(() => undefined); await rememberAttached(); }
  send({ method: 'tabs.removed', params: { tabId } });
  await refreshBadge();
}

async function refreshBadge() {
  const { status } = await chrome.storage.session.get('status');
  if (status) await setStatus(status.state, status.detail, status.member);
}

async function loadShared() {
  shared.clear();
  const groupId = await agentGroupId();
  if (groupId === null) return;
  for (const tab of await chrome.tabs.query({ groupId })) shared.add(tab.id);
}

chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (!('groupId' in change)) return;
  void agentGroupId().then(groupId => {
    if (groupId !== null && change.groupId === groupId) return share(tabId);
    return unshare(tabId);
  });
});
chrome.tabs.onRemoved.addListener(tabId => void unshare(tabId));
// A pop-up or new tab that a shared page itself opens (window.open, target=_blank) joins the group, so the
// agent can follow it. Chrome also sets openerTabId when the user opens a tab while a shared tab is active,
// so the opener alone is not enough: the shared page must have reported opening a window just before.
const recentOpens = new Map(); // opener tabId -> times of Page.windowOpen
const OPEN_WINDOW_MS = 5000;
chrome.tabs.onCreated.addListener(tab => {
  if (tab.openerTabId === undefined || tab.id === undefined || !shared.has(tab.openerTabId)) return;
  const times = (recentOpens.get(tab.openerTabId) ?? []).filter(t => Date.now() - t < OPEN_WINDOW_MS);
  if (!times.length) return;
  times.shift();
  recentOpens.set(tab.openerTabId, times);
  void addToGroup(tab.id).catch(() => undefined);
});

// ---------- debugger ----------

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source.tabId === undefined || !shared.has(source.tabId)) return;
  if (method === 'Page.windowOpen' && !source.sessionId) recentOpens.set(source.tabId, [...(recentOpens.get(source.tabId) ?? []), Date.now()].slice(-5));
  send({ method: 'debugger.event', params: { source: { tabId: source.tabId, sessionId: source.sessionId }, method, params } });
});
chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId === undefined) return;
  if (attached.delete(source.tabId)) void rememberAttached();
  send({ method: 'debugger.detached', params: { tabId: source.tabId, reason } });
});

function requireShared(tabId) {
  if (typeof tabId !== 'number' || !shared.has(tabId)) throw new Error('This tab is not shared with the agent (it is not in the Agent tab group).');
}

// One attach per tab at a time: the relay may ask twice for a new tab (it opened it, and it joined the group).
const attaching = new Map();
async function attach(target) {
  requireShared(target?.tabId);
  const tabId = target.tabId;
  if (attached.has(tabId)) return {};
  let pending = attaching.get(tabId);
  if (!pending) {
    pending = attachOnce(tabId).finally(() => attaching.delete(tabId));
    attaching.set(tabId, pending);
  }
  await pending;
  return {};
}

async function attachOnce(tabId) {
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
  } catch (e) {
    if (!/already attached/i.test(String(e?.message))) throw e;
    // Attached by this extension before its service worker restarted: reuse that attachment.
    const { attachedTabs = [] } = await chrome.storage.session.get('attachedTabs');
    if (!attachedTabs.includes(tabId)) throw new Error('Another debugger (DevTools or another extension) is attached to this tab. Close it and try again.');
  }
  attached.add(tabId);
  await rememberAttached();
}

/** Survives service-worker restarts (not browser restarts, which end every attachment anyway). */
function rememberAttached() {
  return chrome.storage.session.set({ attachedTabs: [...attached] });
}

const handlers = {
  'chrome.debugger.attach': ([target]) => attach(target),
  'chrome.debugger.sendCommand': async ([target, method, params]) => {
    requireShared(target?.tabId);
    if (!attached.has(target.tabId)) await attach({ tabId: target.tabId });
    const debuggee = target.sessionId ? { tabId: target.tabId, sessionId: target.sessionId } : { tabId: target.tabId };
    return await chrome.debugger.sendCommand(debuggee, method, params ?? {}) ?? {};
  },
  'chrome.tabs.create': async ([options]) => {
    const url = typeof options?.url === 'string' ? options.url : 'about:blank';
    const tab = await chrome.tabs.create({ url, active: options?.active !== false });
    await addToGroup(tab.id);
    return { id: tab.id };
  },
  'chrome.tabs.remove': async ([tabId]) => {
    requireShared(tabId);
    await chrome.tabs.remove(tabId);
    return {};
  },
};

// ---------- relay connection ----------

function send(message) {
  if (socket?.readyState === WebSocket.OPEN && (welcomed || message.method === 'hello')) socket.send(JSON.stringify(message));
}

// Single flight: alarms, start-up and settings changes can all ask to connect at once. A request that
// arrives mid-attempt runs one more attempt afterwards, so it sees the newest settings.
let connecting = null;
let again = false;
function connect() {
  if (connecting) { again = true; return connecting; }
  connecting = (async () => {
    do { again = false; await openConnection(); } while (again);
  })().finally(() => { connecting = null; });
  return connecting;
}

async function openConnection() {
  clearTimeout(retryTimer);
  retryTimer = null;
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return;
  const s = await settings();
  if (!s.relayUrl || !s.key) { await setStatus('unconfigured', 'Open the extension options to connect.'); return; }
  let url;
  try { url = extensionUrl(s.relayUrl); } catch { await setStatus('error', 'The relay address is not a valid URL.'); return; }
  await loadShared();
  welcomed = false;
  await setStatus('connecting', url);
  const ws = new WebSocket(url);
  socket = ws;
  ws.onopen = async () => {
    const platform = await chrome.runtime.getPlatformInfo().catch(() => ({ os: 'unknown' }));
    ws.send(JSON.stringify({ method: 'hello', params: { protocol: PROTOCOL, key: s.key, deviceId: s.deviceId, name: s.name || 'Chrome', os: platform.os, version: VERSION } }));
  };
  ws.onmessage = event => void onMessage(ws, event.data);
  ws.onclose = event => {
    if (socket !== ws) return;
    socket = null;
    welcomed = false;
    clearInterval(pingTimer);
    const permanent = [4401, 4426, 4400].includes(event.code);
    void setStatus('error', event.reason || `Disconnected (${event.code})`);
    if (!permanent) scheduleRetry();
  };
}

function scheduleRetry() {
  if (retryTimer) return;
  retryTimer = setTimeout(() => { retryTimer = null; void connect(); }, retryDelay);
  retryDelay = Math.min(retryDelay * 2, 30_000);
}

async function onMessage(ws, raw) {
  let message;
  try { message = JSON.parse(raw); } catch { return; }
  if (message.method === 'welcome') {
    welcomed = true;
    retryDelay = 1000;
    await setStatus('connected', message.params?.name ?? '', message.params?.member ?? '');
    for (const tabId of shared) send({ method: 'tabs.added', params: { tabId } });
    clearInterval(pingTimer);
    // Regular traffic also keeps the service worker alive while connected.
    pingTimer = setInterval(() => send({ method: 'ping' }), 20_000);
    return;
  }
  if (typeof message.id !== 'number') return;
  const handler = handlers[message.method];
  try {
    if (!handler) throw new Error(`Unsupported request ${message.method}`);
    const result = await handler(message.params ?? []);
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ id: message.id, result: result ?? {} }));
  } catch (e) {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ id: message.id, error: { message: String(e?.message ?? e) } }));
  }
}

// ---------- popup / options ----------

chrome.runtime.onMessage.addListener((request, _sender, reply) => {
  (async () => {
    if (request?.type === 'share-current' || request?.type === 'unshare-current') {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (!tab?.id) throw new Error('No active tab');
      if (/^(chrome|edge|chrome-extension|devtools):/.test(tab.url ?? '')) throw new Error('Chrome does not allow sharing this kind of page.');
      if (request.type === 'share-current') await addToGroup(tab.id);
      else { await chrome.tabs.ungroup(tab.id); await unshare(tab.id); }
      return { ok: true };
    }
    if (request?.type === 'reconnect') { socket?.close(1000, 'Reconnecting'); socket = null; retryDelay = 1000; await connect(); return { ok: true }; }
    if (request?.type === 'state') {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      return { shared: shared.size, currentShared: tab?.id !== undefined && shared.has(tab.id) };
    }
    return { ok: false };
  })().then(reply, e => reply({ ok: false, error: String(e?.message ?? e) }));
  return true;
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && (changes.relayUrl || changes.key || changes.name)) {
    socket?.close(1000, 'Settings changed');
    socket = null;
    retryDelay = 1000;
    void connect();
  }
});

chrome.alarms.create('keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === 'keepalive') void connect(); });
chrome.runtime.onStartup.addListener(() => void connect());
chrome.runtime.onInstalled.addListener(() => void connect());
void connect();
