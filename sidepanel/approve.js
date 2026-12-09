const id = new URLSearchParams(location.search).get('id');

function send(type, extra = {}) {
  return chrome.runtime.sendMessage({ target: 'TABSOCKET_BG', type, id, ...extra });
}

if (typeof window.matchMedia === 'function') {
  const mq = window.matchMedia('(prefers-color-scheme: dark)');
  const syncScheme = () => send('SET_COLOR_SCHEME', { scheme: mq.matches ? 'dark' : 'light' }).catch(() => {});
  syncScheme();
  mq.addEventListener?.('change', syncScheme);
}

const res = await send('GET_APPROVAL');
if (!res?.ok) {
  document.body.textContent = res?.error || 'This request has expired.';
} else {
  const { info } = res;
  document.getElementById('agent').textContent = info.agent || 'An agent';
  document.getElementById('host').textContent = info.host;
  document.getElementById('summary').textContent = info.summary;
  document.getElementById('kind').textContent =
    info.category === 'dangerous' ? 'High-risk action (asked every time)' : 'Action: clicking, typing or navigating';
  if (info.every) {
    document.getElementById('allowSession').classList.add('hidden');
    document.getElementById('allowOnce').classList.remove('hidden');
    document.getElementById('danger').classList.remove('hidden');
  }
  for (const btn of document.querySelectorAll('button[data-decision]')) {
    btn.addEventListener('click', async () => {
      await send('APPROVAL_DECISION', { decision: btn.dataset.decision });
      // As a popup, close ourselves; as an in-page card the background removes the frame.
      if (window.top === window) window.close();
    });
  }
}
