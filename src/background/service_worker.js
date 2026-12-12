/**
 * Manifest V3 Background Service Worker
 * - Opens the Side Panel on action icon click
 * - Executes browser tools for the Side Panel agent loop and for external agents (MCP tunnel)
 * - Gives every external (MCP) session its own Chrome tab group so it never hijacks the user's tab
 * - Uses the Chrome DevTools Protocol for trusted input, screenshots, JS and console/network capture,
 *   falling back to content-script synthetic events when the debugger is unavailable
 */

import { wrapUntrustedPageData } from '../utils/untrusted.js';
import * as cdp from './cdp.js';
import {
  SITE_RULES_KEY,
  SITE_MODES,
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
      chromeApproved: false,
      approvedHosts: [],
      lastUsed: Date.now(),
    };
  }
  const session = sessions[sessionInfo.id];
  session.lastUsed = Date.now();
  session.chromeApproved = Boolean(session.chromeApproved);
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

async function ensureTabInSessionGroup(session, tab) {
  if (!session || !tab?.id || isRestrictedUrl(tab.url)) return;
  // Never steal a tab from a user's own tab group; only group ungrouped tabs into TabSocket's group.
  if (tab.groupId != null && tab.groupId !== -1) return;
  await addTabToSessionGroup(session, tab);
  await saveSessions();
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
    session.tabSetAt = Date.now();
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
 *   explicit tab_id > newly attached active tab (where user opened Side Panel) >
 *   session working tab > any tab in the session group > new session tab;
 *   for the side panel (no session): the active tab of the focused window.
 */
async function resolveTab(args, session, { create = true } = {}) {
  if (typeof args?.tab_id === 'number') {
    const t = await tabExists(args.tab_id);
    if (!t) throw new Error(`Tab ${args.tab_id} no longer exists. Call list_tabs.`);
    return t;
  }
  if (session) {
    await attachedReady;
    if (attachedTab && attachedTab.attachedAt > (session.tabSetAt || 0)) {
      const attached = await tabExists(attachedTab.tabId);
      if (attached && !isRestrictedUrl(attached.url)) {
        return attached;
      }
    }
    const current = await tabExists(session.tabId);
    if (current) return current;
    const inGroup = await sessionTabs(session);
    if (inGroup.length) {
      session.tabId = inGroup[0].id;
      await saveSessions();
      return inGroup[0];
    }
    if (attachedTab) {
      const attached = await tabExists(attachedTab.tabId);
      if (attached && !isRestrictedUrl(attached.url)) return attached;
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
    ...(attachedTab?.tabId === t.id ? { attached_tab: true } : {}),
    ...(session ? { working_tab: t.id === session.tabId || (!session.tabId && attachedTab?.tabId === t.id) } : {}),
  };
}

// ------------------------------------------------------------------ content script bridge

const injectedTabs = new Set();

async function ensureContentScript(tab) {
  if (isRestrictedUrl(tab.url)) {
    throw new Error(
      `Cannot inspect or automate this page (${tab.url || 'blank tab'}). Navigate to a normal http/https page first.`
    );
  }
  // Inject only the top frame here; cross-origin subframes are injected lazily on demand by toSubframe().
  // Avoids stalling on 10+ hidden third-party ad/analytics iframes on heavy SPAs like LinkedIn.
  await withTimeout(
    chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['src/content/content.js'] }),
    12000,
    'Injecting page script timed out (the tab may be loading or frozen).'
  );
  injectedTabs.add(tab.id);
}

// ------------------------------------------------------------------ frames
// Each frame runs its own content script with its own ref tag, so a ref says which frame
// owns it. Messages go to one frame, never to "whoever answers first".

const frameByTag = new Map(); // `${tabId}:${docTag}` -> frameId

function refTag(ref) {
  return String(ref ?? '').match(/^ref_([a-z]{3})_\d+$/)?.[1] || null;
}

function toFrame(tabId, frameId, type, payload = {}) {
  return chrome.tabs.sendMessage(tabId, { target: 'TABSOCKET_CONTENT', type, payload }, { frameId });
}

async function toSubframe(tabId, frameId, type, payload = {}) {
  const first = await toFrame(tabId, frameId, type, payload).catch(() => undefined);
  if (first !== undefined) return first;
  try {
    await chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, files: ['src/content/content.js'] });
  } catch {
    return null;
  }
  return toFrame(tabId, frameId, type, payload).catch(() => null);
}

/** Frames of other origins the user's rules let the agent read (the top frame is not listed). */
async function subFrames(tab) {
  if (!chrome.webNavigation?.getAllFrames) return [];
  const all = (await chrome.webNavigation.getAllFrames({ tabId: tab.id }).catch(() => [])) || [];
  const policy = await getSitePolicy();
  return all
    .filter((f) => f.frameId !== 0 && !f.errorOccurred && hostOf(f.url))
    .filter((f) => effectiveMode(policy, hostOf(f.url), { forPanel: true }).mode !== 'block')
    .slice(0, 16);
}

async function frameIdForRef(tab, ref) {
  const tag = refTag(ref);
  if (!tag) return 0;
  const key = `${tab.id}:${tag}`;
  if (frameByTag.has(key)) return frameByTag.get(key);
  const top = await toFrame(tab.id, 0, 'WHOAMI').catch(() => null);
  if (top?.doc_tag) frameByTag.set(`${tab.id}:${top.doc_tag}`, 0);
  if (top?.doc_tag === tag) return 0;
  for (const f of await subFrames(tab)) {
    const who = await toSubframe(tab.id, f.frameId, 'WHOAMI');
    if (who?.doc_tag) frameByTag.set(`${tab.id}:${who.doc_tag}`, f.frameId);
  }
  return frameByTag.get(key) ?? 0; // unknown tag: the top frame answers "stale ref"
}

/** Where a child frame sits in its parent: the parent's <iframe> ref and its content origin. */
async function locateInParent(tab, frame) {
  const token = crypto.randomUUID();
  const sent = await quick(toSubframe(tab.id, frame.frameId, 'FRAME_ANNOUNCE', { token }), 250);
  if (!sent?.ok) return null;
  for (let i = 0; i < 3; i += 1) {
    const at = await quick(toSubframe(tab.id, frame.parentFrameId, 'FRAME_LOCATE', { token }), 200);
    if (at?.ok) return at;
    await sleep(20);
  }
  return null;
}

/** Top-viewport position of a frame's own (0, 0), summed through its ancestors. */
async function frameOrigin(tab, frameId) {
  if (!frameId) return { x: 0, y: 0 };
  const frames = (await chrome.webNavigation.getAllFrames({ tabId: tab.id }).catch(() => [])) || [];
  let x = 0;
  let y = 0;
  let current = frames.find((f) => f.frameId === frameId);
  for (let depth = 0; current && current.frameId !== 0 && depth < 8; depth += 1) {
    const at = await locateInParent(tab, current);
    if (!at) throw new Error('Could not work out where that frame sits on the page. Call read_page again.');
    x += at.x;
    y += at.y;
    current = frames.find((f) => f.frameId === current.parentFrameId);
  }
  return { x, y };
}

/** Cross-origin frames that are on screen, each with the parent's <iframe> ref. */
async function visibleForeignFrames(tab) {
  const frames = await subFrames(tab);
  if (!frames.length) return [];
  const located = await Promise.all(
    frames.map(async (frame) => {
      const at = await quick(locateInParent(tab, frame), 450);
      return at && !at.reachable && at.visible ? { frame, at } : null;
    })
  );
  return located.filter(Boolean);
}

async function readPageWithFrames(tab, args) {
  const targetFrame = args.ref_id ? await frameIdForRef(tab, args.ref_id) : 0;
  const main = await sendToContent(tab, 'READ_PAGE', args, { frameId: targetFrame });
  if (!main?.ok || args.ref_id || main.truncated) return main;
  if (main.doc_tag) frameByTag.set(`${tab.id}:${main.doc_tag}`, 0);
  const budget = Math.max(2000, Math.min(60000, Number(args.max_chars) || 20000));
  let used = main.tree.length;
  const parts = [main.tree];
  let frameCount = 0;
  let truncated = false;
  for (const { frame, at } of await visibleForeignFrames(tab)) {
    const room = budget - used;
    if (room < 400) {
      truncated = true;
      break;
    }
    const child = await toSubframe(tab.id, frame.frameId, 'READ_PAGE', { ...args, max_chars: Math.max(2000, room) });
    if (!child?.ok || !child.tree) continue;
    if (child.doc_tag) frameByTag.set(`${tab.id}:${child.doc_tag}`, frame.frameId);
    const tree = child.tree.length > room ? child.tree.slice(0, child.tree.lastIndexOf('\n', room)) : child.tree;
    if (tree.length < child.tree.length || child.truncated) truncated = true;
    parts.push(`- frame content of iframe [${at.ref}] from ${hostOf(frame.url)}:\n${tree.replace(/^/gm, '  ')}`);
    used += tree.length + 80;
    frameCount += 1;
  }
  return {
    ...main,
    ...(frameCount ? { frames_included: frameCount } : {}),
    truncated,
    ...(truncated ? { hint: 'Output truncated. Use filter="interactive", ref_id=<a region ref>, or a larger max_chars.' } : {}),
    tree: parts.join('\n'),
  };
}

async function findWithFrames(tab, args) {
  const main = await sendToContent(tab, 'FIND', args);
  if (!main?.ok) return main;
  if (main.doc_tag) frameByTag.set(`${tab.id}:${main.doc_tag}`, 0);
  let matches = main.matches || [];
  for (const { frame, at } of await visibleForeignFrames(tab)) {
    const child = await toSubframe(tab.id, frame.frameId, 'FIND', args);
    if (!child?.ok || !child.matches?.length) continue;
    if (child.doc_tag) frameByTag.set(`${tab.id}:${child.doc_tag}`, frame.frameId);
    matches = matches.concat(child.matches.map((m) => ({ ...m, in_iframe: at.ref, rect: undefined })));
  }
  matches.sort((a, b) => (b.score || 0) - (a.score || 0));
  matches = matches.slice(0, 10);
  return {
    ...main,
    matches,
    ...(matches.length ? { hint: undefined } : { hint: 'No match. Try different words, read_page, or a screenshot.' }),
  };
}

const INPUT_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton']);

async function resolveQueryTarget(tab, args, { preferInputs = false } = {}) {
  if (args.ref || args.element_id !== undefined) return { ok: true, args };
  const query = String(args.query || '').trim();
  if (!query) {
    return {
      ok: false,
      result: { ok: false, error: 'Provide either ref (from read_page/find) or query (plain-language label).' },
    };
  }
  const found = await findWithFrames(tab, { query });
  let matches = Array.isArray(found?.matches) ? found.matches : [];
  if (preferInputs) {
    const inputs = matches.filter((m) => INPUT_ROLES.has(m.role));
    if (inputs.length) matches = inputs;
  }
  if (!matches.length) {
    return {
      ok: false,
      result: {
        ok: false,
        error: `No element matched "${query}". Call read_page or screenshot to inspect the page.`,
      },
    };
  }
  if (matches.length > 1 && matches[0].score === matches[1].score && matches[0].name !== matches[1].name) {
    return {
      ok: false,
      result: {
        ok: false,
        ambiguous: true,
        error: `Multiple controls tied for "${query}". Pick the exact ref and retry.`,
        candidates: matches.slice(0, 5),
      },
    };
  }
  return { ok: true, args: { ...args, ref: matches[0].ref } };
}

function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function sendToContent(tab, type, payload = {}, { frameId, timeoutMs } = {}) {
  if (isRestrictedUrl(tab.url)) {
    throw new Error(
      `Cannot inspect or automate this page (${tab.url || 'blank tab'}). Navigate to a normal http/https page first.`
    );
  }
  const limit = timeoutMs || (type === 'WAIT_FOR_SETTLE' ? Math.max(8000, (Number(payload?.maxMs) || 4500) + 4000) : 12000);
  // Fast path: when content.js is already injected on this tab, route straight to the target frame
  // (using the cached ref doc_tag -> frameId map when present) instead of re-injecting on every call.
  if (injectedTabs.has(tab.id)) {
    const tag = payload?.ref ? refTag(payload.ref) : null;
    const cachedFrame = tag ? frameByTag.get(`${tab.id}:${tag}`) : undefined;
    const fastTarget = frameId ?? cachedFrame ?? 0;
    const fast = await withTimeout(toFrame(tab.id, fastTarget, type, payload), limit, `Page action "${type}" timed out.`).catch(() => undefined);
    if (fast !== undefined) {
      // If a ref's tag was not cached yet and the top frame reported stale_ref, check subframes once.
      if (!fast?.stale_ref || frameId !== undefined || !tag || cachedFrame !== undefined) {
        return fast;
      }
      const realFrame = await frameIdForRef(tab, payload.ref);
      if (realFrame !== fastTarget) {
        const sub = await withTimeout(toFrame(tab.id, realFrame, type, payload), limit, `Page action "${type}" timed out.`);
        if (sub !== undefined) return sub;
      }
      return fast;
    }
    injectedTabs.delete(tab.id);
  }
  await ensureContentScript(tab);
  // A ref names its frame; everything else is for the top document.
  const target = frameId ?? (payload?.ref ? await frameIdForRef(tab, payload.ref) : 0);
  const res = await withTimeout(
    toFrame(tab.id, target, type, payload),
    limit,
    `The page did not respond to "${type}" within ${Math.round(limit / 1000)}s (it may be frozen or navigating).`
  );
  if (res === undefined) throw new Error('The page did not respond (it may be navigating). Try again.');
  return res;
}

// ------------------------------------------------------------------ agent overlay (cursor + live glow)

/** How long the page glow stays on without another tool call. Side-panel runs end it explicitly. */
const LIVE_TTL_MCP_MS = 45000;
const LIVE_TTL_PANEL_MS = 120000;
/** How long a Stop pressed on the page blocks further MCP calls on that tab. */
const STOP_HOLD_MS = 60000;

/** tabId -> { label, sessionId, since, expiresAt, showCursor } */
const liveTabs = new Map();
let activeToolCount = 0;
let liveExpiryTimer = null;
/** Active tab the user opened the TabSocket Side Panel on (auto-attached for instant CLI use). */
const ATTACHED_KEY = 'tabsocket_attached_tab_v1';
let attachedTab = null; // { tabId, host, url, attachedAt }
const manuallyDetachedTabs = new Set();
const panelPorts = new Set();
const OPEN_PANELS_KEY = 'tabsocket_open_panels_v1';
const openPanelTabs = new Set();
const openPanelsReady = (async () => {
  const stored = (await chrome.storage?.session?.get(OPEN_PANELS_KEY).catch(() => ({})))?.[OPEN_PANELS_KEY];
  if (Array.isArray(stored)) {
    for (const id of stored) {
      if (typeof id === 'number') openPanelTabs.add(id);
    }
  }
})();
function saveOpenPanelTabs() {
  chrome.storage?.session?.set({ [OPEN_PANELS_KEY]: [...openPanelTabs] }).catch(() => {});
}
const attachedReady = (async () => {
  const stored = (await chrome.storage?.session?.get(ATTACHED_KEY).catch(() => ({})))?.[ATTACHED_KEY];
  if (stored && typeof stored.tabId === 'number' && !attachedTab) attachedTab = stored;
})();
function saveAttached() {
  chrome.storage?.session?.set({ [ATTACHED_KEY]: attachedTab }).catch(() => {});
}

chrome.runtime?.onConnect?.addListener((port) => {
  if (port.name !== 'tabsocket-panel') return;
  panelPorts.add(port);
  let boundTabId = null;
  let boundWindowId = null;
  port.onMessage?.addListener((msg) => {
    if (msg?.type === 'PANEL_BIND' && typeof msg.tabId === 'number') {
      boundTabId = msg.tabId;
      boundWindowId = typeof msg.windowId === 'number' ? msg.windowId : null;
      openPanelTabs.add(boundTabId);
      saveOpenPanelTabs();
    }
  });
  port.onDisconnect.addListener(async () => {
    panelPorts.delete(port);
    if (typeof boundTabId === 'number') {
      // Distinguish clicking Chrome's "X" close button (tab is still active) from switching
      // to another tab (Chrome hides per-tab side panels when another tab becomes active).
      const query = boundWindowId != null ? { active: true, windowId: boundWindowId } : { active: true, lastFocusedWindow: true };
      const [active] = await chrome.tabs.query(query).catch(() => []);
      if (active?.id === boundTabId) {
        openPanelTabs.delete(boundTabId);
        saveOpenPanelTabs();
        chrome.sidePanel?.setOptions?.({ tabId: boundTabId, enabled: false }).catch(() => {});
        if (attachedTab?.tabId === boundTabId) {
          detachActiveTab({ tabId: boundTabId, rememberManual: false }).catch(() => {});
        }
      }
      return;
    }
    if (panelPorts.size === 0 && attachedTab) {
      detachActiveTab({ rememberManual: false }).catch(() => {});
    }
  });
});

async function showReadyGlow(tab) {
  if (!tab?.id || isRestrictedUrl(tab.url) || liveTabs.has(tab.id)) return;
  const label = tunnelConnected ? 'TabSocket CLI ready' : 'TabSocket ready';
  await sendToContent(tab, 'AGENT_ACTIVE', {
    mode: 'ready',
    label,
    show_cursor: false,
    ttl_ms: 300000,
  }).catch(() => {});
}

async function attachActiveTab(tabId, { manual = false } = {}) {
  await attachedReady;
  const tab = typeof tabId === 'number'
    ? await tabExists(tabId)
    : (await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []))[0] || null;
  if (!tab || isRestrictedUrl(tab.url)) {
    if (attachedTab && !manual) await detachActiveTab({ rememberManual: false });
    return { ok: false, reason: 'restricted' };
  }
  const policy = await getSitePolicy().catch(() => DEFAULT_SITE_RULES);
  const host = hostOf(tab.url);
  const { mode } = effectiveMode(policy, host, { forPanel: false });
  if (mode === 'block' || mode === 'read_only') {
    if (attachedTab?.tabId === tab.id) await detachActiveTab({ rememberManual: false });
    return { ok: false, reason: mode };
  }
  if (manual) manuallyDetachedTabs.delete(tab.id);
  else if (manuallyDetachedTabs.has(tab.id)) return { ok: false, reason: 'detached' };

  const prevId = attachedTab?.tabId;
  if (prevId != null && prevId !== tab.id && !liveTabs.has(prevId)) {
    chrome.tabs.sendMessage(prevId, { target: 'TABSOCKET_CONTENT', type: 'AGENT_IDLE' }, { frameId: 0 }).catch(() => {});
  }
  attachedTab = { tabId: tab.id, host, url: tab.url, attachedAt: Date.now() };
  saveAttached();
  await showReadyGlow(tab);
  updateActionBadge();
  broadcastLiveStatus();
  return { ok: true, tabId: tab.id };
}

async function detachActiveTab({ tabId = null, rememberManual = true } = {}) {
  await attachedReady;
  const targetId = typeof tabId === 'number' ? tabId : attachedTab?.tabId;
  if (rememberManual && typeof targetId === 'number') manuallyDetachedTabs.add(targetId);
  if (attachedTab && (tabId == null || attachedTab.tabId === tabId)) {
    const prevId = attachedTab.tabId;
    attachedTab = null;
    saveAttached();
    if (!liveTabs.has(prevId)) {
      await chrome.tabs.sendMessage(prevId, { target: 'TABSOCKET_CONTENT', type: 'AGENT_IDLE' }, { frameId: 0 }).catch(() => {});
    }
  }
  updateActionBadge();
  broadcastLiveStatus();
  return { ok: true };
}
/** tabId -> time the user pressed Stop on the page */
const stoppedTabs = new Map();
// Kept in session storage so a Stop still holds if the service worker restarts within the minute.
const STOPPED_KEY = 'tabsocket_stopped_tabs_v1';
const stoppedReady = (async () => {
  const stored = (await chrome.storage?.session?.get(STOPPED_KEY).catch(() => ({})))?.[STOPPED_KEY] || {};
  for (const [id, at] of Object.entries(stored)) {
    if (!stoppedTabs.has(Number(id))) stoppedTabs.set(Number(id), Number(at));
  }
})();
function saveStopped() {
  chrome.storage?.session?.set({ [STOPPED_KEY]: Object.fromEntries(stoppedTabs) }).catch(() => {});
}

async function overlayEnabled() {
  const settings = await getSettings();
  return settings.showAgentCursor !== false;
}

function pruneExpiredLiveTabs() {
  const now = Date.now();
  let removed = false;
  for (const [id, entry] of liveTabs) {
    if (entry.expiresAt <= now) {
      liveTabs.delete(id);
      removed = true;
    }
  }
  return removed;
}

function scheduleLiveExpiry() {
  if (liveExpiryTimer) {
    clearTimeout(liveExpiryTimer);
    liveExpiryTimer = null;
  }
  let soonest = Infinity;
  for (const entry of liveTabs.values()) {
    if (entry.expiresAt < soonest) soonest = entry.expiresAt;
  }
  if (!Number.isFinite(soonest)) return;
  const delay = Math.max(100, soonest - Date.now() + 50);
  liveExpiryTimer = setTimeout(() => {
    liveExpiryTimer = null;
    if (pruneExpiredLiveTabs()) {
      updateActionBadge();
      broadcastLiveStatus();
    }
    scheduleLiveExpiry();
  }, delay);
  liveExpiryTimer.unref?.();
}

function updateActionBadge() {
  pruneExpiredLiveTabs();
  if (!chrome.action?.setBadgeText) return;
  if (liveTabs.size > 0 || activeToolCount > 0) {
    chrome.action.setBadgeText({ text: 'LIVE' }).catch?.(() => {});
    chrome.action.setBadgeBackgroundColor?.({ color: '#4f46e5' }).catch?.(() => {});
    chrome.action.setBadgeTextColor?.({ color: '#ffffff' }).catch?.(() => {});
    chrome.action.setTitle?.({ title: 'TabSocket — AI is actively using Chrome' }).catch?.(() => {});
  } else if (tunnelConnected) {
    chrome.action.setBadgeText({ text: 'CLI' }).catch?.(() => {});
    chrome.action.setBadgeBackgroundColor?.({ color: '#10b981' }).catch?.(() => {});
    chrome.action.setBadgeTextColor?.({ color: '#052e16' }).catch?.(() => {});
    chrome.action.setTitle?.({ title: 'TabSocket — External CLI connected' }).catch?.(() => {});
  } else {
    chrome.action.setBadgeText({ text: '' }).catch?.(() => {});
    chrome.action.setTitle?.({ title: 'Open TabSocket' }).catch?.(() => {});
  }
}

async function buildLiveStatus() {
  pruneExpiredLiveTabs();
  const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
  const policy = await getSitePolicy().catch(() => DEFAULT_SITE_RULES);
  const sessionsMap = await loadSessions().catch(() => ({}));
  const recentSessions = [];
  let activeTabSessionLabel = null;
  const now = Date.now();
  for (const s of Object.values(sessionsMap)) {
    const ownedTabs = await sessionTabs(s).catch(() => []);
    const activeRecently = now - (s.lastUsed || 0) < 15 * 60 * 1000;
    if (!ownedTabs.length && !activeRecently) continue;
    recentSessions.push({
      id: s.id,
      label: s.label || 'CLI Agent',
      tabId: s.tabId ?? null,
      tabCount: ownedTabs.length,
    });
    if (activeTab && (await tabBelongsToSession(activeTab.id, s).catch(() => false))) {
      activeTabSessionLabel = s.label || 'CLI Agent';
    }
  }
  const attachedInfo = attachedTab ? await tabExists(attachedTab.tabId).catch(() => null) : null;
  const activeLive = activeTab ? liveTabs.get(activeTab.id) || null : null;
  const host = activeTab ? hostOf(activeTab.url) : null;
  const { mode: siteMode } = effectiveMode(policy, host, { forPanel: false });
  return {
    tunnel: { active: tunnelActive, connected: tunnelConnected },
    activeToolCount,
    attachedTabId: attachedTab?.tabId ?? null,
    attachedTab: attachedInfo
      ? {
          id: attachedInfo.id,
          title: attachedInfo.title || attachedTab.host || 'Attached tab',
          host: attachedTab.host || hostOf(attachedInfo.url) || '',
        }
      : null,
    liveTabs: [...liveTabs.entries()].map(([tabId, entry]) => ({
      tabId,
      label: entry.label,
      sessionId: entry.sessionId,
    })),
    sessions: recentSessions,
    activeTab: activeTab
      ? {
          id: activeTab.id,
          title: activeTab.title || 'Untitled',
          url: activeTab.url || '',
          host,
          restricted: isRestrictedUrl(activeTab.url),
          siteMode,
          isLive: Boolean(activeLive),
          isAttached: Boolean(attachedTab && attachedTab.tabId === activeTab.id),
          isManuallyDetached: manuallyDetachedTabs.has(activeTab.id),
          inUseBy: activeLive?.label || null,
          ownedBySession: activeTabSessionLabel,
        }
      : null,
  };
}

function broadcastLiveStatus() {
  buildLiveStatus()
    .then((status) => {
      chrome.runtime.sendMessage({ target: 'TABSOCKET_PANEL', type: 'LIVE_STATUS_CHANGED', status }).catch?.(() => {});
    })
    .catch(() => {});
}

function toolActionLabel(name, args = {}) {
  switch (name) {
    case 'navigate': return args.action ? `${args.action[0].toUpperCase()}${args.action.slice(1)}…` : 'Navigating…';
    case 'read_page': return 'Reading page…';
    case 'get_page_text': return 'Reading text…';
    case 'find': return args.query ? `Finding "${String(args.query).slice(0, 28)}"…` : 'Finding element…';
    case 'click_element': return args.query ? `Clicking "${String(args.query).slice(0, 28)}"…` : 'Clicking…';
    case 'type_text': return 'Typing…';
    case 'form_input':
    case 'select_option': return 'Filling form…';
    case 'scroll_page': return 'Scrolling…';
    case 'screenshot': return 'Taking screenshot…';
    case 'computer': return args.action === 'wait' ? 'Waiting…' : `${String(args.action || 'acting').replace(/_/g, ' ')}…`;
    case 'switch_tab': return 'Connected';
    case 'tabs_create': return 'Opening tab…';
    default: return 'Working…';
  }
}

/** Turn on (or refresh) the privacy glow, named pill and optional cursor on the tab the agent is driving. */
async function markLive(tab, session, action = '') {
  if (!tab?.id || isRestrictedUrl(tab.url)) return;
  const ttl = session ? LIVE_TTL_MCP_MS : LIVE_TTL_PANEL_MS;
  const label = session?.label ? `AI active · ${session.label}` : 'TabSocket AI active';
  const showCursor = await overlayEnabled();
  const prev = liveTabs.get(tab.id);
  const now = Date.now();
  const unchanged =
    prev &&
    injectedTabs.has(tab.id) &&
    prev.label === label &&
    prev.action === action &&
    prev.showCursor === showCursor &&
    now - (prev.sentAt || 0) < 3000;
  liveTabs.set(tab.id, {
    label,
    action,
    sessionId: session?.id || null,
    since: prev?.since || now,
    sentAt: unchanged ? prev.sentAt : now,
    expiresAt: now + ttl,
    showCursor,
  });
  scheduleLiveExpiry();
  updateActionBadge();
  broadcastLiveStatus();
  if (unchanged) return;
  await sendToContent(tab, 'AGENT_ACTIVE', {
    label,
    action,
    ttl_ms: ttl,
    show_cursor: showCursor,
  }).catch(() => {});
}

async function endLive(tabIds = [...liveTabs.keys()], { keepReady = true } = {}) {
  for (const id of tabIds) {
    liveTabs.delete(id);
    if (keepReady && attachedTab?.tabId === id && !stoppedTabs.has(id)) {
      const tab = await tabExists(id);
      if (tab) {
        await showReadyGlow(tab);
        continue;
      }
    }
    await chrome.tabs.sendMessage(id, { target: 'TABSOCKET_CONTENT', type: 'AGENT_IDLE' }, { frameId: 0 }).catch(() => {});
  }
  scheduleLiveExpiry();
  updateActionBadge();
  broadcastLiveStatus();
}

/** Glide the visible cursor to (x, y) and wait until it arrives, so the click lands under it. */
async function cursorMove(tab, x, y) {
  if (!liveTabs.get(tab.id)?.showCursor) return;
  const res = await sendToContent(tab, 'CURSOR_MOVE', { x, y }).catch(() => null);
  if (res?.ms) await sleep(res.ms);
}

async function cursorClick(tab, x, y) {
  if (!liveTabs.get(tab.id)?.showCursor) return;
  await sendToContent(tab, 'CURSOR_CLICK', { x, y }).catch(() => {});
}

function dialogMessage(dialog) {
  return `A JavaScript ${dialog.type} dialog is open on this tab and the page is frozen until it is answered: ${JSON.stringify(dialog.message)}. Answer it with the computer tool: action "dialog", accept true or false${dialog.type === 'prompt' ? ', text for the answer' : ''}.`;
}

/** Resolve the tab a tool acts on, refuse it after the user pressed Stop, and show the live overlay. */
async function toolTab(args, session, action = '') {
  const tab = await resolveTab(args, session);
  const dialog = cdp.pendingDialog(tab.id);
  if (dialog) throw new Error(dialogMessage(dialog));
  await stoppedReady;
  const stoppedAt = stoppedTabs.get(tab.id);
  if (stoppedAt && Date.now() - stoppedAt > STOP_HOLD_MS) {
    stoppedTabs.delete(tab.id);
    saveStopped();
  }
  if (session && stoppedTabs.has(tab.id)) {
    throw new Error('The user pressed Stop on this tab. Ask them before continuing.');
  }
  if (session) await ensureTabInSessionGroup(session, tab);
  await markLive(tab, session, action);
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
async function waitForPageSettle(tab, { quietMs = 350, maxMs = 4500 } = {}) {
  if (!tab?.url || !/^https?:/i.test(tab.url)) return;
  const deadline = Date.now() + maxMs;
  const busy = () => (cdp.pendingDataRequests(tab.id) || 0) > 0;
  try {
    for (let round = 0; round < 10; round += 1) {
      while (busy() && Date.now() < deadline) await sleep(50);
      const left = deadline - Date.now();
      if (left <= 0) return;
      await Promise.race([
        sendToContent(tab, 'WAIT_FOR_SETTLE', { quietMs, maxMs: left }),
        sleep(left + 500),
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
  const hide = liveTabs.has(tab.id) || attachedTab?.tabId === tab.id;
  if (hide) await sendToContent(tab, 'OVERLAY_HIDE').catch(() => {});
  try {
    return await capture();
  } finally {
    if (hide) await sendToContent(tab, 'OVERLAY_SHOW').catch(() => {});
  }
}

async function takeScreenshot(tab, { keepFull = null, shrink = 1 } = {}) {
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
      // Last resort: show the tab for a moment, then give the user their own tab back.
      let previous = null;
      if (!tab.active) {
        [previous] = await chrome.tabs.query({ active: true, windowId: tab.windowId });
        await chrome.tabs.update(tab.id, { active: true });
        await sleep(250);
      }
      try {
        const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, format === 'png' ? { format: 'png' } : { format: 'jpeg', quality: 80 });
        data = dataUrl.replace(/^data:image\/\w+;base64,/, '');
      } finally {
        if (previous && previous.id !== tab.id) await chrome.tabs.update(previous.id, { active: true }).catch(() => {});
      }
    }
    return data;
  });

  const wanted = Math.max(0.25, Math.min(1, Number(shrink) || 1));
  const scale = screenshotScaleFor(vp.width, vp.height) * wanted;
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
    content: wrapUntrustedPageData({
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
  if (!args.ref) return json({ ok: false, error: 'ref is required.' });
  // The content script (isolated world) owns refs; it tags the element with a single-use
  // token that CDP can find, and the tag is removed as soon as we hold the object.
  const token = crypto.randomUUID();
  const marked = await sendToContent(tab, 'MARK_ELEMENT', { ref: args.ref, token });
  if (!marked?.ok) return json(marked || { ok: false, error: `Element ${args.ref} not found.` });
  const found = await cdp.send(tab.id, 'Runtime.evaluate', {
    expression: `(() => { const sel = '[data-tabsocket-pick="${token}"]'; const q = [document];
      while (q.length) { const r = q.shift(); const f = r.querySelector(sel);
        if (f) { f.removeAttribute('data-tabsocket-pick'); return f; }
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
  if (!pt?.ok) return pt;
  // The point is in the element's own frame; trusted input needs it in the top viewport.
  const frameId = await frameIdForRef(tab, args.ref);
  if (!frameId) return pt;
  const origin = await frameOrigin(tab, frameId);
  return { ...pt, x: pt.x + origin.x, y: pt.y + origin.y };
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
      const shot = await takeScreenshot(tab, { keepFull: wantedFullFormat(args, session), shrink: args.scale });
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
        return untrusted({ ok: true, action, x: Math.round(pt.x), y: Math.round(pt.y), input: 'trusted', ...(pt.target ? { target: pt.target } : {}), ...(pt.warning ? { warning: pt.warning } : {}) });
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
  if (name === 'switch_tab') {
    if (args.open_url) return hostOf(args.open_url);
    const target = await tabExists(args.tab_id);
    return target ? hostOf(target.url) : null;
  }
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
    case 'close_tab':
      return Array.isArray(args.tab_ids)
        ? `close ${args.tab_ids.length} tabs`
        : args.tab_id != null
          ? `close tab ${args.tab_id}`
          : 'close current tab';
    case 'click_element': return `click ${args.query ? JSON.stringify(String(args.query).slice(0, 60)) : args.ref || args.element_id}`;
    case 'type_text': return `type ${JSON.stringify(String(args.text ?? '').slice(0, 60))}${args.query ? ` into ${JSON.stringify(String(args.query).slice(0, 40))}` : ''}`;
    case 'form_input': return `set ${args.ref} to ${JSON.stringify(String(args.value ?? '').slice(0, 60))}`;
    case 'computer': return `${args.action}${args.text ? ` ${JSON.stringify(String(args.text).slice(0, 40))}` : ''}`;
    case 'javascript_exec': return `run JavaScript:\n${String(args.code || '').slice(0, 400)}`;
    case 'file_upload': return `upload ${(args.paths || []).map((p) => p.split(/[\\/]/).pop()).join(', ')}`;
    default: return name.replace(/_/g, ' ');
  }
}

function requestUserApproval({
  session,
  host,
  name,
  args,
  category,
  every,
  scope = 'site',
  key: customKey,
  summary,
  hideSiteRules = false,
}) {
  const key = every ? null : customKey || (scope === 'chrome' ? `${session.id}|chrome` : `${session.id}|${host}`);
  if (key && pendingByKey.has(key)) return pendingByKey.get(key);

  const id = `ap_${crypto.randomUUID()}`;
  const promise = new Promise((resolve) => {
    const info = {
      id,
      agent: session.label,
      host,
      tool: name,
      category,
      every,
      scope,
      hideSiteRules,
      summary: summary || describeCall(name, args),
    };
    const timer = setTimeout(() => finishApproval(id, 'timeout'), 120000);
    pendingApprovals.set(id, { info, resolve, timer, key });
    showApproval(id).catch(() => finishApproval(id, 'denied'));
  });
  promise.approvalId = id;
  promise.waiters = 0;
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
    chrome.tabs.sendMessage(p.tabId, { target: 'TABSOCKET_CONTENT', type: 'APPROVAL_HIDE', payload: { id } }, { frameId: 0 }).catch(() => {});
  }
  p.resolve(decision);
}

async function popoutApproval(id) {
  const p = pendingApprovals.get(id);
  if (!p) return { ok: false, error: 'This request has expired.' };
  if (p.windowId !== undefined) {
    chrome.windows.update(p.windowId, { focused: true }).catch(() => {});
    return { ok: true };
  }
  if (p.poppingOut) return { ok: true };
  p.poppingOut = true;
  const oldTabId = p.tabId;
  p.tabId = undefined;
  if (oldTabId !== undefined) {
    chrome.tabs.sendMessage(oldTabId, { target: 'TABSOCKET_CONTENT', type: 'APPROVAL_HIDE', payload: { id } }, { frameId: 0 }).catch(() => {});
  }
  const url = chrome.runtime.getURL(`sidepanel/approve.html?id=${encodeURIComponent(id)}`);
  try {
    const win = await chrome.windows.create({ url, type: 'popup', width: 440, height: 360, focused: true });
    if (pendingApprovals.get(id) === p) p.windowId = win.id;
    else chrome.windows.remove(win.id).catch(() => {});
    return { ok: true };
  } catch (err) {
    p.poppingOut = false;
    return { ok: false, error: err?.message || 'Could not open approval window.' };
  }
}

chrome.windows?.onRemoved?.addListener((windowId) => {
  for (const [id, p] of pendingApprovals) {
    if (p.windowId === windowId) finishApproval(id, 'denied');
  }
});

// The card dies with its page: closing or navigating that tab counts as "deny".
chrome.tabs?.onRemoved?.addListener((tabId) => {
  injectedTabs.delete(tabId);
  manuallyDetachedTabs.delete(tabId);
  if (openPanelTabs.delete(tabId)) saveOpenPanelTabs();
  for (const key of frameByTag.keys()) if (key.startsWith(`${tabId}:`)) frameByTag.delete(key);
  let changed = liveTabs.delete(tabId);
  if (attachedTab?.tabId === tabId) {
    attachedTab = null;
    saveAttached();
    changed = true;
  }
  if (changed) {
    scheduleLiveExpiry();
    updateActionBadge();
    broadcastLiveStatus();
  }
});
chrome.tabs?.onRemoved?.addListener((tabId) => {
  for (const [id, p] of pendingApprovals) {
    if (p.tabId === tabId) finishApproval(id, 'denied');
  }
});
chrome.tabs?.onUpdated?.addListener((tabId, change) => {
  // Only drop the content-script cache on real document loads, not SPA history.pushState URL changes.
  if (change.status === 'loading') {
    injectedTabs.delete(tabId);
  }
  if (change.status === 'complete') {
    const live = liveTabs.get(tabId);
    if (live && live.expiresAt > Date.now()) {
      tabExists(tabId).then((tab) => {
        if (!tab || isRestrictedUrl(tab.url)) return;
        const left = Math.max(1000, live.expiresAt - Date.now());
        sendToContent(tab, 'AGENT_ACTIVE', {
          label: live.label,
          action: live.action || '',
          ttl_ms: left,
          show_cursor: live.showCursor,
        }).catch(() => {});
      });
    } else if (attachedTab?.tabId === tabId) {
      attachActiveTab(tabId, { manual: false }).catch(() => {});
    }
  }
  if (change.status !== 'loading' || !change.url) return;
  for (const [id, p] of pendingApprovals) {
    if (p.tabId === tabId) finishApproval(id, 'denied');
  }
});

/** Returns a denial tool result, or null when the call may run. */
/**
 * Wait for the user's decision while telling the bridge the call is still alive. If the
 * caller has already given up, stop waiting (and take the prompt down when nobody else waits).
 */
async function awaitDecision(approval, ctx) {
  if (!ctx?.progress) return approval;
  approval.waiters += 1;
  let timer;
  const abandoned = new Promise((resolve) => {
    timer = setInterval(async () => {
      if (!(await ctx.progress())) resolve('abandoned');
    }, 20000);
  });
  try {
    const decision = await Promise.race([approval, abandoned]);
    if (decision === 'abandoned') {
      approval.waiters -= 1;
      if (approval.waiters <= 0) finishApproval(approval.approvalId, 'timeout');
    }
    return decision;
  } finally {
    clearInterval(timer);
  }
}

function parseCloseTabIds(args = {}) {
  const ids = [];
  if (args.tab_ids !== undefined) {
    if (!Array.isArray(args.tab_ids) || !args.tab_ids.length) {
      return { error: 'tab_ids must be a non-empty array of integer tab_ids.' };
    }
    for (const id of args.tab_ids) {
      if (!Number.isInteger(id)) {
        return { error: 'Every entry in tab_ids must be an integer tab_id.' };
      }
      if (!ids.includes(id)) ids.push(id);
    }
  }
  if (args.tab_id !== undefined) {
    if (!Number.isInteger(args.tab_id)) {
      return { error: 'tab_id must be an integer.' };
    }
    if (!ids.includes(args.tab_id)) ids.push(args.tab_id);
  }
  return { ids, explicit: args.tab_ids !== undefined || args.tab_id !== undefined };
}

async function resolveCloseTargets(args, session) {
  const parsed = parseCloseTabIds(args);
  if (parsed.error) return { error: parsed.error, tabs: [], missingIds: [] };
  if (parsed.explicit) {
    const tabs = [];
    const missingIds = [];
    for (const id of parsed.ids) {
      const t = await tabExists(id);
      if (t) tabs.push(t);
      else missingIds.push(id);
    }
    return { tabs, missingIds };
  }
  const tab = await resolveTab({}, session, { create: false }).catch(() => null);
  return { tabs: tab ? [tab] : [], missingIds: [] };
}

function describeCloseTabs(tabs) {
  const formatTab = (t) => {
    const host = hostOf(t.url);
    const loc = host || String(t.url || 'blank tab').slice(0, 80);
    const title = String(t.title || loc).slice(0, 70);
    return title === loc ? `"${title}"` : `"${title}" (${loc})`;
  };
  if (tabs.length === 1) return `close ${formatTab(tabs[0])}`;
  const shown = tabs.slice(0, 6).map((t) => `• ${formatTab(t)}`);
  if (tabs.length > 6) shown.push(`• (+${tabs.length - 6} more)`);
  return `close ${tabs.length} tabs:\n${shown.join('\n')}`;
}

async function enforceCloseTabPolicy(args, session, ctx) {
  const { error, tabs } = await resolveCloseTargets(args, session);
  if (error || !tabs.length) return null;

  const policy = await getSitePolicy();
  const entries = [];
  for (const tab of tabs) {
    const host = hostOf(tab.url);
    const { mode, source } = effectiveMode(policy, host, { forPanel: !session });
    if (mode === 'block') {
      return json({ ok: false, blocked_by_user_rule: 'block', site: host, error: denialMessage('block', host, source) });
    }
    if (mode === 'read_only') {
      return json({ ok: false, blocked_by_user_rule: 'read_only', site: host, error: denialMessage('read_only', host, source) });
    }
    entries.push({ tab, host, mode, source });
  }

  if (!session) return null;

  const defaultMode = SITE_MODES.includes(policy?.mcpDefault) ? policy.mcpDefault : 'ask';
  let needsPrompt = false;
  for (const entry of entries) {
    const owned = await tabBelongsToSession(entry.tab.id, session);
    const entryDefaultAsk = entry.host ? entry.mode === 'ask' && entry.source === 'default' : defaultMode === 'ask';
    if (!owned) {
      if (entry.host ? entry.mode === 'ask' : defaultMode !== 'allow') {
        if (!(entryDefaultAsk && session.chromeApproved)) {
          needsPrompt = true;
          break;
        }
      }
    } else if (entry.host) {
      const verdict = decide({
        mode: entry.mode,
        category: 'action',
        sessionApproved: Boolean((entryDefaultAsk && session.chromeApproved) || session.approvedHosts?.includes(entry.host)),
      });
      if (verdict.action === 'prompt') {
        needsPrompt = true;
        break;
      }
    }
  }
  if (!needsPrompt) return null;

  const hosts = [...new Set(entries.map((e) => e.host).filter(Boolean))];
  const label =
    tabs.length === 1
      ? hosts[0] || String(tabs[0].url || 'browser tab').slice(0, 60)
      : hosts.length === 1 && entries.every((e) => e.host === hosts[0])
        ? `${tabs.length} tabs on ${hosts[0]}`
        : `${tabs.length} tabs`;

  const decision = await awaitDecision(
    requestUserApproval({
      session,
      host: label,
      name: 'close_tab',
      args,
      category: 'action',
      every: true,
      hideSiteRules: true,
      summary: describeCloseTabs(tabs),
    }),
    ctx
  );
  const allowed =
    decision === 'allow_chrome' ||
    decision === 'allow_session_chrome' ||
    decision === 'allow_session' ||
    decision === 'allow_once' ||
    decision === 'always_allow';
  if (decision === 'abandoned' || (allowed && ctx?.progress && !(await ctx.progress()))) {
    return json({ ok: false, error: 'The agent stopped waiting for this approval, so no tabs were closed.' });
  }
  if (allowed) return null;
  const err =
    decision === 'timeout'
      ? 'The approval request to close tabs timed out without an answer. Ask the user before retrying.'
      : 'The user denied closing those tabs.';
  return json({ ok: false, denied_by_user: true, error: err });
}

async function enforceSitePolicy(name, args, session, ctx = null) {
  if (name === 'close_tab') return enforceCloseTabPolicy(args, session, ctx);
  const host = await targetHostFor(name, args, session);
  if (!host) return null;
  const policy = await getSitePolicy();
  const { mode, source } = effectiveMode(policy, host, { forPanel: !session });
  const isDefaultAsk = mode === 'ask' && source === 'default';
  const category = toolCallCategory(name, args);

  // A tab outside the session's own group is the user's tab. On an "ask" site even reading
  // it needs a yes first, unless the user already granted Chrome access; explicit per-site
  // "ask" rules still prompt per tab.
  if (
    session &&
    mode === 'ask' &&
    !(isDefaultAsk && session.chromeApproved) &&
    typeof args?.tab_id === 'number' &&
    !(await tabBelongsToSession(args.tab_id, session))
  ) {
    const foreign = await tabExists(args.tab_id);
    const decision = await awaitDecision(
      requestUserApproval({
        session,
        host,
        name,
        args,
        category,
        every: false,
        scope: isDefaultAsk ? 'chrome' : 'site',
        key: isDefaultAsk ? `${session.id}|chrome` : `${session.id}|tab:${args.tab_id}`,
        summary: `use your open tab "${String(foreign?.title || host).slice(0, 80)}" (${describeCall(name, args)})`,
      }),
      ctx
    );
    if (decision === 'always_read_only') {
      await chrome.storage.local.set({ [SITE_RULES_KEY]: upsertRule(await getSitePolicy(), host, 'read_only') });
    }
    const ok =
      decision === 'allow_chrome' ||
      decision === 'allow_session_chrome' ||
      decision === 'allow_session' ||
      decision === 'allow_once' ||
      decision === 'always_allow';
    if (!ok || (ctx?.progress && !(await ctx.progress()))) {
      const reason = decision === 'timeout' ? 'timeout' : 'denied';
      return json({ ok: false, denied_by_user: true, site: host, error: `${denialMessage(reason, host, source)} That tab is not one of this session's tabs.` });
    }
    session.adoptedTabs ||= [];
    if (!session.adoptedTabs.includes(args.tab_id)) session.adoptedTabs.push(args.tab_id);
    if (decision === 'allow_chrome') {
      session.chromeApproved = true;
      await chrome.storage.local.set({ [SITE_RULES_KEY]: { ...(await getSitePolicy()), mcpDefault: 'allow' } });
      await saveSessions();
      return null;
    }
    if (decision === 'allow_session_chrome') {
      session.chromeApproved = true;
      await saveSessions();
      return null;
    }
    if (decision === 'always_allow') {
      await chrome.storage.local.set({ [SITE_RULES_KEY]: upsertRule(await getSitePolicy(), host, 'allow') });
    } else if (!session.approvedHosts.includes(host)) {
      session.approvedHosts.push(host);
    }
    await saveSessions();
    // Falls through: the usual rules for this call still apply (high-risk tools ask every time).
  }

  await attachedReady;
  const targetTab = await resolveTab(args, session, { create: false }).catch(() => null);
  const attachedMatch = Boolean(session && attachedTab && targetTab && attachedTab.tabId === targetTab.id && attachedTab.host === host);

  const verdict = decide({
    mode,
    category,
    sessionApproved: Boolean((isDefaultAsk && session?.chromeApproved) || session?.approvedHosts?.includes(host) || attachedMatch),
  });

  if (verdict.action === 'run') return null;
  if (verdict.action === 'deny') {
    return json({ ok: false, blocked_by_user_rule: verdict.reason, site: host, error: denialMessage(verdict.reason, host, source) });
  }
  if (!session) return null; // side panel runs its own approval flow

  const decision = await awaitDecision(
    requestUserApproval({
      session,
      host,
      name,
      args,
      category,
      every: verdict.every,
      scope: isDefaultAsk && !verdict.every ? 'chrome' : 'site',
    }),
    ctx
  );
  const allowed =
    decision === 'allow_chrome' ||
    decision === 'allow_session_chrome' ||
    decision === 'allow_session' ||
    decision === 'allow_once' ||
    decision === 'always_allow';
  // The approval may have taken longer than the caller was willing to wait: never run an
  // action whose caller has already been told it failed.
  if (decision === 'abandoned' || (allowed && ctx?.progress && !(await ctx.progress()))) {
    return json({ ok: false, site: host, error: 'The agent stopped waiting for this approval, so the action was not run.' });
  }
  if (decision === 'allow_chrome') {
    session.chromeApproved = true;
    await chrome.storage.local.set({ [SITE_RULES_KEY]: { ...(await getSitePolicy()), mcpDefault: 'allow' } });
    await saveSessions();
    return null;
  }
  if (decision === 'allow_session_chrome') {
    session.chromeApproved = true;
    await saveSessions();
    return null;
  }
  if (decision === 'allow_session') {
    if (!session.approvedHosts.includes(host)) session.approvedHosts.push(host);
    await saveSessions();
    return null;
  }
  if (decision === 'allow_once') return null;
  if (decision === 'always_allow') {
    await chrome.storage.local.set({ [SITE_RULES_KEY]: upsertRule(await getSitePolicy(), host, 'allow') });
    return null;
  }
  if (decision === 'always_read_only') {
    await chrome.storage.local.set({ [SITE_RULES_KEY]: upsertRule(await getSitePolicy(), host, 'read_only') });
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
const BATCH_MAX_STEPS = 20;
const NOT_IN_BATCH = new Set(['batch', 'file_upload', 'save_pdf', 'record_start', 'record_stop', 'run_flow']);

function parseResultContent(content) {
  const text = String(content ?? '')
    .replace(/^<untrusted_webpage_content>\n/, '')
    .replace(/\n<\/untrusted_webpage_content>$/, '');
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** Several tool calls in one round trip: in order, each under the usual rules, stop at the first failure. */
async function runBatch(args, sessionInfo, ctx) {
  const actions = Array.isArray(args?.actions) ? args.actions : [];
  if (!actions.length) return json({ ok: false, error: 'actions must be a non-empty array of { name, input }.' });
  if (actions.length > BATCH_MAX_STEPS) return json({ ok: false, error: `A batch can hold at most ${BATCH_MAX_STEPS} steps.` });
  const steps = [];
  let image = null;
  let failure = null;
  for (let i = 0; i < actions.length; i += 1) {
    const stepName = String(actions[i]?.name || '').replace(/^browser_/, '');
    const input = actions[i]?.input && typeof actions[i].input === 'object' ? actions[i].input : {};
    let output;
    if (NOT_IN_BATCH.has(stepName) || input.save_to !== undefined) {
      output = { ok: false, error: `${stepName}${input.save_to !== undefined ? ' with save_to' : ''} cannot run inside a batch. Call it on its own.` };
    } else {
      try {
        const result = await executeTool(stepName, input, sessionInfo, ctx);
        output = parseResultContent(result?.content);
        if (result?.image) image = result.image;
      } catch (err) {
        output = { ok: false, error: err?.message || String(err) };
      }
    }
    const failed = Boolean(output && typeof output === 'object' && (output.ok === false || output.dialog_opened));
    steps.push({ step: i + 1, name: stepName, output });
    if (failed) {
      failure = output.dialog_opened
        ? `Step ${i + 1} (${stepName}) opened a JavaScript dialog; the remaining steps were not run.`
        : `Step ${i + 1} (${stepName}) failed; the remaining steps were not run.`;
      break;
    }
    // A long batch keeps its caller's timer alive; stop if the caller has gone.
    if (ctx?.progress && i < actions.length - 1 && !(await ctx.progress())) {
      failure = 'The agent stopped waiting, so the remaining steps were not run.';
      break;
    }
  }
  const failedStep = failure && steps.length ? steps[steps.length - 1] : null;
  const stepFailed = failedStep && typeof failedStep.output === 'object' && failedStep.output.ok === false;
  return {
    content: wrapUntrustedPageData({
      ok: !failure,
      completed: stepFailed ? steps.length - 1 : steps.length,
      total: actions.length,
      ...(failure ? { error: failure } : {}),
      steps,
    }),
    ...(image ? { image } : {}),
  };
}

// ------------------------------------------------------------------ WebMCP: tools the page offers
// Runs in the page's own world, where document.modelContext lives. Tool names, descriptions
// and results are written by the page, so they go to the model as untrusted content.

async function pageTools(tab, args) {
  const action = args.action === 'call' ? 'call' : 'list';
  if (action === 'call' && !args.name) return { ok: false, error: 'name is required for call.' };
  const [injected] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    world: 'MAIN',
    args: [action, String(args.name || ''), args.input && typeof args.input === 'object' ? args.input : {}],
    func: async (act, name, input) => {
      const mc = document.modelContext;
      if (!mc || typeof mc.getTools !== 'function') return { ok: true, supported: false, tools: [] };
      const within = (promise, ms) =>
        Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`timed out after ${ms / 1000} s`)), ms))]);
      try {
        const tools = Array.from(await within(mc.getTools(), 5000));
        if (act === 'list') {
          return {
            ok: true,
            supported: true,
            tools: tools.slice(0, 50).map((t) => ({
              name: String(t.name),
              description: String(t.description || '').slice(0, 1000),
              input_schema: typeof t.inputSchema === 'string' ? JSON.parse(t.inputSchema || '{}') : JSON.parse(JSON.stringify(t.inputSchema ?? {})),
              ...(t.annotations?.readOnlyHint ? { read_only: true } : {}),
            })),
          };
        }
        const tool = tools.find((t) => t.name === name);
        if (!tool) return { ok: false, error: `This page offers no tool named "${name}".`, available: tools.map((t) => String(t.name)) };
        let raw;
        try {
          raw = await within(mc.executeTool(tool, input), 30000);
        } catch (err) {
          // Chrome before 155 took the input as a JSON string.
          if (!String(err?.message || '').startsWith('Failed to parse input')) throw err;
          raw = await within(mc.executeTool(tool, JSON.stringify(input)), 30000);
        }
        let result = raw;
        if (typeof raw === 'string') {
          try {
            result = JSON.parse(raw);
          } catch {
            result = raw;
          }
        }
        const text = JSON.stringify(result ?? null);
        if (text.length > 60000) return { ok: true, tool: name, truncated: true, result: text.slice(0, 60000) };
        return { ok: true, tool: name, result: JSON.parse(text) };
      } catch (err) {
        return { ok: false, error: `Page tool ${act} failed: ${err?.message || err}` };
      }
    },
  });
  return injected?.result || { ok: false, error: 'The page did not answer.' };
}

// ------------------------------------------------------------------ record and replay
// Recording keeps the agent's own successful steps, with each ref turned into a locator
// (role, name, stable attributes). Replay finds the controls again and runs the steps with no
// model in the loop; at the first step that does not fit the page it stops and shows the page.

const FLOW_MAX_STEPS = 60;
const RECORDABLE = new Set(['navigate', 'tabs_create', 'click_element', 'type_text', 'form_input', 'select_option', 'scroll_page', 'computer']);
const COMPUTER_NOT_RECORDED = new Set(['screenshot', 'zoom', 'dialog']);

async function captureStep(name, args, session) {
  if (!session?.recording || session.replaying || !RECORDABLE.has(name)) return null;
  if (name === 'computer' && COMPUTER_NOT_RECORDED.has(args.action)) return null;
  const { tab_id: _tab, ref, element_id: _legacy, foreground: _fg, save_to: _save, ...rest } = args;
  const step = { name: name === 'tabs_create' ? 'navigate' : name, args: rest };
  if (name === 'tabs_create' && !args.url) return null;
  if (ref) {
    const tab = await resolveTab(args, session, { create: false }).catch(() => null);
    const described = tab ? await sendToContent(tab, 'DESCRIBE_REF', { ref }).catch(() => null) : null;
    if (!described?.ok) return null;
    step.locator = described.locator;
    const frameId = await frameIdForRef(tab, ref);
    if (frameId) {
      const frames = await subFrames(tab);
      step.locator.frame_host = hostOf(frames.find((f) => f.frameId === frameId)?.url) || undefined;
    }
    // Never write a typed password into a flow file.
    if (step.locator.type === 'password' && typeof step.args.text === 'string') {
      step.args.text = `{{password${session.recording.secrets ? `_${session.recording.secrets + 1}` : ''}}}`;
      session.recording.secrets = (session.recording.secrets || 0) + 1;
    }
  } else if (name === 'computer' && Array.isArray(args.coordinate)) {
    step.fragile = 'Uses screen coordinates; it only replays correctly at the same window size and layout.';
  }
  return step;
}

async function commitStep(step, result, session) {
  if (!step || !session?.recording) return;
  const out = parseResultContent(result?.content);
  if (out && typeof out === 'object' && (out.ok === false || out.dialog_opened)) return;
  if (session.recording.steps.length >= FLOW_MAX_STEPS) {
    session.recording.overflow = true;
    return;
  }
  session.recording.steps.push(step);
  await saveSessions();
}

async function recordStart(args, sessionInfo) {
  const session = await getSession(sessionInfo);
  if (!session) return json({ ok: false, error: 'Recording is for external agents (MCP).' });
  session.recording = { startedAt: Date.now(), steps: [] };
  await saveSessions();
  return json({ ok: true, recording: true, note: 'Every successful navigation and action from now on is recorded. Call record_stop with a name to save it.' });
}

async function recordStop(args, sessionInfo) {
  const session = await getSession(sessionInfo);
  const rec = session?.recording;
  if (!rec) return json({ ok: false, error: 'Nothing is being recorded. Call record_start first.' });
  session.recording = null;
  await saveSessions();
  if (!rec.steps.length) return json({ ok: false, error: 'No steps were recorded.' });
  // Values the caller names become {{variables}}, so the flow can be replayed with other data.
  const variables = args.variables && typeof args.variables === 'object' ? args.variables : {};
  const swap = (value) => {
    if (typeof value !== 'string') return value;
    let out = value;
    for (const [key, literal] of Object.entries(variables)) {
      if (typeof literal === 'string' && literal) out = out.split(literal).join(`{{${key}}}`);
    }
    return out;
  };
  const steps = rec.steps.map((step) => ({
    ...step,
    args: Object.fromEntries(Object.entries(step.args).map(([k, v]) => [k, swap(v)])),
  }));
  const needed = [...new Set(JSON.stringify(steps).match(/\{\{[\w-]+\}\}/g) || [])].map((v) => v.slice(2, -2));
  return untrusted({
    ok: true,
    flow: { format: 'tabsocket-flow/1', recorded: new Date().toISOString(), variables: needed, steps },
    ...(rec.overflow ? { warning: `Only the first ${FLOW_MAX_STEPS} steps were kept.` } : {}),
  });
}

function fillVars(value, vars, missing) {
  if (typeof value !== 'string') return value;
  return value.replace(/\{\{([\w-]+)\}\}/g, (whole, key) => {
    if (typeof vars[key] === 'string' || typeof vars[key] === 'number') return String(vars[key]);
    missing.add(key);
    return whole;
  });
}

async function locateForReplay(tab, locator, waitMs = 4000) {
  const started = Date.now();
  let last = null;
  do {
    const frames = locator.frame_host
      ? (await subFrames(tab)).filter((f) => hostOf(f.url) === locator.frame_host).map((f) => f.frameId)
      : [0];
    for (const frameId of frames) {
      const found = await sendToContent(tab, 'LOCATE', { locator }, { frameId }).catch((err) => ({ ok: false, error: err.message }));
      if (found?.ok) return found;
      last = found;
    }
    await sleep(250);
  } while (Date.now() - started < waitMs);
  return last || { ok: false, error: locator.frame_host ? `The ${locator.frame_host} frame is not on the page.` : 'Element not found.' };
}

async function runFlow(args, sessionInfo, ctx) {
  const session = await getSession(sessionInfo);
  if (!session) return json({ ok: false, error: 'Flows are for external agents (MCP).' });
  const flow = args.flow;
  const steps = Array.isArray(flow?.steps) ? flow.steps : null;
  if (!steps?.length || steps.length > FLOW_MAX_STEPS) return json({ ok: false, error: 'That flow file is empty or not a TabSocket flow.' });
  const vars = args.vars && typeof args.vars === 'object' ? args.vars : {};
  const missing = new Set();
  const prepared = steps.map((step) => ({
    ...step,
    name: String(step.name || ''),
    args: Object.fromEntries(Object.entries(step.args || {}).map(([k, v]) => [k, fillVars(v, vars, missing)])),
  }));
  if (missing.size) return json({ ok: false, error: `This flow needs vars: ${[...missing].join(', ')}.` });
  if (prepared.some((step) => !RECORDABLE.has(step.name))) return json({ ok: false, error: 'The flow contains a step that cannot be replayed.' });

  const first = Math.max(1, Math.min(prepared.length, Number(args.from_step) || 1));
  let done = first - 1;
  let failed = null;
  session.replaying = true;
  try {
    for (let i = first - 1; i < prepared.length; i += 1) {
      const step = prepared[i];
      let stepArgs = step.args;
      if (step.locator) {
        const tab = await resolveTab({}, session, { create: false }).catch(() => null);
        if (!tab) {
          failed = { step: i + 1, name: step.name, error: 'This session has no tab open.' };
          break;
        }
        const found = await locateForReplay(tab, step.locator);
        if (!found.ok) {
          failed = { step: i + 1, name: step.name, looking_for: step.locator, error: found.error };
          break;
        }
        stepArgs = { ...stepArgs, ref: found.ref };
      }
      let output;
      try {
        output = parseResultContent((await executeTool(step.name, stepArgs, sessionInfo, ctx))?.content);
      } catch (err) {
        output = { ok: false, error: err?.message || String(err) };
      }
      if (output && typeof output === 'object' && (output.ok === false || output.dialog_opened)) {
        failed = { step: i + 1, name: step.name, ...(step.locator ? { looking_for: step.locator } : {}), error: output.error || 'The page opened a dialog.', ...(output.dialog_opened ? { dialog_opened: output.dialog_opened } : {}) };
        break;
      }
      done = i + 1;
      if (ctx?.progress && i < prepared.length - 1 && !(await ctx.progress())) {
        failed = { step: i + 2, name: prepared[i + 1].name, error: 'The agent stopped waiting.' };
        break;
      }
    }
  } finally {
    session.replaying = false;
  }

  if (!failed) return untrusted({ ok: true, completed: done, total: prepared.length });
  let snapshot;
  const tab = await resolveTab({}, session, { create: false }).catch(() => null);
  if (tab && !failed.dialog_opened && !isRestrictedUrl(tab.url)) {
    const page = await readPageWithFrames(tab, { filter: 'interactive', max_chars: 6000 }).catch(() => null);
    if (page?.ok) snapshot = { url: page.url, title: page.title, tree: page.tree };
  }
  return untrusted({
    ok: false,
    completed: done,
    total: prepared.length,
    failed_step: failed,
    error: `Step ${failed.step} (${failed.name}) did not fit the page: ${failed.error}`,
    hint: `Do step ${failed.step} yourself with the normal tools, then call run_flow again with from_step: ${failed.step + 1}.`,
    ...(snapshot ? { page_now: snapshot } : {}),
  });
}

export async function executeTool(name, args = {}, sessionInfo = null, ctx = null) {
  if (name === 'batch') return runBatch(args, sessionInfo, ctx);
  if (name === 'record_start') return recordStart(args, sessionInfo);
  if (name === 'record_stop') return recordStop(args, sessionInfo);
  if (name === 'run_flow') return runFlow(args, sessionInfo, ctx);
  const session = await getSession(sessionInfo);
  const denied = await enforceSitePolicy(name, args, session, ctx);
  if (denied) return denied;
  const recorded = await captureStep(name, args, session).catch(() => null);
  const isDialogAnswer = name === 'computer' && args?.action === 'dialog';
  const isCloseTab = name === 'close_tab';
  const isAction = toolCallCategory(name, args) !== 'read';
  const lockTab = session
    ? typeof args?.tab_id === 'number'
      ? args.tab_id
      : isCloseTab && Array.isArray(args?.tab_ids)
        ? null
        : (await resolveTab(args, session, { create: false }).catch(() => null))?.id ?? session.tabId
    : null;
  const isWaitAction = name === 'computer' && args?.action === 'wait';
  const canTriggerSideEffects = isAction && !isCloseTab && !isWaitAction && name !== 'switch_tab' && name !== 'resize_window';
  if (session && canTriggerSideEffects) actionWindow = { sessionId: session.id, tabId: lockTab, start: Date.now(), end: Infinity };

  // For actions on a page: note the controls before, so the result can say what changed.
  const wantsChanges = Boolean(session) && lockTab != null && CHANGE_TOOLS.has(name) && toolCallCategory(name, args) !== 'read' && !isDialogAnswer && !isWaitAction;
  let mark = null;
  const run = () =>
    isCloseTab
      ? runTool(name, args, session)
      : raceDialog(lockTab, name, async () => {
          if (wantsChanges) mark = await pageMark(lockTab);
          return runTool(name, args, session);
        });
  let result;
  activeToolCount += 1;
  updateActionBadge();
  try {
    // One call at a time per tab, whoever sends it. Answering a dialog must not queue
    // behind the call that the dialog is blocking.
    result = await (lockTab != null && !isDialogAnswer ? withTabLock(lockTab, run) : run());
  } finally {
    activeToolCount = Math.max(0, activeToolCount - 1);
    updateActionBadge();
    if (session && isAction && actionWindow?.sessionId === session.id) actionWindow.end = Date.now();
  }
  if (!session) return result;
  await commitStep(recorded, result, session);

  // An action can carry the tab somewhere the rules forbid (a link, a redirect, back/forward).
  // The navigation watcher has already sent the tab back; tell the agent instead of "ok".
  if (canTriggerSideEffects) await sleep(20);
  const tabId = typeof args?.tab_id === 'number' ? args.tab_id : session.tabId;
  const note = policyNotes.get(tabId);
  if (note) {
    policyNotes.delete(tabId);
    return json({ ok: false, blocked_by_user_rule: 'block', site: note.host, error: note.message });
  }
  const extra = await sideEffects(session, lockTab);
  if (mark && !extra.dialog_open && !/"dialog_opened"/.test(result?.content || '')) {
    Object.assign(extra, await pageChanges(lockTab, mark));
  }
  return withExtra(result, extra);
}

const CHANGE_TOOLS = new Set(['click_element', 'type_text', 'form_input', 'select_option', 'computer', 'page_tools']);

const quick = (promise, ms) => Promise.race([promise, sleep(ms).then(() => null)]).catch(() => null);

async function pageMark(tabId) {
  const tab = await tabExists(tabId);
  if (!tab || isRestrictedUrl(tab.url) || cdp.pendingDialog(tabId)) return null;
  const res = await quick(sendToContent(tab, 'CHANGES_MARK'), 1500);
  return res?.ok ? res : null;
}

/** What the action did to the page, in a few lines. */
async function pageChanges(tabId, mark) {
  const tab = await tabExists(tabId);
  if (!tab || isRestrictedUrl(tab.url)) return {};
  const res = await quick(sendToContent(tab, 'CHANGES_DIFF'), 1500);
  if (!res?.ok) return {};
  if (res.fresh || res.doc_tag !== mark.doc_tag) {
    return { page_changed: { navigated: true, url: tab.url, title: tab.title, note: 'A new page loaded; earlier refs are gone. Call read_page or find.' } };
  }
  return { page_changed: res.changes };
}

// ------------------------------------------------------------------ per-tab lock, dialogs, side effects

const tabLocks = new Map(); // tabId -> tail of the queue
function withTabLock(tabId, fn) {
  const prev = tabLocks.get(tabId) || Promise.resolve();
  const next = prev.then(fn);
  // A call that never returns must not hold the tab for ever.
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(resolve, 90000);
  });
  const tail = Promise.race([next.catch(() => {}), timeout]).finally(() => clearTimeout(timer));
  tabLocks.set(tabId, tail);
  tail.then(() => {
    if (tabLocks.get(tabId) === tail) tabLocks.delete(tabId);
  });
  return next;
}

/** Run a tool, but return at once if the page opens a JavaScript dialog (which would freeze it). */
async function raceDialog(tabId, name, fn) {
  if (tabId == null || !cdp.isCdpAvailable()) return fn();
  let unsubscribe = () => {};
  const opened = new Promise((resolve) => {
    unsubscribe = cdp.onDialog(tabId, resolve);
  });
  const work = fn();
  work.catch(() => {});
  try {
    const winner = await Promise.race([work.then((result) => ({ result })), opened.then((dialog) => ({ dialog }))]);
    if (!winner.dialog) return winner.result;
    return untrusted({
      ok: true,
      dialog_opened: winner.dialog,
      note: `The page opened a JavaScript ${winner.dialog.type} dialog during "${name}" and is frozen until it is answered. Use the computer tool: action "dialog", accept true or false${winner.dialog.type === 'prompt' ? ', text for the answer' : ''}.`,
    });
  } finally {
    unsubscribe();
  }
}

/** Add fields to a tool result, keeping page-controlled text inside the untrusted wrapper. */
function withExtra(result, extra) {
  if (!result?.content || !extra || !Object.keys(extra).length) return result;
  const wrapped = result.content.match(/^<untrusted_webpage_content>\n([\s\S]*)\n<\/untrusted_webpage_content>$/);
  try {
    const data = JSON.parse(wrapped ? wrapped[1] : result.content);
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      return { ...result, content: wrapUntrustedPageData({ ...data, ...extra }) };
    }
  } catch {
    // not JSON: append instead
  }
  return { ...result, content: `${result.content}\n${wrapUntrustedPageData(extra)}` };
}

/** The session's most recent action: downloads that start during it (or just after) belong to it. */
let actionWindow = null;
const pendingDownloads = new Map(); // sessionId -> [{ id, file, url }]
const createdByOpener = new Map(); // opener tabId -> [tabId] not yet reported
const lastActiveTab = new Map(); // windowId -> tabId the user was looking at

chrome.downloads?.onCreated?.addListener((item) => {
  const w = actionWindow;
  if (!w || Date.now() < w.start || Date.now() > w.end + 2000) return;
  const list = pendingDownloads.get(w.sessionId) || [];
  list.push({ id: item.id, file: String(item.filename || '').split(/[\\/]/).pop(), url: item.finalUrl || item.url });
  pendingDownloads.set(w.sessionId, list.slice(-10));
});
chrome.downloads?.onChanged?.addListener((delta) => {
  if (!delta.filename?.current) return;
  for (const list of pendingDownloads.values()) {
    const entry = list.find((d) => d.id === delta.id);
    if (entry) entry.file = delta.filename.current.split(/[\\/]/).pop();
  }
});

chrome.tabs?.onActivated?.addListener(({ tabId, windowId }) => {
  // Runs after onCreated for a new foreground tab, so onCreated still sees the previous one.
  setTimeout(() => lastActiveTab.set(windowId, tabId), 0);
});

function isNewTabUrl(url = '') {
  const s = String(url || '').toLowerCase();
  return (
    s === '' ||
    s === 'about:blank' ||
    s === 'about:newtab' ||
    s.startsWith('chrome://newtab') ||
    s.startsWith('chrome://new-tab-page') ||
    s.startsWith('edge://newtab') ||
    s.startsWith('brave://newtab')
  );
}

// A click in an agent tab opened a new tab: ONLY adopt tabs opened during an active AI action.
// Never hijack user-opened tabs or browser New Tab pages; if Chrome natively placed a user's
// new tab into an agent's tab group (e.g., pressing Cmd+T inside the group), ungroup it cleanly.
async function adoptOpenedTab(tabId, openerTabId, { createdTab = null, fromNavTarget = false } = {}) {
  if (typeof tabId !== 'number') return;
  const tab = createdTab || (await tabExists(tabId));
  if (!tab) return;

  const w = actionWindow;
  const aiActionActive = Boolean(w && Date.now() >= w.start && Date.now() <= w.end + 1500);
  const url = tab.pendingUrl || tab.url || '';

  // User clicked '+' / pressed Cmd+T: never let it stay inside a TabSocket AI tab group.
  if (!fromNavTarget && isNewTabUrl(url) && !aiActionActive) {
    if (tab.groupId != null && tab.groupId !== -1 && chrome.tabs?.ungroup) {
      const sessions = Object.values(await loadSessions());
      if (sessions.some((s) => s.groupId != null && s.groupId === tab.groupId)) {
        chrome.tabs.ungroup(tab.id).catch(() => {});
      }
    }
    return;
  }

  // Only adopt tabs opened as a direct side effect of an active AI tool call.
  if (!aiActionActive || typeof openerTabId !== 'number') return;
  if (!fromNavTarget && isNewTabUrl(url)) return;

  const known = createdByOpener.get(openerTabId) || [];
  if (known.includes(tabId)) return;
  // Noted before any await, so the result of the click that caused it can already mention it.
  createdByOpener.set(openerTabId, [...known, tabId].slice(-10));
  const sessions = await loadSessions();
  const owner = sessions[w.sessionId];
  const openerMatches =
    owner &&
    (w.tabId === openerTabId || (await tabBelongsToSession(openerTabId, owner)));
  if (!owner || !openerMatches) {
    createdByOpener.set(openerTabId, (createdByOpener.get(openerTabId) || []).filter((id) => id !== tabId));
    return;
  }
  await addTabToSessionGroup(owner, tab);
  await saveSessions();
  const previous = lastActiveTab.get(tab.windowId);
  const settings = await getSettings();
  if (tab.active && tabPlacement(settings) === 'current' && previous !== undefined && previous !== openerTabId && previous !== tab.id) {
    chrome.tabs.update(previous, { active: true }).catch(() => {});
  }
}
chrome.tabs?.onCreated?.addListener((tab) => adoptOpenedTab(tab.id, tab.openerTabId, { createdTab: tab }));
// Links with rel=noopener (the default for target=_blank) carry no openerTabId; this event does.
chrome.webNavigation?.onCreatedNavigationTarget?.addListener((d) =>
  adoptOpenedTab(d.tabId, d.sourceTabId, { fromNavTarget: true })
);

async function sideEffects(session, tabId) {
  const extra = {};
  const opened = tabId != null ? createdByOpener.get(tabId) : null;
  if (opened?.length) {
    createdByOpener.delete(tabId);
    const tabs = (await Promise.all(opened.map((id) => tabExists(id)))).filter(Boolean);
    if (tabs.length) {
      extra.opened_tabs = tabs.map((t) => ({ tab_id: t.id, url: t.url || t.pendingUrl || '', title: t.title || '' }));
      extra.opened_tabs_hint = 'The action opened these tabs in this session\'s group. Pass tab_id (or switch_tab) to work in one.';
    }
  }
  const downloads = pendingDownloads.get(session.id);
  if (downloads?.length) {
    pendingDownloads.delete(session.id);
    extra.downloads = downloads.map((d) => ({ file: d.file || '(name not known yet)', url: String(d.url || '').slice(0, 300) }));
  }
  if (tabId != null) {
    const dialog = cdp.pendingDialog(tabId);
    if (dialog) extra.dialog_open = dialog;
  }
  return extra;
}

/** tabId -> { host, message } left by the navigation watcher for the next tool result. */
const policyNotes = new Map();

async function tabBelongsToSession(tabId, session) {
  await attachedReady;
  if (attachedTab?.tabId === tabId) return true;
  if (tabId === session.tabId || session.adoptedTabs?.includes(tabId)) return true;
  const tab = await tabExists(tabId);
  if (!tab) return true; // resolveTab reports the missing tab
  return session.groupId != null && tab.groupId === session.groupId && (await groupExists(session.groupId));
}

// Agent tabs never rest on a blocked site, however they got there.
chrome.tabs?.onUpdated?.addListener(async (tabId, change) => {
  const host = change.url ? hostOf(change.url) : null;
  if (!host) return;
  const sessions = Object.values(await loadSessions());
  if (!sessions.length) return;
  const tab = await tabExists(tabId);
  if (!tab) return;
  const owned = sessions.some(
    (s) => s.tabId === tabId || s.adoptedTabs?.includes(tabId) || (s.groupId != null && s.groupId !== -1 && tab.groupId === s.groupId)
  );
  if (!owned) return;
  const { mode, source } = effectiveMode(await getSitePolicy(), host);
  if (mode !== 'block') return;
  policyNotes.set(tabId, {
    host,
    message: `${denialMessage('block', host, source)} The last action led there, so the tab was sent back.`,
  });
  chrome.tabs.goBack(tabId).catch(() => chrome.tabs.update(tabId, { url: 'about:blank' }).catch(() => {}));
});

async function runTool(name, args, session) {

  switch (name) {
    case 'list_tabs': {
      if (args.all_windows || !session) {
        const all = await chrome.tabs.query(args.all_windows ? {} : { currentWindow: true });
        // Tabs on sites the user blocked are not the agent's business, not even their titles.
        const policy = await getSitePolicy();
        const tabs = all.filter((t) => effectiveMode(policy, hostOf(t.url), { forPanel: !session }).mode !== 'block');
        return untrusted({
          ok: true,
          tabs: tabs.map((t) => tabSummary(t, session)),
          ...(tabs.length < all.length ? { hidden_by_user_rules: all.length - tabs.length } : {}),
        });
      }
      await attachedReady;
      const tabs = await sessionTabs(session);
      if (attachedTab && !tabs.some((t) => t.id === attachedTab.tabId)) {
        const at = await tabExists(attachedTab.tabId);
        const policy = await getSitePolicy();
        if (at && effectiveMode(policy, hostOf(at.url), { forPanel: false }).mode !== 'block') {
          tabs.unshift(at);
        }
      }
      const effectiveWorkingId =
        attachedTab && attachedTab.attachedAt > (session.tabSetAt || 0)
          ? attachedTab.tabId
          : session.tabId ?? attachedTab?.tabId ?? null;
      return untrusted({
        ok: true,
        working_tab_id: effectiveWorkingId,
        ...(attachedTab ? { attached_tab_id: attachedTab.tabId } : {}),
        tabs: tabs.map((t) => tabSummary(t, session)),
        ...(tabs.length ? {} : { hint: 'This session has no tabs yet. Call tabs_create or navigate (which opens one).' }),
      });
    }

    case 'tabs_create': {
      if (args.url && !isSafeNavigationUrl(args.url)) {
        return json({ ok: false, error: 'Only http:// and https:// URLs are allowed.' });
      }
      const tab = await createSessionTab(session, args.url, { foreground: Boolean(args.foreground) });
      if (args.url) await markLive(tab, session);
      return untrusted({ ok: true, tab_id: tab.id, url: tab.url, title: tab.title, foreground: Boolean(args.foreground) });
    }

    case 'switch_tab': {
      if (args.open_url) {
        if (!isSafeNavigationUrl(args.open_url)) {
          return json({ ok: false, error: 'Only http:// and https:// URLs are allowed.' });
        }
        const tab = await createSessionTab(session, args.open_url, { foreground: Boolean(args.foreground) });
        await markLive(tab, session);
        return untrusted({ ok: true, tab_id: tab.id, url: tab.url, title: tab.title });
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
        await ensureTabInSessionGroup(session, updated);
        session.tabId = updated.id;
        session.tabSetAt = Date.now();
        await saveSessions();
      }
      await markLive(updated, session, toolActionLabel(name, args));
      return untrusted({ ok: true, tab_id: updated.id, title: updated.title, url: updated.url });
    }

    case 'close_tab': {
      const { error, tabs, missingIds } = await resolveCloseTargets(args, session);
      if (error) return json({ ok: false, error });
      if (!tabs.length) {
        return json({
          ok: false,
          error: missingIds.length
            ? `Tab ${missingIds.join(', ')} no longer exists. Call list_tabs.`
            : 'No working tab to close. Pass tab_id or tab_ids (from list_tabs).',
        });
      }
      const ids = tabs.map((t) => t.id);
      await endLive(ids).catch(() => {});
      for (const id of ids) {
        cdp.detach(id);
        shotScale.delete(id);
        policyNotes.delete(id);
        createdByOpener.delete(id);
      }
      let closedTabs = [];
      const notFound = [...missingIds];
      try {
        await chrome.tabs.remove(ids);
        closedTabs = tabs;
      } catch {
        for (const tab of tabs) {
          try {
            await chrome.tabs.remove(tab.id);
            closedTabs.push(tab);
          } catch {
            notFound.push(tab.id);
          }
        }
      }
      if (!closedTabs.length) {
        return json({ ok: false, error: `Could not close tab ${ids.join(', ')}. Call list_tabs.` });
      }
      const closedSet = new Set(closedTabs.map((t) => t.id));
      if (session) {
        if (Array.isArray(session.adoptedTabs)) {
          session.adoptedTabs = session.adoptedTabs.filter((id) => !closedSet.has(id));
        }
        if (closedSet.has(session.tabId)) {
          const remaining = (await sessionTabs(session).catch(() => [])).filter((t) => !closedSet.has(t.id));
          session.tabId = remaining[0]?.id ?? null;
        }
        await saveSessions();
      }
      return untrusted({
        ok: true,
        closed: closedTabs.map((t) => ({ tab_id: t.id, title: t.title || '', url: t.url || '' })),
        closed_count: closedTabs.length,
        ...(notFound.length ? { not_found: notFound } : {}),
        ...(session ? { working_tab_id: session.tabId ?? null } : {}),
      });
    }

    case 'navigate': {
      if (!args.action && !isSafeNavigationUrl(args.url)) {
        return json({ ok: false, error: 'Provide a valid http:// or https:// URL, or action: back|forward|reload.' });
      }
      const tab = await toolTab(args, session, toolActionLabel(name, args));
      await watchNetwork(tab.id);
      cdp.takeUnloadNote(tab.id);
      if (args.force) cdp.allowUnload(tab.id);
      if (args.action === 'back') await chrome.tabs.goBack(tab.id);
      else if (args.action === 'forward') await chrome.tabs.goForward(tab.id);
      else if (args.action === 'reload') await chrome.tabs.reload(tab.id);
      else await chrome.tabs.update(tab.id, { url: args.url });
      await sleep(100);
      await waitForTabComplete(tab.id);
      await waitForPageSettle(await chrome.tabs.get(tab.id));
      const refreshed = await chrome.tabs.get(tab.id);
      cdp.allowUnload(tab.id, 0); // force covers this navigation only
      const stayed = cdp.takeUnloadNote(tab.id);
      if (stayed) return untrusted({ ok: false, tab_id: tab.id, url: refreshed.url, error: stayed });
      await markLive(refreshed, session, 'Loaded');
      return untrusted({ ok: true, tab_id: tab.id, url: refreshed.url, title: refreshed.title });
    }

    case 'resize_window': {
      const tab = await toolTab(args, session, toolActionLabel(name, args));
      const w = Math.max(320, Math.min(7680, Number(args.width) || 1280));
      const h = Math.max(240, Math.min(4320, Number(args.height) || 800));
      const win = await chrome.windows.update(tab.windowId, { state: 'normal', width: w, height: h });
      shotScale.delete(tab.id);
      return json({ ok: true, window_id: win.id, width: win.width, height: win.height });
    }

    case 'screenshot': {
      const tab = await toolTab(args, session, toolActionLabel(name, args));
      const shot = await takeScreenshot(tab, { keepFull: wantedFullFormat(args, session), shrink: args.scale });
      return screenshotResult(tab, shot);
    }

    case 'save_pdf': {
      const tab = await toolTab(args, session, 'Saving PDF…');
      return savePdf(tab, args, session);
    }

    case 'file_upload': {
      const tab = await toolTab(args, session, 'Uploading file…');
      return uploadFiles(tab, args);
    }

    case 'read_page': {
      const tab = await toolTab(args, session, toolActionLabel(name, args));
      // Reading never attaches the debugger: no "started debugging" bar for read-only work.
      return untrusted({ tab_id: tab.id, ...(await readPageWithFrames(tab, args)) });
    }

    case 'page_tools': {
      const tab = await toolTab(args, session, 'Running page tool…');
      if (isRestrictedUrl(tab.url)) throw new Error('This page cannot offer tools.');
      return untrusted({ tab_id: tab.id, ...(await pageTools(tab, args)) });
    }

    case 'find': {
      const tab = await toolTab(args, session, toolActionLabel(name, args));
      return untrusted({ tab_id: tab.id, ...(await findWithFrames(tab, args)) });
    }

    case 'get_page_text': {
      const tab = await toolTab(args, session, toolActionLabel(name, args));
      await waitForPageSettle(tab, { quietMs: 400, maxMs: 4000 });
      return untrusted({ tab_id: tab.id, ...(await sendToContent(tab, 'GET_PAGE_TEXT', args)) });
    }

    case 'get_selection': {
      const tab = await toolTab(args, session, 'Reading selection…');
      return untrusted(await sendToContent(tab, 'GET_SELECTION', args));
    }

    case 'click_element': {
      const tab = await toolTab(args, session, toolActionLabel(name, args));
      const resolved = await resolveQueryTarget(tab, args, { preferInputs: false });
      if (!resolved.ok) return untrusted(resolved.result);
      const res = await clickRef(tab, resolved.args);
      await sleep(40);
      return untrusted(res);
    }

    case 'type_text': {
      const tab = await toolTab(args, session, toolActionLabel(name, args));
      const resolved = await resolveQueryTarget(tab, args, { preferInputs: true });
      if (!resolved.ok) return untrusted(resolved.result);
      return untrusted(await typeIntoRef(tab, resolved.args));
    }

    case 'form_input': {
      const tab = await toolTab(args, session, toolActionLabel(name, args));
      return untrusted(await sendToContent(tab, 'FORM_INPUT', args));
    }

    case 'select_option': {
      const tab = await toolTab(args, session, toolActionLabel(name, args));
      return untrusted(await sendToContent(tab, 'SELECT_OPTION', args));
    }

    case 'scroll_page': {
      const tab = await toolTab(args, session, toolActionLabel(name, args));
      return untrusted(await sendToContent(tab, 'SCROLL_PAGE', args));
    }

    case 'computer': {
      if (args.action === 'dialog') {
        const target = await resolveTab(args, session);
        const answered = await cdp.answerDialog(target.id, { accept: args.accept !== false, text: args.text });
        if (!answered) return json({ ok: false, error: 'No JavaScript dialog is open on this tab.' });
        return untrusted({ ok: true, answered: answered.type, accepted: args.accept !== false, message: answered.message });
      }
      const tab = await toolTab(args, session, toolActionLabel(name, args));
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

// ------------------------------------------------------------------ side panel behaviour (per-tab)
// Disabled globally so switching to another tab or opening a new tab automatically hides the sidebar.
// Clicking the toolbar icon enables & opens the sidebar strictly for that single tab (or toggles it off).

function configurePerTabSidePanel() {
  chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: false }).catch(() => {});
  chrome.sidePanel?.setOptions?.({ enabled: false }).catch(() => {});
}

chrome.runtime.onInstalled.addListener(async () => {
  configurePerTabSidePanel();
  // Every install gets its own pairing token: there is no shared default to guess.
  const settings = await getSettings();
  if (!settings.tunnel?.token) {
    await chrome.storage.local.set({
      [STORAGE_KEY]: { ...settings, tunnel: { ...(settings.tunnel || {}), token: randomToken() } },
    });
  }
});
configurePerTabSidePanel();

chrome.action?.onClicked?.addListener((tab) => {
  if (!tab?.id) return;
  const tabId = tab.id;
  if (openPanelTabs.has(tabId)) {
    openPanelTabs.delete(tabId);
    saveOpenPanelTabs();
    chrome.sidePanel?.setOptions?.({ tabId, enabled: false }).catch(() => {});
    if (attachedTab?.tabId === tabId) {
      detachActiveTab({ tabId, rememberManual: false }).catch(() => {});
    }
    return;
  }
  // Synchronous calls preserve Chrome's user-gesture requirement for sidePanel.open().
  openPanelTabs.add(tabId);
  saveOpenPanelTabs();
  chrome.sidePanel?.setOptions?.({ tabId, path: 'sidepanel/index.html', enabled: true }).catch(() => {});
  chrome.sidePanel?.open?.({ tabId }).catch(() => {
    openPanelTabs.delete(tabId);
    saveOpenPanelTabs();
  });
});

chrome.tabs?.onActivated?.addListener(async ({ tabId }) => {
  if (typeof tabId !== 'number') return;
  await openPanelsReady;
  if (!openPanelTabs.has(tabId)) {
    chrome.sidePanel?.setOptions?.({ tabId, enabled: false }).catch(() => {});
  }
});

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
let lastPollAt = 0;
const POLL_TIMEOUT_MS = 35000; // the bridge answers an idle poll after 25 s
const BROWSER_KEY = 'tabsocket_browser_v1';

function randomToken() {
  return Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** A stable id for this browser profile, so one bridge can tell several profiles apart. */
async function browserIdentity(tunnelCfg) {
  const stored = (await chrome.storage.local.get(BROWSER_KEY))?.[BROWSER_KEY];
  let id = stored?.id;
  if (!id) {
    id = crypto.randomUUID();
    await chrome.storage.local.set({ [BROWSER_KEY]: { id } });
  }
  const name = String(tunnelCfg?.browserName || '').trim() || `Chrome ${id.slice(0, 4)}`;
  return { id, name };
}

async function postResult(baseUrl, headers, payload) {
  const post = (body) =>
    fetch(`${baseUrl}/result`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
    });
  try {
    const res = await post(payload);
    if (res.ok) return;
    // The bridge refused the body: say why, so the agent does not wait for a timeout.
    const why = res.status === 413 ? 'The result was too large to send back (over 25 MB). Use save_to, or ask for less.' : `The bridge rejected the result (HTTP ${res.status}).`;
    await post({ id: payload.id, ok: false, error: why });
  } catch {
    try {
      await sleep(500);
      await post(payload);
    } catch {
      // bridge went away; the CLI side will time out
    }
  }
}

async function handleTunnelCommand(baseUrl, headers, command, wsTransport = null) {
  const { id, name, args, session } = command;
  // Lets a slow step (an approval prompt) keep the call open, and learn if the caller gave up.
  const ctx = {
    progress: async () => {
      if (wsTransport) {
        const wsAlive = await wsTransport.sendProgress(id);
        if (wsAlive !== null) return wsAlive;
      }
      try {
        const res = await fetch(`${baseUrl}/progress`, {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ id }),
          signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) return res.status === 404; // older bridge without /progress: assume alive
        return (await res.json())?.alive !== false;
      } catch {
        return false;
      }
    },
  };
  let payload;
  try {
    const sessionInfo = session || { id: 'mcp-default', label: 'Agent' };
    const result =
      name === '__session_end'
        ? { content: JSON.stringify(await endSession(sessionInfo).finally(() => endLive())) }
        : await executeTool(name, args || {}, sessionInfo, ctx);
    payload = { id, ok: true, result };
  } catch (err) {
    payload = { id, ok: false, error: err?.message || String(err) };
  }
  if (wsTransport && wsTransport.sendResult(payload)) return;
  await postResult(baseUrl, headers, payload);
}

function setTunnelState({ active = tunnelActive, connected = tunnelConnected } = {}) {
  const changed = active !== tunnelActive || connected !== tunnelConnected;
  tunnelActive = active;
  tunnelConnected = connected;
  if (changed) {
    updateActionBadge();
    broadcastLiveStatus();
  }
}

const MAX_WS_RESULT_BYTES = 24 * 1024 * 1024;

/**
 * Connect to the bridge over a persistent local WebSocket (/ws) with first-message token auth.
 * Returns 'aborted' | 'auth_failed' | 'disconnected' | 'unsupported'.
 */
function connectTunnelWebSocket({ baseUrl, headers, token, browser, abort }) {
  return new Promise((resolve) => {
    const wsUrl = `${baseUrl.replace(/^http/i, 'ws')}/ws`;
    let ws;
    try {
      ws = new WebSocket(wsUrl);
    } catch {
      resolve('unsupported');
      return;
    }

    let settled = false;
    let wasReady = false;
    let pingTimer = null;
    const progressWaiters = new Map();

    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearInterval(pingTimer);
      clearTimeout(openTimer);
      abort.signal.removeEventListener('abort', onAbort);
      for (const [, waiter] of progressWaiters) waiter(null);
      progressWaiters.clear();
      resolve(outcome);
    };

    const onAbort = () => {
      try {
        ws.close(1000);
      } catch {
        // ignore
      }
      finish('aborted');
    };
    abort.signal.addEventListener('abort', onAbort, { once: true });

    const openTimer = setTimeout(() => {
      if (!wasReady) {
        try {
          ws.close();
        } catch {
          // ignore
        }
        finish('unsupported');
      }
    }, 3000);

    const wsTransport = {
      sendResult(payload) {
        if (ws.readyState !== WebSocket.OPEN) return false;
        try {
          const encoded = JSON.stringify({ type: 'result', ...payload });
          if (encoded.length > MAX_WS_RESULT_BYTES) {
            ws.send(
              JSON.stringify({
                type: 'result',
                id: payload.id,
                ok: false,
                error: 'The result was too large to send back (over 25 MB). Use save_to, or ask for less.',
              })
            );
            return true;
          }
          ws.send(encoded);
          return true;
        } catch {
          return false;
        }
      },
      sendProgress(id) {
        if (ws.readyState !== WebSocket.OPEN) return Promise.resolve(null);
        return new Promise((done) => {
          const timer = setTimeout(() => {
            progressWaiters.delete(id);
            done(null);
          }, 4000);
          progressWaiters.set(id, (alive) => {
            clearTimeout(timer);
            done(alive);
          });
          try {
            ws.send(JSON.stringify({ type: 'progress', id }));
          } catch {
            clearTimeout(timer);
            progressWaiters.delete(id);
            done(null);
          }
        });
      },
    };

    ws.addEventListener('open', () => {
      lastPollAt = Date.now();
      try {
        ws.send(JSON.stringify({ type: 'auth', token, browser: browser.id, name: browser.name }));
      } catch {
        finish('unsupported');
      }
    });

    ws.addEventListener('message', (event) => {
      lastPollAt = Date.now();
      let msg;
      try {
        msg = JSON.parse(String(event.data || ''));
      } catch {
        return;
      }
      if (msg?.type === 'ready') {
        wasReady = true;
        clearTimeout(openTimer);
        setTunnelState({ connected: true });
        pingTimer = setInterval(() => {
          lastPollAt = Date.now();
          if (ws.readyState === WebSocket.OPEN) {
            try {
              ws.send(JSON.stringify({ type: 'ping' }));
            } catch {
              // close handler will reconnect
            }
          }
        }, 20000);
        return;
      }
      if (msg?.type === 'progress_ack') {
        const waiter = progressWaiters.get(msg.id);
        if (waiter) {
          progressWaiters.delete(msg.id);
          waiter(msg.alive !== false);
        }
        return;
      }
      if (msg?.type === 'command' && msg.command) {
        handleTunnelCommand(baseUrl, headers, msg.command, wsTransport);
      }
    });

    ws.addEventListener('close', (ev) => {
      if (abort.signal.aborted) return finish('aborted');
      if (ev.code === 4401) return finish('auth_failed');
      finish(wasReady ? 'disconnected' : 'unsupported');
    });

    ws.addEventListener('error', () => {
      // close event follows immediately
    });
  });
}

let wsFallbackUntil = 0;

/**
 * Check GET /health before opening a WebSocket so older bridges (without /ws) or an offline
 * bridge never trigger noisy red "WebSocket connection failed" errors in chrome://extensions.
 */
async function probeBridgeHealth(baseUrl, abort) {
  try {
    const res = await fetch(`${baseUrl}/health`, {
      method: 'GET',
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(2000)]),
    });
    if (!res.ok) return { reachable: false, ws: false };
    const data = await res.json().catch(() => null);
    return {
      reachable: data?.service === 'tabsocket-mcp',
      ws: data?.service === 'tabsocket-mcp' && data?.ws === true,
    };
  } catch {
    return { reachable: false, ws: false };
  }
}

async function startTunnelLoop() {
  if (tunnelActive) return;
  setTunnelState({ active: true });
  lastPollAt = Date.now();

  while (tunnelActive) {
    const tunnelCfg = (await getSettings()).tunnel;

    if (!tunnelCfg?.enabled || !tunnelCfg?.url || !tunnelCfg?.token) {
      setTunnelState({ active: false, connected: false });
      return;
    }

    const baseUrl = tunnelCfg.url.replace(/\/+$/, '');
    const headers = { 'X-TabSocket-Token': tunnelCfg.token };
    const browser = await browserIdentity(tunnelCfg);
    const abort = new AbortController();
    tunnelAbort = abort;

    if (typeof WebSocket === 'function' && Date.now() >= wsFallbackUntil) {
      lastPollAt = Date.now();
      const probe = await probeBridgeHealth(baseUrl, abort);
      if (abort.signal.aborted) return;
      if (!probe.reachable) {
        setTunnelState({ connected: false });
        await sleep(2500);
        continue;
      }
      if (probe.ws) {
        const wsOutcome = await connectTunnelWebSocket({
          baseUrl,
          headers,
          token: tunnelCfg.token,
          browser,
          abort,
        });
        if (wsOutcome === 'aborted') return;
        if (wsOutcome === 'disconnected') {
          setTunnelState({ connected: false });
          await sleep(250);
          continue;
        }
        if (wsOutcome === 'auth_failed') {
          setTunnelState({ connected: false });
          await sleep(3000);
          continue;
        }
      }
      // Older bridge without /ws: use HTTP /poll for 60s before checking again.
      wsFallbackUntil = Date.now() + 60000;
    }

    // HTTP long-poll fallback (compatible with older bridges and proxies without WebSocket).
    const pollUrl = `${baseUrl}/poll?browser=${encodeURIComponent(browser.id)}&name=${encodeURIComponent(browser.name)}`;

    try {
      lastPollAt = Date.now();
      const res = await fetch(pollUrl, {
        method: 'GET',
        headers,
        // A bridge that accepts the connection but never answers must not hang the loop.
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(POLL_TIMEOUT_MS)]),
      });

      if (!res.ok) {
        setTunnelState({ connected: false });
        await sleep(3000);
        continue;
      }

      setTunnelState({ connected: true });
      const data = await res.json();
      if (data?.command) {
        // Run concurrently so a slow tool (wait, page load) does not block other agents.
        handleTunnelCommand(baseUrl, headers, data.command);
      }
    } catch (err) {
      setTunnelState({ connected: false });
      if (abort.signal.aborted) return; // restarted on purpose
      await sleep(err?.name === 'TimeoutError' ? 250 : 3000);
    }
  }
}

function restartTunnelFromStorage() {
  wsFallbackUntil = 0;
  if (tunnelAbort) {
    tunnelAbort.abort();
    tunnelAbort = null;
  }
  setTunnelState({ active: false, connected: false });
  startTunnelLoop().catch(() => {});
}

chrome.storage?.onChanged?.addListener((changes, area) => {
  if (area === 'local' && changes[STORAGE_KEY]) {
    const before = changes[STORAGE_KEY].oldValue?.tunnel;
    const after = changes[STORAGE_KEY].newValue?.tunnel;
    if (JSON.stringify(before) !== JSON.stringify(after)) restartTunnelFromStorage();
  }
  if (area === 'local' && changes[SITE_RULES_KEY]) {
    const nextDefault = changes[SITE_RULES_KEY].newValue?.mcpDefault;
    if (nextDefault && nextDefault !== 'allow' && sessionsCache) {
      let changed = false;
      for (const s of Object.values(sessionsCache)) {
        if (s.chromeApproved) {
          s.chromeApproved = false;
          changed = true;
        }
      }
      if (changed) saveSessions().catch(() => {});
    }
  }
});

// Keep the tunnel alive across service-worker suspensions.
chrome.alarms?.create('tabsocket-tunnel-keepalive', { periodInMinutes: 0.5 });
const STALE_SESSION_MS = 3 * 60 * 60 * 1000;
chrome.alarms?.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== 'tabsocket-tunnel-keepalive') return;
  // A loop that has not started a poll for a minute is stuck: replace it.
  if (tunnelActive && Date.now() - lastPollAt > 60000) restartTunnelFromStorage();
  else startTunnelLoop().catch(() => {});
  cdp.sweepIdle().catch(() => {});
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

        case 'GET_LIVE_STATUS': {
          sendResponse({ ok: true, status: await buildLiveStatus() });
          break;
        }

        case 'ATTACH_ACTIVE_TAB': {
          if (_sender?.tab || _sender?.id !== chrome.runtime.id) throw new Error('Not allowed.');
          sendResponse(await attachActiveTab(message.tabId, { manual: Boolean(message.manual) }));
          break;
        }

        case 'DETACH_ACTIVE_TAB': {
          const tabId = typeof _sender?.tab?.id === 'number'
            ? _sender.tab.id
            : _sender?.id === chrome.runtime.id
              ? (typeof message.tabId === 'number' ? message.tabId : null)
              : null;
          if (_sender?.id !== chrome.runtime.id) throw new Error('Not allowed.');
          sendResponse(await detachActiveTab({ tabId, rememberManual: message.rememberManual !== false }));
          break;
        }

        case 'GET_ACTIVE_TAB': {
          const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
          sendResponse({
            ok: true,
            tab: tab
              ? {
                  id: tab.id,
                  windowId: tab.windowId,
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

        case 'APPROVAL_POPOUT': {
          const fromApprovePage =
            _sender?.id === chrome.runtime.id &&
            String(_sender?.url || '').startsWith(chrome.runtime.getURL('sidepanel/approve.html'));
          if (!fromApprovePage) {
            sendResponse({ ok: false, error: 'Not allowed.' });
            break;
          }
          sendResponse(await popoutApproval(message.id));
          break;
        }

        case 'APPROVAL_DECISION': {
          // Only the approve page itself may answer, never a content script on the page.
          const fromApprovePage =
            _sender?.id === chrome.runtime.id &&
            String(_sender?.url || '').startsWith(chrome.runtime.getURL('sidepanel/approve.html'));
          const known = ['allow_chrome', 'allow_session_chrome', 'allow_session', 'allow_once', 'always_allow', 'always_read_only', 'denied'];
          if (!fromApprovePage || !known.includes(message.decision)) {
            sendResponse({ ok: false, error: 'Not allowed.' });
            break;
          }
          finishApproval(message.id, message.decision);
          sendResponse({ ok: true });
          break;
        }

        case 'AGENT_STOP': {
          // The user pressed Stop on the page overlay or in the Side Panel privacy strip.
          const tabId = typeof _sender?.tab?.id === 'number'
            ? _sender.tab.id
            : _sender?.id === chrome.runtime.id && typeof message.tabId === 'number'
              ? message.tabId
              : null;
          if (typeof tabId === 'number') {
            await stoppedReady;
            stoppedTabs.set(tabId, Date.now());
            saveStopped();
            if (attachedTab?.tabId === tabId) await detachActiveTab({ tabId, rememberManual: true });
            await endLive([tabId], { keepReady: false });
          }
          chrome.runtime.sendMessage({ target: 'TABSOCKET_PANEL', type: 'AGENT_STOPPED', tabId }).catch(() => {});
          sendResponse({ ok: true });
          break;
        }

        case 'STOP_ALL_AGENTS': {
          if (_sender?.tab || _sender?.id !== chrome.runtime.id) throw new Error('Not allowed.');
          await stoppedReady;
          const ids = [...liveTabs.keys()];
          for (const id of ids) stoppedTabs.set(id, Date.now());
          if (ids.length) saveStopped();
          await detachActiveTab({ rememberManual: false });
          await endLive(ids, { keepReady: false });
          chrome.runtime.sendMessage({ target: 'TABSOCKET_PANEL', type: 'AGENT_STOPPED', tabId: null }).catch(() => {});
          sendResponse({ ok: true, stopped: ids.length });
          break;
        }

        case 'AGENT_RUN_START': {
          // A new side-panel run means the user is in charge again.
          await stoppedReady;
          stoppedTabs.clear();
          saveStopped();
          sendResponse({ ok: true });
          break;
        }

        case 'AGENT_RUN_END': {
          await endLive();
          sendResponse({ ok: true });
          break;
        }

        case 'POLICY_CHECK': {
          // The side panel asks what the user's site rules say before it runs a tool, so an
          // "ask" site prompts there exactly as it does for an MCP agent.
          if (message.name === 'close_tab') {
            const { tabs } = await resolveCloseTargets(message.args || {}, null).catch(() => ({ tabs: [] }));
            const policy = await getSitePolicy();
            let verdict = { action: 'run' };
            for (const tab of tabs) {
              const host = hostOf(tab.url);
              if (!host) continue;
              const { mode } = effectiveMode(policy, host, { forPanel: true });
              const next = decide({ mode, category: 'action' });
              if (next.action === 'deny') {
                verdict = { ...next, host };
                break;
              }
              if (next.action === 'prompt') {
                verdict = { ...next, every: true, host };
              }
            }
            sendResponse({ ok: true, verdict });
            break;
          }
          const host = await targetHostFor(message.name, message.args || {}, null).catch(() => null);
          if (!host) {
            sendResponse({ ok: true, verdict: { action: 'run' } });
            break;
          }
          const { mode } = effectiveMode(await getSitePolicy(), host, { forPanel: true });
          const verdict = decide({ mode, category: toolCallCategory(message.name, message.args || {}) });
          sendResponse({ ok: true, verdict: { ...verdict, host } });
          break;
        }

        case 'POLICY_ALLOW_SITE': {
          // Only an extension page (the side panel) may add a rule, never a web page's frame.
          if (_sender?.tab || _sender?.id !== chrome.runtime.id) throw new Error('Not allowed.');
          await chrome.storage.local.set({ [SITE_RULES_KEY]: upsertRule(await getSitePolicy(), String(message.host || ''), 'allow') });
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
