/**
 * Manifest V3 Background Service Worker
 * - Opens the Side Panel on action icon click
 * - Executes browser tools for the Side Panel agent loop and for external agents (MCP tunnel)
 * - Gives every external (MCP) session its own Chrome tab group so it never hijacks the user's tab
 * - Uses the Chrome DevTools Protocol for trusted input, screenshots, JS and console/network capture,
 *   falling back to content-script synthetic events when the debugger is unavailable
 */

import * as cdp from './cdp.js';
import {
  SITE_RULES_KEY,
  DEFAULT_SITE_RULES,
  hostOf,
  effectiveMode,
  decide,
  denialMessage,
  upsertRule,
} from './site-policy.js';
import { toolCallCategory } from '../tools/definitions.js';

const STORAGE_KEY = 'tabsocket_settings_v1';
const SESSIONS_KEY = 'tabsocket_sessions_v1';
const COLOR_SCHEME_KEY = 'tabsocket_color_scheme_v1';

const ACTION_ICONS = {
  dark: {
    16: 'icons/icon16.png',
    32: 'icons/icon32.png',
    48: 'icons/icon48.png',
    128: 'icons/icon128.png',
  },
  light: {
    16: 'icons/icon16-light.png',
    32: 'icons/icon32-light.png',
    48: 'icons/icon48-light.png',
    128: 'icons/icon128-light.png',
  },
};

async function applyActionIcon(scheme) {
  const mode = scheme === 'light' ? 'light' : 'dark';
  if (!chrome.action?.setIcon) return;
  await chrome.action.setIcon({ path: ACTION_ICONS[mode] }).catch(() => {});
}

async function restoreActionIcon() {
  try {
    const stored = await chrome.storage.local.get(COLOR_SCHEME_KEY);
    if (stored?.[COLOR_SCHEME_KEY]) {
      await applyActionIcon(stored[COLOR_SCHEME_KEY]);
    }
  } catch {
    // Ignore storage read issues during startup
  }
}

const RESTRICTED_PREFIXES = [
  'chrome://',
  'chrome-extension://',
  'edge://',
  'brave://',
  'about:',
  'devtools://',
  'view-source:',
  'https://chrome.google.com/webstore',
  'https://chromewebstore.google.com',
];

function isRestrictedUrl(url = '') {
  if (!url) return true;
  return RESTRICTED_PREFIXES.some((prefix) => url.startsWith(prefix));
}

function isSafeNavigationUrl(url = '') {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function json(data) {
  return { content: JSON.stringify(data) };
}

function wrapUntrustedPageData(data) {
  return `<untrusted_webpage_content>\n${JSON.stringify(data, null, 2)}\n</untrusted_webpage_content>`;
}

function untrusted(data) {
  return { content: wrapUntrustedPageData(data) };
}

async function getSettings() {
  const stored = await chrome.storage.local.get(STORAGE_KEY);
  return stored?.[STORAGE_KEY] || {};
}

async function trustedInputEnabled() {
  if (!cdp.isCdpAvailable()) return false;
  const settings = await getSettings();
  return settings.trustedInput !== false;
}

// ------------------------------------------------------------------ sessions & tab groups

/** sessionId -> { id, label, groupId, windowId, tabId } (persisted across SW restarts) */
let sessionsCache = null;

async function loadSessions() {
  if (sessionsCache) return sessionsCache;
  const area = chrome.storage.session || chrome.storage.local;
  const stored = await area.get(SESSIONS_KEY);
  sessionsCache = stored?.[SESSIONS_KEY] || {};
  return sessionsCache;
}

async function saveSessions() {
  const area = chrome.storage.session || chrome.storage.local;
  await area.set({ [SESSIONS_KEY]: sessionsCache || {} });
}

async function getSession(sessionInfo) {
  if (!sessionInfo?.id) return null;
  const sessions = await loadSessions();
  if (!sessions[sessionInfo.id]) {
    sessions[sessionInfo.id] = {
      id: sessionInfo.id,
      label: String(sessionInfo.label || 'Agent').slice(0, 24),
      groupId: null,
      windowId: null,
      tabId: null,
      approvedHosts: [],
      lastUsed: Date.now(),
    };
  }
  const session = sessions[sessionInfo.id];
  session.lastUsed = Date.now();
  session.approvedHosts ||= [];
  await saveSessions();
  return session;
}

async function tabExists(tabId) {
  if (typeof tabId !== 'number') return null;
  try {
    return await chrome.tabs.get(tabId);
  } catch {
    return null;
  }
}

async function groupExists(groupId) {
  if (typeof groupId !== 'number' || groupId < 0 || !chrome.tabGroups) return false;
  try {
    await chrome.tabGroups.get(groupId);
    return true;
  } catch {
    return false;
  }
}

async function addTabToSessionGroup(session, tab) {
  if (!chrome.tabs.group) return;
  try {
    if (await groupExists(session.groupId)) {
      await chrome.tabs.group({ groupId: session.groupId, tabIds: [tab.id] });
    } else {
      session.groupId = await chrome.tabs.group({
        tabIds: [tab.id],
        createProperties: { windowId: tab.windowId },
      });
      await chrome.tabGroups?.update(session.groupId, {
        title: `TabSocket · ${session.label}`,
        color: 'purple',
        collapsed: false,
      });
    }
    session.windowId = tab.windowId;
  } catch {
    // Grouping is cosmetic isolation; never fail the tool because of it.
  }
}

const AGENT_WINDOW_KEY = 'tabsocket_agent_window_v1';

async function windowExists(windowId) {
  if (typeof windowId !== 'number') return false;
  try {
    await chrome.windows.get(windowId);
    return true;
  } catch {
    return false;
  }
}

/** 'current' (default): agent tabs go in a tab group in the user's window. 'separate': one unfocused agent window. */
function tabPlacement(settings) {
  return settings.agentTabPlacement === 'separate' ? 'separate' : 'current';
}

/** The user's normal browser window (never a popup), or undefined when none is open. */
async function userWindowId() {
  try {
    const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
    if (win && win.type === 'normal') return win.id;
  } catch {
    // no window focused yet
  }
  const [any] = await chrome.windows.getAll({ windowTypes: ['normal'] });
  return any?.id;
}

/**
 * Open a tab for an agent session without stealing focus.
 * Default ("current"): a background tab in the user's existing window, inside the session's
 * tab group. A window is only created when no normal Chrome window is open.
 * "separate": tabs live in one unfocused TabSocket window, where they are the active tab, so
 * pages keep rendering. foreground=true brings the tab and window to the front.
 */
async function createSessionTab(session, url, { foreground = false } = {}) {
  const settings = await getSettings();
  const placement = tabPlacement(settings);
  let created;

  let windowId;
  if (session && (await groupExists(session.groupId))) {
    windowId = (await chrome.tabGroups.get(session.groupId)).windowId;
  } else if (placement === 'current') {
    windowId = await userWindowId();
    if (windowId === undefined) {
      const win = await chrome.windows.create({ url: url || 'about:blank', focused: Boolean(foreground), type: 'normal' });
      created = win.tabs?.[0];
      windowId = win.id;
    }
  } else if (session && placement === 'separate') {
    const area = chrome.storage.session || chrome.storage.local;
    const stored = (await area.get(AGENT_WINDOW_KEY))[AGENT_WINDOW_KEY];
    if (await windowExists(stored)) {
      windowId = stored;
    } else {
      const win = await chrome.windows.create({
        url: url || 'about:blank',
        focused: Boolean(foreground),
        type: 'normal',
        width: 1280,
        height: 900,
      });
      await area.set({ [AGENT_WINDOW_KEY]: win.id });
      created = win.tabs?.[0];
      windowId = win.id;
    }
  }

  if (!created) {
    const activeInWindow = placement === 'separate' && session ? true : Boolean(foreground);
    created = await chrome.tabs.create({
      url: url || 'about:blank',
      active: activeInWindow,
      ...(windowId !== undefined ? { windowId } : {}),
    });
  }
  if (session) {
    await addTabToSessionGroup(session, created);
    session.tabId = created.id;
    await saveSessions();
  }
  if (foreground) await bringToFront(created.id);
  if (url) {
    await watchNetwork(created.id);
    await waitForTabComplete(created.id);
    await waitForPageSettle(await chrome.tabs.get(created.id));
  }
  return chrome.tabs.get(created.id);
}

async function bringToFront(tabId) {
  const t = await chrome.tabs.update(tabId, { active: true });
  await chrome.windows.update(t.windowId, { focused: true }).catch(() => {});
}

/** Make the tab the visible tab of its own window (needed for rendering), without focusing the window. */
async function ensureRendered(tab) {
  if (tab.active) return tab;
  const settings = await getSettings();
  const ownsWindow = tabPlacement(settings) === 'separate';
  if (ownsWindow) return chrome.tabs.update(tab.id, { active: true });
  return tab;
}

async function endSession(sessionInfo) {
  const sessions = await loadSessions();
  const session = sessions[sessionInfo?.id];
  if (!session) return { ok: true, ended: false };
  const settings = await getSettings();
  const mode = settings.onSessionEnd || 'ungroup';
  const tabs = await sessionTabs(session).catch(() => []);
  const ids = tabs.map((t) => t.id);
  for (const id of ids) cdp.detach(id);
  if (ids.length) {
    if (mode === 'close') await chrome.tabs.remove(ids).catch(() => {});
    else if (mode === 'ungroup') await chrome.tabs.ungroup(ids).catch(() => {});
  }
  delete sessions[session.id];
  await saveSessions();
  return { ok: true, ended: true, tabs: ids.length, mode };
}

async function sessionTabs(session) {
  if (!session || !(await groupExists(session.groupId))) {
    const t = await tabExists(session?.tabId);
    return t ? [t] : [];
  }
  return chrome.tabs.query({ groupId: session.groupId });
}

/**
 * Pick the tab a tool acts on:
 *   explicit tab_id > session working tab > any tab in the session group > new session tab;
 *   for the side panel (no session): the active tab of the focused window.
 */
async function resolveTab(args, session, { create = true } = {}) {
  if (typeof args?.tab_id === 'number') {
    const t = await tabExists(args.tab_id);
    if (!t) throw new Error(`Tab ${args.tab_id} no longer exists. Call list_tabs.`);
    return t;
  }
  if (session) {
    const current = await tabExists(session.tabId);
    if (current) return current;
    const inGroup = await sessionTabs(session);
    if (inGroup.length) {
      session.tabId = inGroup[0].id;
      await saveSessions();
      return inGroup[0];
    }
    if (!create) return null;
    return createSessionTab(session);
  }
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) throw new Error('No active tab.');
  return tab;
}

function tabSummary(t, session) {
  return {
    tab_id: t.id,
    title: t.title || '',
    url: t.url || '',
    active: Boolean(t.active),
    ...(session ? { working_tab: t.id === session.tabId } : {}),
  };
}

// ------------------------------------------------------------------ content script bridge

async function ensureContentScript(tab) {
  if (isRestrictedUrl(tab.url)) {
    throw new Error(
      `Cannot inspect or automate this page (${tab.url || 'blank tab'}). Navigate to a normal http/https page first.`
    );
  }
  await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    files: ['src/content/content.js'],
  });
}

async function sendToContent(tab, type, payload = {}) {
  await ensureContentScript(tab);
  const res = await chrome.tabs.sendMessage(tab.id, { target: 'TABSOCKET_CONTENT', type, payload });
  if (res === undefined) throw new Error('The page did not respond (it may be navigating). Try again.');
  return res;
}

// ------------------------------------------------------------------ agent overlay (cursor + live glow)

/** How long the page glow stays on without another tool call. Side-panel runs end it explicitly. */
const LIVE_TTL_MCP_MS = 20000;
const LIVE_TTL_PANEL_MS = 120000;
/** How long a Stop pressed on the page blocks further MCP calls on that tab. */
const STOP_HOLD_MS = 60000;

const liveTabs = new Set();
/** tabId -> time the user pressed Stop on the page */
const stoppedTabs = new Map();

async function overlayEnabled() {
  const settings = await getSettings();
  return settings.showAgentCursor !== false;
}

/** Turn on (or refresh) the glow, pill and cursor on the tab the agent is driving. */
async function markLive(tab, session) {
  if (!tab?.id || isRestrictedUrl(tab.url) || !(await overlayEnabled())) return;
  liveTabs.add(tab.id);
  await sendToContent(tab, 'AGENT_ACTIVE', {
    ttl_ms: session ? LIVE_TTL_MCP_MS : LIVE_TTL_PANEL_MS,
  }).catch(() => {});
}

async function endLive(tabIds = [...liveTabs]) {
  for (const id of tabIds) {
    liveTabs.delete(id);
    await chrome.tabs.sendMessage(id, { target: 'TABSOCKET_CONTENT', type: 'AGENT_IDLE' }).catch(() => {});
  }
}

/** Glide the visible cursor to (x, y) and wait until it arrives, so the click lands under it. */
async function cursorMove(tab, x, y) {
  if (!liveTabs.has(tab.id)) return;
  const res = await sendToContent(tab, 'CURSOR_MOVE', { x, y }).catch(() => null);
  if (res?.ms) await sleep(res.ms);
}

async function cursorClick(tab, x, y) {
  if (!liveTabs.has(tab.id)) return;
  await sendToContent(tab, 'CURSOR_CLICK', { x, y }).catch(() => {});
}

/** Resolve the tab a tool acts on, refuse it after the user pressed Stop, and show the live overlay. */
async function toolTab(args, session) {
  const tab = await resolveTab(args, session);
  const stoppedAt = stoppedTabs.get(tab.id);
  if (stoppedAt && Date.now() - stoppedAt > STOP_HOLD_MS) stoppedTabs.delete(tab.id);
  if (session && stoppedTabs.has(tab.id)) {
    throw new Error('The user pressed Stop on this tab. Ask them before continuing.');
  }
  await markLive(tab, session);
  return tab;
}

function waitForTabComplete(tabId, timeoutMs = 12000) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      clearTimeout(timer);
      resolve();
    };
    const onUpdated = (updatedId, info) => {
      if (updatedId === tabId && info.status === 'complete') finish();
    };
    chrome.tabs.onUpdated.addListener(onUpdated);
    const timer = setTimeout(finish, timeoutMs);
    chrome.tabs.get(tabId).then((t) => {
      if (t.status === 'complete') setTimeout(finish, 50);
    }).catch(finish);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Wait until the page has finished loading its content: no data requests (fetch/XHR/
 * document/script) in flight and no DOM nodes or text changing for quietMs, at most maxMs.
 * Single-page apps (LinkedIn, Gmail, …) fire the load event on an empty shell and fetch
 * their content afterwards, so reading right after navigation returned a near-empty page.
 * Network state comes from CDP when trusted input is on; otherwise only the DOM is watched.
 * Best effort: restricted or non-scriptable pages skip it.
 */
async function waitForPageSettle(tab, { quietMs = 500, maxMs = 6000 } = {}) {
  if (!tab?.url || !/^https?:/i.test(tab.url)) return;
  const deadline = Date.now() + maxMs;
  const busy = () => (cdp.pendingDataRequests(tab.id) || 0) > 0;
  try {
    for (let round = 0; round < 10; round += 1) {
      while (busy() && Date.now() < deadline) await sleep(100);
      const left = deadline - Date.now();
      if (left <= 0) return;
      await Promise.race([
        sendToContent(tab, 'WAIT_FOR_SETTLE', { quietMs, maxMs: left }),
        sleep(left + 1000),
      ]);
      if (!busy()) return; // DOM quiet and nothing new started loading meanwhile
    }
  } catch {
    // page not scriptable or navigating again; ignore
  }
}

/** Watch the tab's network (for waitForPageSettle) when trusted input is on. */
async function watchNetwork(tabId) {
  if (await trustedInputEnabled()) await cdp.attach(tabId).catch(() => {});
}

// ------------------------------------------------------------------ screenshots & coordinates

const MAX_SHOT_EDGE = 1568;
const MAX_SHOT_PIXELS = 1_150_000;
/** tabId -> scale (screenshot px per CSS px) of the most recent screenshot */
const shotScale = new Map();

export function screenshotScaleFor(cssWidth, cssHeight) {
  const w = Math.max(1, cssWidth);
  const h = Math.max(1, cssHeight);
  return Math.min(1, MAX_SHOT_EDGE / Math.max(w, h), Math.sqrt(MAX_SHOT_PIXELS / (w * h)));
}

async function resizeJpeg(base64, targetW, targetH, sourceType = 'image/jpeg') {
  if (typeof OffscreenCanvas === 'undefined' || typeof createImageBitmap === 'undefined') {
    return { data: base64, width: null, height: null };
  }
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([bytes], { type: sourceType }));
  const w = Math.max(1, Math.round(targetW));
  const h = Math.max(1, Math.round(targetH));
  if (bitmap.width === w && bitmap.height === h && sourceType === 'image/jpeg') {
    bitmap.close?.();
    return { data: base64, width: w, height: h };
  }
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, 0, 0, w, h);
  bitmap.close?.();
  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.8 });
  const buf = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < buf.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
  }
  return { data: btoa(bin), width: w, height: h };
}

async function viewportOf(tab) {
  try {
    const v = await sendToContent(tab, 'VIEWPORT');
    if (v?.ok) return v;
  } catch {
    // fall through
  }
  return { width: tab.width || 1280, height: tab.height || 800, devicePixelRatio: 1 };
}

/**
 * Screenshot for the model (resized JPEG, defines the computer-tool coordinate space).
 * keepFull: 'png' | 'jpeg' also returns the full-resolution capture for saving to disk.
 */
/** Run a capture with the agent overlay hidden, so the model never sees its own cursor or glow. */
async function withOverlayHidden(tab, capture) {
  const hide = liveTabs.has(tab.id);
  if (hide) await sendToContent(tab, 'OVERLAY_HIDE').catch(() => {});
  try {
    return await capture();
  } finally {
    if (hide) sendToContent(tab, 'OVERLAY_SHOW').catch(() => {});
  }
}

async function takeScreenshot(tab, { keepFull = null } = {}) {
  if (isRestrictedUrl(tab.url)) throw new Error('Cannot capture screenshots of browser-internal pages.');
  tab = await ensureRendered(tab);
  const vp = await viewportOf(tab);
  const format = keepFull === 'png' ? 'png' : 'jpeg';
  let raw = null;

  raw = await withOverlayHidden(tab, async () => {
    let data = null;
    if (await trustedInputEnabled()) {
      try {
        data = await Promise.race([
          cdp.captureScreenshot(tab.id, { format }),
          sleep(6000).then(() => null),
        ]);
      } catch {
        data = null;
      }
    }
    if (!data) {
      // captureVisibleTab only sees the active tab of a window.
      if (!tab.active) {
        await chrome.tabs.update(tab.id, { active: true });
        await sleep(250);
      }
      const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, format === 'png' ? { format: 'png' } : { format: 'jpeg', quality: 80 });
      data = dataUrl.replace(/^data:image\/\w+;base64,/, '');
    }
    return data;
  });

  const scale = screenshotScaleFor(vp.width, vp.height);
  const resized = await resizeJpeg(raw, vp.width * scale, vp.height * scale, `image/${format}`);
  shotScale.set(tab.id, resized.width ? resized.width / vp.width : 1 / (vp.devicePixelRatio || 1));
  return {
    image: { mimeType: 'image/jpeg', data: resized.data },
    width: resized.width,
    height: resized.height,
    viewport: { width: vp.width, height: vp.height },
    ...(keepFull ? { full: { mimeType: `image/${format}`, data: raw } } : {}),
  };
}

function wantedFullFormat(args, session) {
  if (!session || !args?.save_to) return null;
  return /\.png$/i.test(args.save_to) ? 'png' : 'jpeg';
}

function screenshotResult(tab, shot, extra = {}) {
  return {
    content: JSON.stringify({
      ok: true,
      tab_id: tab.id,
      url: tab.url,
      title: tab.title,
      width: shot.width,
      height: shot.height,
      note: 'Coordinates for the computer tool are in this image\'s pixel space.',
      ...extra,
    }),
    image: shot.image,
    // Written to disk by the MCP bridge (in the agent's working directory), never sent to the model.
    ...(shot.full ? { file: shot.full } : {}),
  };
}

const PAPER_SIZES = { a4: [8.27, 11.69], letter: [8.5, 11], legal: [8.5, 14] };

async function savePdf(tab, args, session) {
  if (isRestrictedUrl(tab.url)) throw new Error('Cannot print browser-internal pages.');
  if (!(await trustedInputEnabled())) {
    throw new Error('save_pdf needs trusted input (chrome.debugger) to be enabled in TabSocket settings.');
  }
  const [w, h] = PAPER_SIZES[args.paper] || PAPER_SIZES.a4;
  const res = await cdp.send(tab.id, 'Page.printToPDF', {
    landscape: Boolean(args.landscape),
    printBackground: args.print_background !== false,
    paperWidth: w,
    paperHeight: h,
    marginTop: 0.4,
    marginBottom: 0.4,
    marginLeft: 0.4,
    marginRight: 0.4,
  });
  const bytes = Math.round((res.data.length * 3) / 4);
  if (session) {
    return {
      content: JSON.stringify({ ok: true, tab_id: tab.id, title: tab.title, bytes }),
      file: { mimeType: 'application/pdf', data: res.data },
    };
  }
  const safeName = (tab.title || 'page').replace(/[^\w .-]+/g, '_').slice(0, 80).trim() || 'page';
  const downloadId = await chrome.downloads.download({
    url: `data:application/pdf;base64,${res.data}`,
    filename: `${safeName}.pdf`,
    saveAs: false,
  });
  return json({ ok: true, tab_id: tab.id, downloaded: `${safeName}.pdf`, download_id: downloadId, bytes });
}

async function uploadFiles(tab, args) {
  if (!(await trustedInputEnabled())) {
    throw new Error('file_upload needs trusted input (chrome.debugger) to be enabled in TabSocket settings.');
  }
  const paths = Array.isArray(args.paths) ? args.paths.map(String) : [];
  if (!paths.length) return json({ ok: false, error: 'paths is required.' });
  if (!paths.every((p) => p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p))) {
    return json({ ok: false, error: 'file_upload is only available to external agents (MCP), which resolve file paths.' });
  }
  const m = String(args.ref || '').match(/(\d+)/);
  if (!m) return json({ ok: false, error: 'ref is required.' });
  await sendToContent(tab, 'SCROLL_PAGE', { ref: args.ref }); // ensures content script + ref exist
  const found = await cdp.send(tab.id, 'Runtime.evaluate', {
    expression: `(() => { const sel = '[data-tabsocket-ref="${m[1]}"]'; const q = [document];
      while (q.length) { const r = q.shift(); const f = r.querySelector(sel); if (f) return f;
        for (const n of r.querySelectorAll('*')) if (n.shadowRoot) q.push(n.shadowRoot); }
      return null; })()`,
    returnByValue: false,
  });
  const objectId = found?.result?.objectId;
  if (!objectId) return json({ ok: false, error: `Element ${args.ref} not found. Call read_page or find again.` });
  const check = await cdp.send(tab.id, 'Runtime.callFunctionOn', {
    objectId,
    functionDeclaration: 'function () { return this.tagName === "INPUT" && this.type === "file" ? (this.multiple ? "multi" : "single") : "no"; }',
    returnByValue: true,
  });
  const kind = check?.result?.value;
  if (kind === 'no') {
    return json({ ok: false, error: `${args.ref} is not an <input type="file">. Use find with "file input" or "upload" to locate it (it is often hidden behind a button).` });
  }
  if (kind === 'single' && paths.length > 1) {
    return json({ ok: false, error: 'This file input accepts a single file.' });
  }
  await cdp.send(tab.id, 'DOM.setFileInputFiles', { files: paths, objectId });
  return json({ ok: true, tab_id: tab.id, attached: paths.map((p) => p.split(/[\\/]/).pop()) });
}

async function toCss(tab, coord) {
  if (!Array.isArray(coord) || coord.length < 2) throw new Error('coordinate must be [x, y].');
  let scale = shotScale.get(tab.id);
  if (!scale) {
    const vp = await viewportOf(tab);
    scale = screenshotScaleFor(vp.width, vp.height);
  }
  return [Number(coord[0]) / scale, Number(coord[1]) / scale];
}

// ------------------------------------------------------------------ input helpers

async function trustedPointForRef(tab, args, label) {
  const pt = await sendToContent(tab, 'ELEMENT_POINT', { ref: args.ref, element_id: args.element_id, label });
  return pt;
}

async function clickRef(tab, args, clickOpts = {}) {
  if (await trustedInputEnabled()) {
    const pt = await trustedPointForRef(tab, args, 'Click');
    if (!pt.ok) return pt;
    if (pt.cursor_ms) await sleep(pt.cursor_ms);
    try {
      await cdp.click(tab.id, pt.x, pt.y, clickOpts);
      cursorClick(tab, pt.x, pt.y);
      return { ok: true, clicked: pt.describe, input: 'trusted', ...(pt.warning ? { warning: pt.warning } : {}) };
    } catch {
      // fall back to synthetic below
    }
  }
  return sendToContent(tab, 'CLICK_ELEMENT', { ref: args.ref, element_id: args.element_id });
}

async function typeIntoRef(tab, args) {
  if (await trustedInputEnabled()) {
    const focus = await sendToContent(tab, 'FOCUS_ELEMENT', {
      ref: args.ref,
      element_id: args.element_id,
      clear_first: args.clear_first,
    });
    if (!focus.ok) return focus;
    if (focus.cursor_ms) await sleep(focus.cursor_ms);
    try {
      const text = String(args.text ?? '');
      if (args.clear_first !== false && text === '') {
        await cdp.pressKeys(tab.id, 'Backspace');
      } else {
        await cdp.insertText(tab.id, text);
      }
      if (args.press_enter) await cdp.pressKeys(tab.id, 'Enter');
      const val = await sendToContent(tab, 'ELEMENT_VALUE', { ref: args.ref, element_id: args.element_id }).catch(() => null);
      return {
        ok: true,
        target: focus.describe,
        input: 'trusted',
        pressEnter: Boolean(args.press_enter),
        ...(val?.ok ? { value_now: val.value } : {}),
      };
    } catch {
      // fall back to synthetic below
    }
  }
  return sendToContent(tab, 'TYPE_TEXT', args);
}

// ------------------------------------------------------------------ computer tool

async function runComputer(tab, args, session) {
  const action = args.action;
  const trusted = await trustedInputEnabled();
  const modifiers = cdp.parseModifiers(args.modifiers);

  const pointFromArgs = async (label) => {
    if (args.ref) {
      const pt = await trustedPointForRef(tab, args, label);
      if (!pt.ok) throw new Error(pt.error);
      if (pt.cursor_ms) await sleep(pt.cursor_ms);
      return { x: pt.x, y: pt.y, target: pt.describe, warning: pt.warning };
    }
    const [x, y] = await toCss(tab, args.coordinate);
    await cursorMove(tab, x, y);
    return { x, y };
  };

  const requireTrusted = () => {
    if (!trusted) {
      throw new Error(
        `computer ${action} needs trusted input (chrome.debugger). Enable "Trusted input" in TabSocket settings, or use click_element / type_text / form_input.`
      );
    }
  };

  switch (action) {
    case 'screenshot': {
      const shot = await takeScreenshot(tab, { keepFull: wantedFullFormat(args, session) });
      return screenshotResult(tab, shot);
    }

    case 'left_click':
    case 'right_click':
    case 'double_click':
    case 'triple_click': {
      const pt = await pointFromArgs('Click');
      const button = action === 'right_click' ? 'right' : 'left';
      const clickCount = action === 'double_click' ? 2 : action === 'triple_click' ? 3 : 1;
      if (trusted) {
        await cdp.click(tab.id, pt.x, pt.y, { button, clickCount, modifiers });
        cursorClick(tab, pt.x, pt.y);
        return json({ ok: true, action, x: Math.round(pt.x), y: Math.round(pt.y), input: 'trusted', ...(pt.target ? { target: pt.target } : {}), ...(pt.warning ? { warning: pt.warning } : {}) });
      }
      const res = await sendToContent(tab, 'CLICK_AT_POINT', {
        x: pt.x,
        y: pt.y,
        button: button === 'right' ? 2 : 0,
        detail: clickCount,
      });
      return json({ ...res, action });
    }

    case 'hover': {
      const pt = await pointFromArgs('Hover');
      if (trusted) {
        await cdp.mouseMove(tab.id, pt.x, pt.y, modifiers);
        return json({ ok: true, action, x: Math.round(pt.x), y: Math.round(pt.y), input: 'trusted' });
      }
      return json(await sendToContent(tab, 'CLICK_AT_POINT', { x: pt.x, y: pt.y, hover: true }));
    }

    case 'left_click_drag': {
      requireTrusted();
      const from = await toCss(tab, args.start_coordinate);
      const to = await toCss(tab, args.coordinate);
      await cursorMove(tab, from[0], from[1]);
      // The cursor glides to the drop point while the real drag runs.
      sendToContent(tab, 'CURSOR_MOVE', { x: to[0], y: to[1] }).catch(() => {});
      await cdp.drag(tab.id, from, to, modifiers);
      return json({ ok: true, action, from: from.map(Math.round), to: to.map(Math.round) });
    }

    case 'type': {
      requireTrusted();
      if (args.ref) {
        const focus = await sendToContent(tab, 'FOCUS_ELEMENT', { ref: args.ref, clear_first: false });
        if (!focus.ok) return json(focus);
      }
      await cdp.insertText(tab.id, args.text ?? '');
      return json({ ok: true, action, typedLength: String(args.text ?? '').length });
    }

    case 'key': {
      requireTrusted();
      const pressed = await cdp.pressKeys(tab.id, args.text ?? '');
      return json({ ok: true, action, pressed });
    }

    case 'scroll': {
      const dir = args.scroll_direction || 'down';
      const ticks = Math.max(1, Math.min(30, Number(args.scroll_amount) || 3));
      const delta = ticks * 100;
      if (trusted) {
        let x;
        let y;
        if (args.coordinate || args.ref) {
          ({ x, y } = await pointFromArgs('Scroll'));
        } else {
          const vp = await viewportOf(tab);
          x = vp.width / 2;
          y = vp.height / 2;
          await cursorMove(tab, x, y);
        }
        const dx = dir === 'left' ? -delta : dir === 'right' ? delta : 0;
        const dy = dir === 'up' ? -delta : dir === 'down' ? delta : 0;
        await cdp.wheel(tab.id, x, y, dx, dy);
        await sleep(150);
        return json({ ok: true, action, direction: dir, pixels: delta });
      }
      if (dir === 'left' || dir === 'right') requireTrusted();
      return json(await sendToContent(tab, 'SCROLL_PAGE', { direction: dir, amount: delta }));
    }

    case 'scroll_to': {
      if (!args.ref) throw new Error('scroll_to needs a ref.');
      return json(await sendToContent(tab, 'SCROLL_PAGE', { ref: args.ref }));
    }

    case 'wait': {
      const secs = Math.max(0, Math.min(10, Number(args.duration) || 1));
      await sleep(secs * 1000);
      return json({ ok: true, action, waited_seconds: secs });
    }

    case 'zoom': {
      requireTrusted();
      const r = args.region;
      if (!Array.isArray(r) || r.length < 4) throw new Error('zoom needs region [x0, y0, x1, y1].');
      const [x0, y0] = await toCss(tab, [r[0], r[1]]);
      const [x1, y1] = await toCss(tab, [r[2], r[3]]);
      const m = await cdp.layoutMetrics(tab.id);
      const clip = {
        x: Math.min(x0, x1) + m.pageX,
        y: Math.min(y0, y1) + m.pageY,
        width: Math.max(1, Math.abs(x1 - x0)),
        height: Math.max(1, Math.abs(y1 - y0)),
      };
      const raw = await withOverlayHidden(tab, () => cdp.captureScreenshot(tab.id, { clip }));
      return {
        content: JSON.stringify({ ok: true, action, region: r, note: 'Zoomed region at full resolution. Do not use its pixels as computer coordinates.' }),
        image: { mimeType: 'image/jpeg', data: raw },
      };
    }

    default:
      throw new Error(`Unknown computer action "${action}".`);
  }
}

// ------------------------------------------------------------------ site permissions & approvals

async function getSitePolicy() {
  const stored = await chrome.storage.local.get(SITE_RULES_KEY);
  return { ...DEFAULT_SITE_RULES, ...(stored?.[SITE_RULES_KEY] || {}) };
}

/** Host a tool call will act on, or null when the call does not touch page content. */
async function targetHostFor(name, args, session) {
  if (name === 'list_tabs' || name === 'resize_window') return null;
  if (name === 'tabs_create') return args.url ? hostOf(args.url) : null;
  if (name === 'switch_tab') return args.open_url ? hostOf(args.open_url) : null;
  if (name === 'navigate' && args.url && !args.action) return hostOf(args.url);
  if (name === 'computer' && args.action === 'wait') return null;
  const tab = await resolveTab(args, session, { create: false }).catch(() => null);
  return tab ? hostOf(tab.url) : null;
}

const pendingApprovals = new Map(); // id -> { info, resolve, timer, windowId, key }
const pendingByKey = new Map(); // dedupe key -> Promise

function describeCall(name, args) {
  switch (name) {
    case 'navigate': return args.url ? `open ${args.url}` : `${args.action} the page`;
    case 'tabs_create':
    case 'switch_tab': return `open ${args.url || args.open_url}`;
    case 'click_element': return `click ${args.ref || args.element_id}`;
    case 'type_text': return `type ${JSON.stringify(String(args.text ?? '').slice(0, 60))}`;
    case 'form_input': return `set ${args.ref} to ${JSON.stringify(String(args.value ?? '').slice(0, 60))}`;
    case 'computer': return `${args.action}${args.text ? ` ${JSON.stringify(String(args.text).slice(0, 40))}` : ''}`;
    case 'javascript_exec': return `run JavaScript:\n${String(args.code || '').slice(0, 400)}`;
    case 'file_upload': return `upload ${(args.paths || []).map((p) => p.split(/[\\/]/).pop()).join(', ')}`;
    default: return name.replace(/_/g, ' ');
  }
}

function requestUserApproval({ session, host, name, args, category, every }) {
  const key = every ? null : `${session.id}|${host}`;
  if (key && pendingByKey.has(key)) return pendingByKey.get(key);

  const id = `ap_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const promise = new Promise((resolve) => {
    const info = {
      id,
      agent: session.label,
      host,
      tool: name,
      category,
      every,
      summary: describeCall(name, args),
    };
    const timer = setTimeout(() => finishApproval(id, 'timeout'), 120000);
    pendingApprovals.set(id, { info, resolve, timer, key });
    showApproval(id).catch(() => finishApproval(id, 'denied'));
  });
  if (key) {
    pendingByKey.set(key, promise);
    promise.finally(() => pendingByKey.delete(key));
  }
  return promise;
}

/**
 * Show the approval prompt as an in-page card on the tab the user is looking at: the
 * extension's approve.html in an iframe the page cannot script. Falls back to a small
 * popup window only when that tab cannot host it (chrome:// pages, Web Store, no window).
 */
async function showApproval(id) {
  const url = chrome.runtime.getURL(`sidepanel/approve.html?id=${encodeURIComponent(id)}`);
  const windowId = await userWindowId();
  const [tab] = windowId !== undefined ? await chrome.tabs.query({ active: true, windowId }) : [];
  if (tab && !isRestrictedUrl(tab.url)) {
    try {
      const res = await sendToContent(tab, 'APPROVAL_SHOW', { id, url });
      if (res?.ok) {
        const p = pendingApprovals.get(id);
        if (p) p.tabId = tab.id;
        else sendToContent(tab, 'APPROVAL_HIDE', { id }).catch(() => {});
        return;
      }
    } catch {
      // fall through to the popup
    }
  }
  const win = await chrome.windows.create({ url, type: 'popup', width: 440, height: 360, focused: true });
  const p = pendingApprovals.get(id);
  if (p) p.windowId = win.id;
  else chrome.windows.remove(win.id).catch(() => {});
}

function finishApproval(id, decision) {
  const p = pendingApprovals.get(id);
  if (!p) return;
  pendingApprovals.delete(id);
  clearTimeout(p.timer);
  if (p.windowId !== undefined) chrome.windows.remove(p.windowId).catch(() => {});
  if (p.tabId !== undefined) {
    chrome.tabs.sendMessage(p.tabId, { target: 'TABSOCKET_CONTENT', type: 'APPROVAL_HIDE', payload: { id } }).catch(() => {});
  }
  p.resolve(decision);
}

chrome.windows?.onRemoved?.addListener((windowId) => {
  for (const [id, p] of pendingApprovals) {
    if (p.windowId === windowId) finishApproval(id, 'denied');
  }
});

// The card dies with its page: closing or navigating that tab counts as "deny".
chrome.tabs?.onRemoved?.addListener((tabId) => {
  for (const [id, p] of pendingApprovals) {
    if (p.tabId === tabId) finishApproval(id, 'denied');
  }
});
chrome.tabs?.onUpdated?.addListener((tabId, change) => {
  if (change.status !== 'loading' || !change.url) return;
  for (const [id, p] of pendingApprovals) {
    if (p.tabId === tabId) finishApproval(id, 'denied');
  }
});

/** Returns a denial tool result, or null when the call may run. */
async function enforceSitePolicy(name, args, session) {
  const host = await targetHostFor(name, args, session);
  if (!host) return null;
  const policy = await getSitePolicy();
  const { mode, source } = effectiveMode(policy, host, { forPanel: !session });
  const category = toolCallCategory(name, args);
  const verdict = decide({
    mode,
    category,
    sessionApproved: Boolean(session?.approvedHosts?.includes(host)),
  });

  if (verdict.action === 'run') return null;
  if (verdict.action === 'deny') {
    return json({ ok: false, blocked_by_user_rule: verdict.reason, site: host, error: denialMessage(verdict.reason, host, source) });
  }
  if (!session) return null; // side panel runs its own approval flow

  const decision = await requestUserApproval({ session, host, name, args, category, every: verdict.every });
  if (decision === 'allow_session') {
    if (!session.approvedHosts.includes(host)) session.approvedHosts.push(host);
    await saveSessions();
    return null;
  }
  if (decision === 'allow_once') return null;
  if (decision === 'always_allow') {
    await chrome.storage.local.set({ [SITE_RULES_KEY]: upsertRule(policy, host, 'allow') });
    return null;
  }
  if (decision === 'always_read_only') {
    await chrome.storage.local.set({ [SITE_RULES_KEY]: upsertRule(policy, host, 'read_only') });
  }
  const reason = decision === 'timeout' ? 'timeout' : decision === 'always_read_only' ? 'read_only' : 'denied';
  return json({ ok: false, denied_by_user: true, site: host, error: denialMessage(reason, host, source) });
}

// ------------------------------------------------------------------ tool dispatcher

/**
 * @param {string} name tool name from BROWSER_TOOLS
 * @param {object} args tool arguments
 * @param {{id: string, label?: string}|null} sessionInfo MCP session, or null for the side panel
 */
export async function executeTool(name, args = {}, sessionInfo = null) {
  const session = await getSession(sessionInfo);
  const denied = await enforceSitePolicy(name, args, session);
  if (denied) return denied;

  switch (name) {
    case 'list_tabs': {
      if (args.all_windows || !session) {
        const tabs = await chrome.tabs.query(args.all_windows ? {} : { currentWindow: true });
        return untrusted({ ok: true, tabs: tabs.map((t) => tabSummary(t, session)) });
      }
      const tabs = await sessionTabs(session);
      return untrusted({
        ok: true,
        working_tab_id: session.tabId,
        tabs: tabs.map((t) => tabSummary(t, session)),
        ...(tabs.length ? {} : { hint: 'This session has no tabs yet. Call tabs_create or navigate (which opens one).' }),
      });
    }

    case 'tabs_create': {
      if (args.url && !isSafeNavigationUrl(args.url)) {
        return json({ ok: false, error: 'Only http:// and https:// URLs are allowed.' });
      }
      const tab = await createSessionTab(session, args.url, { foreground: Boolean(args.foreground) });
      return json({ ok: true, tab_id: tab.id, url: tab.url, title: tab.title, foreground: Boolean(args.foreground) });
    }

    case 'switch_tab': {
      if (args.open_url) {
        if (!isSafeNavigationUrl(args.open_url)) {
          return json({ ok: false, error: 'Only http:// and https:// URLs are allowed.' });
        }
        const tab = await createSessionTab(session, args.open_url, { foreground: Boolean(args.foreground) });
        return json({ ok: true, tab_id: tab.id, url: tab.url, title: tab.title });
      }
      if (typeof args.tab_id !== 'number') {
        return json({ ok: false, error: 'Provide either tab_id or open_url.' });
      }
      let updated = await chrome.tabs.get(args.tab_id);
      if (!session || args.foreground) {
        await bringToFront(args.tab_id);
        updated = await chrome.tabs.get(args.tab_id);
      }
      if (session) {
        session.tabId = updated.id;
        await saveSessions();
      }
      return json({ ok: true, tab_id: updated.id, title: updated.title, url: updated.url });
    }

    case 'navigate': {
      if (!args.action && !isSafeNavigationUrl(args.url)) {
        return json({ ok: false, error: 'Provide a valid http:// or https:// URL, or action: back|forward|reload.' });
      }
      const tab = await toolTab(args, session);
      await watchNetwork(tab.id);
      if (args.action === 'back') await chrome.tabs.goBack(tab.id);
      else if (args.action === 'forward') await chrome.tabs.goForward(tab.id);
      else if (args.action === 'reload') await chrome.tabs.reload(tab.id);
      else await chrome.tabs.update(tab.id, { url: args.url });
      await sleep(100);
      await waitForTabComplete(tab.id);
      await waitForPageSettle(await chrome.tabs.get(tab.id));
      const refreshed = await chrome.tabs.get(tab.id);
      await markLive(refreshed, session);
      return json({ ok: true, tab_id: tab.id, url: refreshed.url, title: refreshed.title });
    }

    case 'resize_window': {
      const tab = await toolTab(args, session);
      const w = Math.max(320, Math.min(7680, Number(args.width) || 1280));
      const h = Math.max(240, Math.min(4320, Number(args.height) || 800));
      const win = await chrome.windows.update(tab.windowId, { state: 'normal', width: w, height: h });
      shotScale.delete(tab.id);
      return json({ ok: true, window_id: win.id, width: win.width, height: win.height });
    }

    case 'screenshot': {
      const tab = await toolTab(args, session);
      const shot = await takeScreenshot(tab, { keepFull: wantedFullFormat(args, session) });
      return screenshotResult(tab, shot);
    }

    case 'save_pdf': {
      const tab = await toolTab(args, session);
      return savePdf(tab, args, session);
    }

    case 'file_upload': {
      const tab = await toolTab(args, session);
      return uploadFiles(tab, args);
    }

    case 'read_page': {
      const tab = await toolTab(args, session);
      // Start console/network capture early so later reads have history.
      if (await trustedInputEnabled()) cdp.attach(tab.id).catch(() => {});
      return untrusted({ tab_id: tab.id, ...(await sendToContent(tab, 'READ_PAGE', args)) });
    }

    case 'find': {
      const tab = await toolTab(args, session);
      return untrusted({ tab_id: tab.id, ...(await sendToContent(tab, 'FIND', args)) });
    }

    case 'get_page_text': {
      const tab = await toolTab(args, session);
      await waitForPageSettle(tab, { quietMs: 400, maxMs: 4000 });
      return untrusted({ tab_id: tab.id, ...(await sendToContent(tab, 'GET_PAGE_TEXT', args)) });
    }

    case 'get_selection': {
      const tab = await toolTab(args, session);
      return untrusted(await sendToContent(tab, 'GET_SELECTION', args));
    }

    case 'click_element': {
      const tab = await toolTab(args, session);
      const res = await clickRef(tab, args);
      await sleep(120);
      return json(res);
    }

    case 'type_text': {
      const tab = await toolTab(args, session);
      return json(await typeIntoRef(tab, args));
    }

    case 'form_input': {
      const tab = await toolTab(args, session);
      return json(await sendToContent(tab, 'FORM_INPUT', args));
    }

    case 'select_option': {
      const tab = await toolTab(args, session);
      return json(await sendToContent(tab, 'SELECT_OPTION', args));
    }

    case 'scroll_page': {
      const tab = await toolTab(args, session);
      return json(await sendToContent(tab, 'SCROLL_PAGE', args));
    }

    case 'computer': {
      const tab = await toolTab(args, session);
      if (isRestrictedUrl(tab.url) && args.action !== 'wait') {
        throw new Error(`Cannot automate ${tab.url || 'a blank tab'}. Navigate to an http/https page first.`);
      }
      return runComputer(tab, args, session);
    }

    case 'javascript_exec': {
      const tab = await toolTab(args, session);
      if (isRestrictedUrl(tab.url)) throw new Error('Cannot run JavaScript on browser-internal pages.');
      const code = String(args.code || '');
      if (!code.trim()) return json({ ok: false, error: 'code is required.' });
      let value;
      if (await trustedInputEnabled()) {
        const result = await cdp.evaluate(tab.id, code);
        value = result.value !== undefined ? result.value : result.description ?? result.type;
      } else {
        const [res] = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          world: 'MAIN',
          // eslint-disable-next-line no-eval
          func: (src) => Promise.resolve((0, eval)(src)).then((v) => {
            try {
              return JSON.parse(JSON.stringify(v ?? null));
            } catch {
              return String(v);
            }
          }),
          args: [code],
        });
        value = res?.result;
      }
      let size = 0;
      try {
        size = JSON.stringify(value ?? null).length;
      } catch {
        value = String(value);
      }
      if (size > 50000) {
        value = `${JSON.stringify(value).slice(0, 50000)}...[truncated]`;
      }
      return untrusted({ ok: true, tab_id: tab.id, result: value === undefined ? null : value });
    }

    case 'read_console': {
      const tab = await toolTab(args, session);
      if (!(await trustedInputEnabled())) {
        return json({ ok: false, error: 'Console capture needs trusted input (chrome.debugger) to be enabled.' });
      }
      await cdp.attach(tab.id);
      return untrusted({ ok: true, tab_id: tab.id, ...cdp.readConsole(tab.id, args) });
    }

    case 'read_network': {
      const tab = await toolTab(args, session);
      if (!(await trustedInputEnabled())) {
        return json({ ok: false, error: 'Network capture needs trusted input (chrome.debugger) to be enabled.' });
      }
      await cdp.attach(tab.id);
      return untrusted({ ok: true, tab_id: tab.id, ...cdp.readNetwork(tab.id, args) });
    }

    default:
      return json({ ok: false, error: `Unknown tool: ${name}` });
  }
}

// ------------------------------------------------------------------ side panel behaviour

chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {});
});
chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {});

chrome.tabGroups?.onRemoved?.addListener(async (group) => {
  const sessions = await loadSessions();
  for (const s of Object.values(sessions)) {
    if (s.groupId === group.id) {
      s.groupId = null;
      s.tabId = null;
    }
  }
  await saveSessions();
});

// ------------------------------------------------------------------ external CLI / MCP tunnel client

let tunnelActive = false;
let tunnelConnected = false;
let tunnelAbort = null;

async function postResult(baseUrl, token, payload) {
  try {
    await fetch(`${baseUrl}/result`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-TabSocket-Token': token },
      body: JSON.stringify(payload),
    });
  } catch {
    // bridge went away; the CLI side will time out
  }
}

async function handleTunnelCommand(baseUrl, token, command) {
  const { id, name, args, session } = command;
  let payload;
  try {
    const sessionInfo = session || { id: 'mcp-default', label: 'Agent' };
    const result =
      name === '__session_end'
        ? { content: JSON.stringify(await endSession(sessionInfo).finally(() => endLive())) }
        : await executeTool(name, args || {}, sessionInfo);
    payload = { id, ok: true, result };
  } catch (err) {
    payload = { id, ok: false, error: err?.message || String(err) };
  }
  await postResult(baseUrl, token, payload);
}

async function startTunnelLoop() {
  if (tunnelActive) return;
  tunnelActive = true;

  while (tunnelActive) {
    const tunnelCfg = (await getSettings()).tunnel;

    if (!tunnelCfg?.enabled || !tunnelCfg?.url || !tunnelCfg?.token) {
      tunnelConnected = false;
      tunnelActive = false;
      return;
    }

    const baseUrl = tunnelCfg.url.replace(/\/+$/, '');
    tunnelAbort = new AbortController();

    try {
      const res = await fetch(`${baseUrl}/poll`, {
        method: 'GET',
        headers: { 'X-TabSocket-Token': tunnelCfg.token },
        signal: tunnelAbort.signal,
      });

      if (!res.ok) {
        tunnelConnected = false;
        await sleep(3000);
        continue;
      }

      tunnelConnected = true;
      const data = await res.json();
      if (data?.command) {
        // Run concurrently so a slow tool (wait, page load) does not block other agents.
        handleTunnelCommand(baseUrl, tunnelCfg.token, data.command);
      }
    } catch (err) {
      tunnelConnected = false;
      if (err?.name === 'AbortError') return;
      await sleep(3000);
    }
  }
}

function restartTunnelFromStorage() {
  if (tunnelAbort) {
    tunnelAbort.abort();
    tunnelAbort = null;
  }
  tunnelActive = false;
  tunnelConnected = false;
  startTunnelLoop().catch(() => {});
}

chrome.storage?.onChanged?.addListener((changes, area) => {
  if (area === 'local' && changes[STORAGE_KEY]) {
    const before = changes[STORAGE_KEY].oldValue?.tunnel;
    const after = changes[STORAGE_KEY].newValue?.tunnel;
    if (JSON.stringify(before) !== JSON.stringify(after)) restartTunnelFromStorage();
  }
});

// Keep the tunnel alive across service-worker suspensions.
chrome.alarms?.create('tabsocket-tunnel-keepalive', { periodInMinutes: 0.5 });
const STALE_SESSION_MS = 3 * 60 * 60 * 1000;
chrome.alarms?.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== 'tabsocket-tunnel-keepalive') return;
  startTunnelLoop().catch(() => {});
  // Sessions whose CLI died without saying goodbye: clean their tab groups after 3 idle hours.
  const sessions = await loadSessions();
  for (const sess of Object.values(sessions)) {
    if (Date.now() - (sess.lastUsed || 0) > STALE_SESSION_MS) await endSession(sess).catch(() => {});
  }
});

startTunnelLoop().catch(() => {});
restoreActionIcon().catch(() => {});

// ------------------------------------------------------------------ side panel messages

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.target !== 'TABSOCKET_BG') return false;

  (async () => {
    try {
      switch (message.type) {
        case 'SET_COLOR_SCHEME': {
          const mode = message.scheme === 'light' ? 'light' : 'dark';
          await chrome.storage.local.set({ [COLOR_SCHEME_KEY]: mode }).catch(() => {});
          await applyActionIcon(mode);
          sendResponse({ ok: true, scheme: mode });
          break;
        }

        case 'GET_TUNNEL_STATUS': {
          sendResponse({ ok: true, active: tunnelActive, connected: tunnelConnected });
          break;
        }

        case 'GET_ACTIVE_TAB': {
          const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
          sendResponse({
            ok: true,
            tab: tab
              ? {
                  id: tab.id,
                  title: tab.title || 'Untitled',
                  url: tab.url || '',
                  favIconUrl: tab.favIconUrl || '',
                  restricted: isRestrictedUrl(tab.url),
                }
              : null,
          });
          break;
        }

        case 'CAPTURE_SCREENSHOT': {
          const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
          if (!tab || isRestrictedUrl(tab.url)) {
            sendResponse({ ok: false, error: 'Switch to a standard webpage to capture a screenshot.' });
            break;
          }
          const shot = await takeScreenshot(tab);
          sendResponse({ ok: true, image: shot.image, tabTitle: tab.title, tabUrl: tab.url });
          break;
        }

        case 'GET_APPROVAL': {
          const p = pendingApprovals.get(message.id);
          sendResponse(p ? { ok: true, info: p.info } : { ok: false, error: 'This request has expired.' });
          break;
        }

        case 'APPROVAL_DECISION': {
          // Only the approve page itself may answer, never a content script on the page.
          if (!String(_sender?.url || '').startsWith(chrome.runtime.getURL('sidepanel/approve.html'))) {
            sendResponse({ ok: false, error: 'Not allowed.' });
            break;
          }
          finishApproval(message.id, message.decision);
          sendResponse({ ok: true });
          break;
        }

        case 'AGENT_STOP': {
          // The user pressed Stop on the page overlay.
          const tabId = _sender?.tab?.id;
          if (typeof tabId === 'number') {
            stoppedTabs.set(tabId, Date.now());
            await endLive([tabId]);
          }
          chrome.runtime.sendMessage({ target: 'TABSOCKET_PANEL', type: 'AGENT_STOPPED', tabId }).catch(() => {});
          sendResponse({ ok: true });
          break;
        }

        case 'AGENT_RUN_START': {
          // A new side-panel run means the user is in charge again.
          stoppedTabs.clear();
          sendResponse({ ok: true });
          break;
        }

        case 'AGENT_RUN_END': {
          await endLive();
          sendResponse({ ok: true });
          break;
        }

        case 'EXECUTE_TOOL': {
          // Side panel works on the user's active tab (no session / tab group).
          const result = await executeTool(message.name, message.args, null);
          sendResponse({ ok: true, result });
          break;
        }

        default:
          sendResponse({ ok: false, error: `Unknown background message: ${message.type}` });
      }
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || String(err) });
    }
  })();

  return true;
});
