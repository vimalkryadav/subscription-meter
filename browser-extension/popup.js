const $ = id => document.getElementById(id);
const labels = { connected: 'Connected', connecting: 'Connecting…', error: 'Not connected', unconfigured: 'Not set up' };

async function render() {
  const { status } = await chrome.storage.session.get('status');
  const s = status ?? { state: 'connecting', detail: '' };
  $('state').textContent = labels[s.state] ?? s.state;
  $('state').className = 'state ' + s.state;
  $('detail').textContent = s.state === 'connected' ? '' : s.detail;
  $('member').textContent = s.member ? `Signed in as ${s.member}${s.detail ? ' · this browser: ' + s.detail : ''}` : '';
  const state = await chrome.runtime.sendMessage({ type: 'state' }).catch(() => null);
  if (state) {
    $('tabs').textContent = `${state.shared} tab(s) shared with agents`;
    $('share').hidden = state.currentShared;
    $('unshare').hidden = !state.currentShared;
  }
}

async function act(type) {
  $('error').textContent = '';
  const reply = await chrome.runtime.sendMessage({ type });
  if (!reply?.ok && reply?.error) $('error').textContent = reply.error;
  await render();
}

$('share').onclick = () => act('share-current');
$('unshare').onclick = () => act('unshare-current');
$('reconnect').onclick = () => act('reconnect');
$('options').onclick = () => chrome.runtime.openOptionsPage();
chrome.storage.onChanged.addListener(() => void render());
void render();
