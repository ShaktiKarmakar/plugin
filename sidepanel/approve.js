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
  const isChromeScope = info.scope === 'chrome';
  document.getElementById('agent').textContent = info.agent || 'An agent';
  document.getElementById('summary').textContent = info.summary;
  if (isChromeScope) {
    document.getElementById('headlineAction').textContent = 'wants to access';
    document.getElementById('host').textContent = 'Chrome';
    document.getElementById('kind').textContent =
      'One-time permission to let agents browse, click, and type in Chrome (your blocked & read-only site rules still apply)';
    document.getElementById('allowChrome').classList.remove('hidden');
    document.getElementById('allowSession').classList.add('hidden');
    document.getElementById('allowOnce').classList.add('hidden');
    document.getElementById('allowSessionChrome').classList.remove('hidden');
    document.getElementById('alwaysAllowSite').classList.add('hidden');
    document.getElementById('alwaysReadOnlySite').classList.add('hidden');
    document.getElementById('footerNote').textContent =
      'You can revoke agent access or add per-site rules any time in TabSocket Settings → Site permissions. This request expires in 2 minutes.';
  } else {
    document.getElementById('host').textContent = info.host;
    document.getElementById('kind').textContent =
      info.tool === 'close_tab'
        ? 'Closing browser tabs'
        : info.category === 'dangerous'
          ? 'High-risk action (asked every time)'
          : 'Action: clicking, typing or navigating';
    if (info.every) {
      document.getElementById('allowSession').classList.add('hidden');
      document.getElementById('allowOnce').classList.remove('hidden');
      if (info.tool !== 'close_tab') {
        document.getElementById('danger').classList.remove('hidden');
      }
    }
    if (info.hideSiteRules) {
      document.querySelector('.secondary')?.classList.add('hidden');
    }
  }
  guardAgainstOverlays();
  for (const btn of document.querySelectorAll('button[data-decision]')) {
    btn.addEventListener('click', async () => {
      if (btn.disabled) return;
      await send('APPROVAL_DECISION', { decision: btn.dataset.decision });
      // As a popup, close ourselves; as an in-page card the background removes the frame.
      if (window.top === window) window.close();
    });
  }
}

/**
 * As an in-page card we sit inside a page we do not trust. That page cannot script this
 * frame, but it could draw over it (hide the summary, leave "Allow" showing). Granting
 * buttons therefore stay disabled until the browser itself reports that the whole card has
 * been fully visible, with nothing painted on top, for a moment. Deny always works.
 */
function guardAgainstOverlays() {
  if (window.top === window) return; // our own popup window: nothing can cover it
  const granting = [...document.querySelectorAll('button[data-decision]')].filter((b) => b.dataset.decision !== 'denied');
  const occludedEl = document.getElementById('occluded');
  const popoutBtn = document.getElementById('popout');
  popoutBtn?.addEventListener('click', () => {
    send('APPROVAL_POPOUT').catch(() => {});
  });
  const supported = typeof IntersectionObserver === 'function' && 'isVisible' in IntersectionObserverEntry.prototype;
  if (!supported) return;
  const setEnabled = (on) => {
    for (const b of granting) {
      b.disabled = !on;
      b.style.opacity = on ? '' : '0.45';
      b.title = on ? '' : 'Something on the page is covering this prompt.';
    }
    if (on) occludedEl?.classList.add('hidden');
  };
  setEnabled(false);
  let enableTimer = null;
  let noticeTimer = setTimeout(() => occludedEl?.classList.remove('hidden'), 1200);
  const io = new IntersectionObserver(
    (entries) => {
      const latest = entries[entries.length - 1];
      const visible = Boolean(latest && latest.isIntersecting && latest.intersectionRatio >= 0.99 && latest.isVisible);
      clearTimeout(enableTimer);
      clearTimeout(noticeTimer);
      if (visible) {
        enableTimer = setTimeout(() => setEnabled(true), 350);
      } else {
        setEnabled(false);
        noticeTimer = setTimeout(() => occludedEl?.classList.remove('hidden'), 1200);
      }
    },
    { threshold: [0, 0.99, 1], trackVisibility: true, delay: 100 }
  );
  io.observe(document.documentElement);
}
