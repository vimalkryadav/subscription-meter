const $ = id => document.getElementById(id);
const s = await chrome.storage.local.get(['relayUrl', 'key', 'name', 'deviceId']);
const bundled = s.relayUrl ? {} : await fetch(chrome.runtime.getURL('config.json')).then(r => r.ok ? r.json() : {}).catch(() => ({}));
$('relayUrl').value = s.relayUrl ?? bundled.relayUrl ?? '';
$('key').value = s.key ?? '';
$('name').value = s.name ?? '';
$('deviceId').textContent = s.deviceId ?? '(assigned on first connection)';
$('form').onsubmit = async event => {
  event.preventDefault();
  try { new URL($('relayUrl').value.trim()); } catch { $('saved').textContent = 'The relay address must be a full URL.'; return; }
  await chrome.storage.local.set({ relayUrl: $('relayUrl').value.trim(), key: $('key').value.trim(), name: $('name').value.trim() });
  $('saved').textContent = 'Saved. Connecting…';
  setTimeout(async () => {
    const { status } = await chrome.storage.session.get('status');
    $('saved').textContent = status?.state === 'connected' ? `Connected as ${status.member}.` : (status?.detail || 'Not connected yet.');
  }, 2500);
};
