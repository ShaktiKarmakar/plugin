import test from 'node:test';
import assert from 'node:assert/strict';

import { SITE_RULES_KEY } from '../src/background/site-policy.js';

// Build an in-memory Chrome extension environment before loading service_worker.js.
const state = {
  storage: {},
  tabs: new Map(),
  groups: new Set(),
  removedBatches: [],
  createdTabs: 0,
  approvals: [],
  badgeText: '',
  contentMsgs: [],
  injectCalls: 0,
  groupedCalls: [],
  ungroupedCalls: [],
  onTabCreated: null,
  onTabUpdated: [],
  onActionClicked: null,
  groupUpdates: [],
  sidePanelBehavior: [],
  sidePanelOptions: [],
  sidePanelOpens: [],
  findMatches: [],
  nextDecision: 'allow_once',
  allowCreateTabs: false,
  onStorageChanged: [],
  onMessage: null,
};

function resetState({ tabs = [], groups = [], siteRules = null, sessions = null, nextDecision = 'allow_once', allowCreateTabs = false } = {}) {
  state.storage = {};
  if (siteRules) state.storage[SITE_RULES_KEY] = siteRules;
  if (sessions) state.storage.tabsocket_sessions_v1 = sessions;
  state.tabs = new Map(tabs.map((t) => [t.id, { groupId: -1, windowId: 1, active: false, ...t }]));
  state.groups = new Set(groups);
  state.removedBatches = [];
  state.createdTabs = 0;
  state.approvals = [];
  state.badgeText = '';
  state.contentMsgs = [];
  state.injectCalls = 0;
  state.groupedCalls = [];
  state.ungroupedCalls = [];
  state.groupUpdates = [];
  state.findMatches = [];
  state.nextDecision = nextDecision;
  state.allowCreateTabs = allowCreateTabs;
}

function parseUntrusted(result) {
  const text = String(result?.content || '')
    .replace(/^<untrusted_webpage_content>\n/, '')
    .replace(/\n<\/untrusted_webpage_content>$/, '');
  return JSON.parse(text);
}

function sendBg(message, sender = { id: 'ext-id', url: 'chrome-extension://ext-id/sidepanel/approve.html' }) {
  return new Promise((resolve) => {
    state.onMessage(message, sender, resolve);
  });
}

globalThis.chrome = {
  runtime: {
    id: 'ext-id',
    getURL: (p) => `chrome-extension://ext-id/${p}`,
    onInstalled: { addListener: () => {} },
    onMessage: { addListener: (fn) => { state.onMessage = fn; } },
    sendMessage: async () => ({}),
  },
  storage: {
    local: {
      get: async (key) => {
        if (typeof key === 'string') return { [key]: state.storage[key] };
        return { ...state.storage };
      },
      set: async (obj) => {
        const changes = {};
        for (const [k, v] of Object.entries(obj)) {
          changes[k] = { oldValue: state.storage[k], newValue: v };
        }
        Object.assign(state.storage, obj);
        for (const fn of state.onStorageChanged) fn(changes, 'local');
      },
    },
    onChanged: { addListener: (fn) => { state.onStorageChanged.push(fn); } },
  },
  tabs: {
    get: async (id) => {
      const t = state.tabs.get(id);
      if (!t) throw new Error(`No tab with id: ${id}`);
      return { ...t };
    },
    update: async (id, props = {}) => {
      const t = state.tabs.get(id);
      if (!t) throw new Error(`No tab with id: ${id}`);
      Object.assign(t, props);
      return { ...t };
    },
    query: async (q = {}) => {
      let list = [...state.tabs.values()];
      if (q.groupId !== undefined) list = list.filter((t) => t.groupId === q.groupId);
      if (q.windowId !== undefined) list = list.filter((t) => t.windowId === q.windowId);
      if (q.active !== undefined) list = list.filter((t) => Boolean(t.active) === q.active);
      return list.map((t) => ({ ...t }));
    },
    create: async (opts = {}) => {
      state.createdTabs += 1;
      if (!state.allowCreateTabs) {
        throw new Error('close_tab should never create a tab');
      }
      const id = 500 + state.createdTabs;
      const tab = {
        id,
        title: opts.url || 'New Tab',
        url: opts.url || 'about:blank',
        active: Boolean(opts.active),
        windowId: opts.windowId ?? 1,
        groupId: -1,
        status: 'complete',
      };
      state.tabs.set(id, tab);
      return { ...tab };
    },
    remove: async (ids) => {
      const list = Array.isArray(ids) ? ids : [ids];
      state.removedBatches.push(list);
      for (const id of list) {
        if (!state.tabs.has(id)) throw new Error(`No tab with id: ${id}`);
      }
      for (const id of list) state.tabs.delete(id);
    },
    group: async (opts) => {
      state.groupedCalls.push(opts);
      const gid = opts.groupId || 99;
      state.groups.add(gid);
      for (const id of opts.tabIds || []) {
        const t = state.tabs.get(id);
        if (t) t.groupId = gid;
      }
      return gid;
    },
    ungroup: async (ids) => {
      state.ungroupedCalls.push(ids);
      const list = Array.isArray(ids) ? ids : [ids];
      for (const id of list) {
        const t = state.tabs.get(id);
        if (t) t.groupId = -1;
      }
    },
    sendMessage: async (tabId, msg) => {
      state.contentMsgs.push({ tabId, msg });
      if (msg?.type === 'PING') return { ok: true };
      if (msg?.type === 'AGENT_ACTIVE' || msg?.type === 'AGENT_IDLE') return { ok: true };
      if (msg?.type === 'FIND') return { ok: true, doc_tag: 'tst', matches: state.findMatches };
      if (msg?.type === 'CLICK_ELEMENT') return { ok: true, clicked: msg.payload?.ref, input: 'synthetic' };
      if (msg?.type === 'TYPE_TEXT') return { ok: true, target: msg.payload?.ref, value_now: msg.payload?.text };
      if (msg?.type === 'SCROLL_PAGE') return { ok: true, scrolledTo: msg.payload?.ref || 'down' };
      if (msg?.type === 'APPROVAL_SHOW' && state.inlineApproval) return { ok: true };
      if (msg?.type === 'APPROVAL_HIDE') return { ok: true };
      return {};
    },
    onRemoved: { addListener: () => {} },
    onUpdated: {
      addListener: (fn) => { state.onTabUpdated.push(fn); },
      removeListener: (fn) => {
        const idx = state.onTabUpdated.indexOf(fn);
        if (idx >= 0) state.onTabUpdated.splice(idx, 1);
      },
    },
    onActivated: { addListener: (fn) => { state.onTabActivated = fn; } },
    onCreated: { addListener: (fn) => { state.onTabCreated = fn; } },
  },
  scripting: {
    executeScript: async () => {
      state.injectCalls += 1;
      return [];
    },
  },
  tabGroups: {
    get: async (id) => {
      if (!state.groups.has(id)) throw new Error(`No group ${id}`);
      return { id };
    },
    update: async (id, opts) => {
      state.groupUpdates.push({ id, ...opts });
      return { id, ...opts };
    },
    onRemoved: { addListener: () => {} },
  },
  windows: {
    getAll: async () => [{ id: 1, type: 'normal', focused: true }],
    create: async ({ url }) => {
      const id = new URL(url).searchParams.get('id');
      const { info } = await sendBg({ target: 'TABSOCKET_BG', type: 'GET_APPROVAL', id });
      state.approvals.push(info);
      queueMicrotask(() => {
        sendBg({ target: 'TABSOCKET_BG', type: 'APPROVAL_DECISION', id, decision: state.nextDecision });
      });
      return { id: 999 };
    },
    remove: async () => {},
    update: async () => ({}),
    onRemoved: { addListener: () => {} },
  },
  action: {
    setBadgeText: async ({ text }) => { state.badgeText = text; },
    setBadgeBackgroundColor: async () => {},
    setBadgeTextColor: async () => {},
    setTitle: async () => {},
    setIcon: async () => {},
    onClicked: { addListener: (fn) => { state.onActionClicked = fn; } },
  },
  sidePanel: {
    setPanelBehavior: async (opts) => { state.sidePanelBehavior.push(opts); },
    setOptions: async (opts) => { state.sidePanelOptions.push(opts); },
    open: async (opts) => { state.sidePanelOpens.push(opts); },
  },
  alarms: {
    create: () => {},
    onAlarm: { addListener: () => {} },
  },
  debugger: undefined,
};

// Seed s1 before importing service_worker.js (since loadSessions caches in module memory).
resetState({
  tabs: [
    { id: 10, title: 'App 1', url: 'http://127.0.0.1:3000/a', groupId: 7 },
    { id: 11, title: 'App 2', url: 'http://127.0.0.1:3000/b', groupId: 7 },
  ],
  groups: [7],
  sessions: {
    s1: { id: 's1', label: 'antigravity', groupId: 7, tabId: 10, approvedHosts: [], adoptedTabs: [], lastUsed: Date.now() },
  },
});

const { executeTool } = await import('../src/background/service_worker.js');

test('close_tab closes the session working tab and advances working_tab_id without prompting on local/approved tabs', async () => {
  const res = parseUntrusted(await executeTool('close_tab', {}, { id: 's1', label: 'antigravity' }));
  assert.equal(res.ok, true);
  assert.equal(res.closed_count, 1);
  assert.equal(res.closed[0].tab_id, 10);
  assert.equal(res.working_tab_id, 11);
  assert.equal(state.approvals.length, 0);
  assert.equal(state.tabs.has(10), false);
  assert.equal(state.tabs.has(11), true);
});

test('close_tab never creates a tab when the session has no working tab', async () => {
  resetState({ tabs: [] });
  const res = parseUntrusted(await executeTool('close_tab', {}, { id: 's-empty', label: 'antigravity' }));
  assert.equal(res.ok, false);
  assert.match(res.error, /No working tab/);
  assert.equal(state.createdTabs, 0);
});

test('close_tab prompts once for multiple foreign tabs including chrome:// and closes all on approval without escalating site permissions', async () => {
  resetState({
    tabs: [
      { id: 1, title: 'Download Antigravity', url: 'https://antigravity.google/download' },
      { id: 2, title: 'Extensions', url: 'chrome://extensions/' },
      { id: 3, title: 'PostHog', url: 'https://us.posthog.com/project/1', active: true },
      { id: 4, title: 'contentengine', url: 'https://github.com/ShaktiKarmakar/contentengine' },
    ],
    nextDecision: 'allow_once',
  });

  const res = parseUntrusted(
    await executeTool('close_tab', { tab_ids: [1, 2, 4, 4, 999] }, { id: 's-multi', label: 'antigravity' })
  );
  assert.equal(res.ok, true);
  assert.equal(res.closed_count, 3);
  assert.deepEqual(res.closed.map((t) => t.tab_id), [1, 2, 4]);
  assert.deepEqual(res.not_found, [999]);
  assert.deepEqual([...state.tabs.keys()], [3]);

  // One combined prompt with one-shot buttons and no site-rule persistence.
  assert.equal(state.approvals.length, 1);
  assert.equal(state.approvals[0].every, true);
  assert.equal(state.approvals[0].hideSiteRules, true);
  assert.match(state.approvals[0].summary, /close 3 tabs/);
  assert.match(state.approvals[0].summary, /Extensions/);
  assert.match(state.approvals[0].summary, /github\.com/);

  const savedSession = state.storage.tabsocket_sessions_v1['s-multi'];
  assert.deepEqual(savedSession.approvedHosts, []);
  assert.deepEqual(savedSession.adoptedTabs || [], []);
});

test('close_tab closes zero tabs when the user denies the approval prompt', async () => {
  resetState({
    tabs: [
      { id: 1, title: 'Extensions', url: 'chrome://extensions/' },
      { id: 2, title: 'GitHub', url: 'https://github.com/org/repo' },
    ],
    nextDecision: 'denied',
  });

  const res = parseUntrusted(await executeTool('close_tab', { tab_ids: [1, 2] }, { id: 's-deny', label: 'antigravity' }));
  assert.equal(res.ok, false);
  assert.equal(res.denied_by_user, true);
  assert.equal(state.removedBatches.length, 0);
  assert.deepEqual([...state.tabs.keys()], [1, 2]);
});

test('close_tab refuses blocked and read-only sites atomically without closing any tabs or leaking blocked titles', async () => {
  resetState({
    tabs: [
      { id: 1, title: 'Local Dev', url: 'http://localhost:3000/' },
      { id: 2, title: 'Secret Bank Account', url: 'https://bank.example/balances' },
      { id: 3, title: 'Docs', url: 'https://docs.example/page' },
    ],
    siteRules: {
      mcpDefault: 'ask',
      rules: [
        { site: 'bank.example', mode: 'block' },
        { site: 'docs.example', mode: 'read_only' },
      ],
    },
  });

  const blocked = parseUntrusted(await executeTool('close_tab', { tab_ids: [1, 2] }, { id: 's-pol', label: 'antigravity' }));
  assert.equal(blocked.ok, false);
  assert.equal(blocked.blocked_by_user_rule, 'block');
  assert.doesNotMatch(blocked.error, /Secret Bank Account/);
  assert.equal(state.removedBatches.length, 0);
  assert.equal(state.approvals.length, 0);

  const ro = parseUntrusted(await executeTool('close_tab', { tab_ids: [1, 3] }, { id: 's-pol', label: 'antigravity' }));
  assert.equal(ro.ok, false);
  assert.equal(ro.blocked_by_user_rule, 'read_only');
  assert.equal(state.removedBatches.length, 0);
  assert.equal(state.approvals.length, 0);
});

test('close_tab validates tab_ids and tab_id inputs', async () => {
  resetState({ tabs: [{ id: 1, title: 'Local', url: 'http://localhost:3000/' }] });
  const empty = parseUntrusted(await executeTool('close_tab', { tab_ids: [] }, { id: 's-val', label: 'antigravity' }));
  assert.equal(empty.ok, false);
  assert.match(empty.error, /non-empty array/);

  const badEntry = parseUntrusted(await executeTool('close_tab', { tab_ids: ['1'] }, { id: 's-val', label: 'antigravity' }));
  assert.equal(badEntry.ok, false);
  assert.match(badEntry.error, /integer/);
});

test('POLICY_CHECK inspects every tab in close_tab for side panel rules', async () => {
  resetState({
    tabs: [
      { id: 1, title: 'Allowed', url: 'https://example.com/' },
      { id: 2, title: 'Ask Site', url: 'https://mail.example/' },
    ],
    siteRules: {
      mcpDefault: 'ask',
      rules: [{ site: 'mail.example', mode: 'ask' }],
    },
  });
  const res = await sendBg({
    target: 'TABSOCKET_BG',
    type: 'POLICY_CHECK',
    name: 'close_tab',
    args: { tab_ids: [1, 2] },
  });
  assert.equal(res.ok, true);
  assert.equal(res.verdict.action, 'prompt');
  assert.equal(res.verdict.host, 'mail.example');
  assert.equal(res.verdict.every, true);
});

test('switch_tab activates named privacy glow, LIVE badge, and GET_LIVE_STATUS; STOP_ALL_AGENTS clears it', async () => {
  resetState({
    tabs: [
      { id: 50, title: 'Local Dashboard', url: 'http://localhost:3000/dash', active: true, groupId: 9 },
    ],
    groups: [9],
    sessions: {
      's-live': { id: 's-live', label: 'antigravity', groupId: 9, tabId: 50, approvedHosts: [], adoptedTabs: [], lastUsed: Date.now() },
    },
  });

  const switched = parseUntrusted(await executeTool('switch_tab', { tab_id: 50 }, { id: 's-live', label: 'antigravity' }));
  assert.equal(switched.ok, true);
  assert.equal(state.badgeText, 'LIVE');

  const activeMsg = state.contentMsgs.find((m) => m.msg?.type === 'AGENT_ACTIVE');
  assert.ok(activeMsg, 'AGENT_ACTIVE should be sent to content script');
  assert.equal(activeMsg.msg.payload.label, 'AI active · antigravity');

  const live = await sendBg({ target: 'TABSOCKET_BG', type: 'GET_LIVE_STATUS' });
  assert.equal(live.ok, true);
  assert.equal(live.status.activeTab.isLive, true);
  assert.equal(live.status.activeTab.inUseBy, 'AI active · antigravity');
  assert.equal(live.status.liveTabs.length, 1);

  const stopped = await sendBg({ target: 'TABSOCKET_BG', type: 'STOP_ALL_AGENTS' }, { id: 'ext-id' });
  assert.equal(stopped.ok, true);
  assert.equal(stopped.stopped, 1);
  assert.equal(state.badgeText, '');

  const afterStop = await sendBg({ target: 'TABSOCKET_BG', type: 'GET_LIVE_STATUS' });
  assert.equal(afterStop.status.activeTab.isLive, false);
  assert.equal(afterStop.status.liveTabs.length, 0);
});

test('ATTACH_ACTIVE_TAB glows the active tab in ready mode, avoids redundant prompts on ask sites, caches injection, and DETACH clears it', async () => {
  resetState({
    tabs: [
      { id: 77, title: 'LinkedIn Feed', url: 'https://www.linkedin.com/feed/', active: true },
      { id: 78, title: 'Blocked Bank', url: 'https://bank.example/', active: false },
    ],
    siteRules: {
      mcpDefault: 'ask',
      rules: [{ site: 'bank.example', mode: 'block' }],
    },
  });

  // Blocked site refuses auto-attach
  const blockedAttach = await sendBg({ target: 'TABSOCKET_BG', type: 'ATTACH_ACTIVE_TAB', tabId: 78, manual: false }, { id: 'ext-id' });
  assert.equal(blockedAttach.ok, false);
  assert.equal(blockedAttach.reason, 'block');

  // Normal ask site auto-attaches with ready glow
  const attached = await sendBg({ target: 'TABSOCKET_BG', type: 'ATTACH_ACTIVE_TAB', tabId: 77, manual: false }, { id: 'ext-id' });
  assert.equal(attached.ok, true);
  const readyMsg = state.contentMsgs.find((m) => m.msg?.type === 'AGENT_ACTIVE' && m.msg.payload?.mode === 'ready');
  assert.ok(readyMsg, 'ready glow should be sent on attach');
  assert.equal(state.injectCalls, 1);

  // list_tabs exposes the attached tab as working_tab & attached_tab
  const listed = parseUntrusted(await executeTool('list_tabs', {}, { id: 's-attach', label: 'cli' }));
  assert.equal(listed.ok, true);
  assert.equal(listed.working_tab_id, 77);
  assert.equal(listed.tabs[0].tab_id, 77);
  assert.equal(listed.tabs[0].attached_tab, true);

  // Acting on the attached tab does NOT trigger a redundant Chrome approval prompt, and reuses cached content script
  const switched = parseUntrusted(await executeTool('switch_tab', { tab_id: 77 }, { id: 's-attach', label: 'cli' }));
  assert.equal(switched.ok, true);
  assert.equal(state.approvals.length, 0);
  assert.equal(state.injectCalls, 1, 'cached content script should not re-inject on same tab');

  // Detach turns off ready/attached state cleanly
  await sendBg({ target: 'TABSOCKET_BG', type: 'STOP_ALL_AGENTS' }, { id: 'ext-id' });
  const statusAfter = await sendBg({ target: 'TABSOCKET_BG', type: 'GET_LIVE_STATUS' }, { id: 'ext-id' });
  assert.equal(statusAfter.status.attachedTabId, null);
  assert.equal(statusAfter.status.activeTab.isAttached, false);
});

test('user-created new tabs are never pulled into the AI tab group and are ungrouped if Chrome inherited it', async () => {
  // s1 from initial seed owns groupId 7. Wait past any actionWindow from earlier tests.
  resetState({
    tabs: [
      { id: 11, title: 'App 2', url: 'http://127.0.0.1:3000/b', groupId: 7, active: true },
      { id: 200, title: 'New Tab', url: 'chrome://newtab/', pendingUrl: 'chrome://newtab/', groupId: 7, openerTabId: 11 },
      { id: 201, title: 'User Link', url: 'https://example.com/', groupId: -1, openerTabId: 11 },
    ],
    groups: [7],
  });

  // Simulate user clicking '+' inside AI tab group (Chrome sets groupId=7 & openerTabId=11)
  await state.onTabCreated(state.tabs.get(200));
  assert.equal(state.groupedCalls.length, 0, 'user new tab must never be grouped by extension');
  assert.deepEqual(state.ungroupedCalls, [200], 'Chrome-inherited AI group must be ungrouped for user new tab');
  assert.equal(state.tabs.get(200).groupId, -1);

  // Simulate user opening a link manually while no AI action is active
  await state.onTabCreated(state.tabs.get(201));
  assert.equal(state.groupedCalls.length, 0, 'user-opened link outside AI action must never be grouped');
});

test('click_element and type_text resolve query in one turn and report ties cleanly', async () => {
  resetState({
    tabs: [{ id: 88, title: 'Local', url: 'http://127.0.0.1:3000/', active: true }],
  });
  state.findMatches = [
    { ref: 'ref_tst_1', role: 'link', name: 'Notifications', score: 12 },
    { ref: 'ref_tst_2', role: 'button', name: 'Notification settings', score: 4 },
  ];

  const clicked = parseUntrusted(
    await executeTool('click_element', { tab_id: 88, query: 'Notifications' }, { id: 's-q', label: 'cli' })
  );
  assert.equal(clicked.ok, true);
  assert.equal(clicked.clicked, 'ref_tst_1');

  // type_text prefers input controls over non-input matches
  state.findMatches = [
    { ref: 'ref_tst_3', role: 'button', name: 'Search', score: 12 },
    { ref: 'ref_tst_4', role: 'textbox', name: 'Search products', score: 7 },
  ];
  const typed = parseUntrusted(
    await executeTool('type_text', { tab_id: 88, query: 'Search', text: 'boots' }, { id: 's-q', label: 'cli' })
  );
  assert.equal(typed.ok, true);
  assert.equal(typed.target, 'ref_tst_4');
  assert.equal(typed.value_now, 'boots');

  // Ambiguous tie between two distinct controls returns candidates without clicking
  state.findMatches = [
    { ref: 'ref_tst_5', role: 'button', name: 'Delete Alpha', score: 7 },
    { ref: 'ref_tst_6', role: 'button', name: 'Delete Beta', score: 7 },
  ];
  const ambig = parseUntrusted(
    await executeTool('click_element', { tab_id: 88, query: 'Delete' }, { id: 's-q', label: 'cli' })
  );
  assert.equal(ambig.ok, false);
  assert.equal(ambig.ambiguous, true);
  assert.equal(ambig.candidates.length, 2);
});

test('side panel is per-tab: disabled globally, hides on other tabs, and toggles on the clicked tab', async () => {
  // Startup disabled global side panel and switched off openPanelOnActionClick
  assert.deepEqual(state.sidePanelBehavior.at(-1), { openPanelOnActionClick: false });
  assert.deepEqual(state.sidePanelOptions[0], { enabled: false });

  state.sidePanelOptions.length = 0;
  state.sidePanelOpens.length = 0;

  // Clicking icon on tab 42 enables and opens side panel ONLY on tab 42
  state.onActionClicked({ id: 42 });
  assert.deepEqual(state.sidePanelOptions, [{ tabId: 42, path: 'sidepanel/index.html', enabled: true }]);
  assert.deepEqual(state.sidePanelOpens, [{ tabId: 42 }]);

  // Switching to another tab (99) keeps side panel disabled on tab 99
  await state.onTabActivated({ tabId: 99 });
  assert.deepEqual(state.sidePanelOptions.at(-1), { tabId: 99, enabled: false });

  // Switching back to tab 42 does NOT disable tab 42's side panel
  const countBefore = state.sidePanelOptions.length;
  await state.onTabActivated({ tabId: 42 });
  assert.equal(state.sidePanelOptions.length, countBefore);

  // Clicking icon again on tab 42 toggles it off cleanly
  state.onActionClicked({ id: 42 });
  assert.deepEqual(state.sidePanelOptions.at(-1), { tabId: 42, enabled: false });
  assert.equal(state.sidePanelOpens.length, 1);
});

test('APPROVAL_POPOUT hides the in-page card, opens a popup window, and rejects non-approve senders', async () => {
  resetState({
    tabs: [
      { id: 70, title: 'LinkedIn', url: 'https://www.linkedin.com/in/me/', active: true },
    ],
    siteRules: { mcpDefault: 'ask', rules: [] },
    nextDecision: 'allow_session',
  });
  state.inlineApproval = true;
  try {
    const pendingCall = executeTool('click_element', { tab_id: 70, ref: 'ref_tst_1' }, { id: 's-pop', label: 'cli' });
    // Wait for APPROVAL_SHOW to reach the active tab
    for (let i = 0; i < 20 && !state.contentMsgs.some((m) => m.msg?.type === 'APPROVAL_SHOW'); i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    const showMsg = state.contentMsgs.find((m) => m.msg?.type === 'APPROVAL_SHOW');
    assert.ok(showMsg, 'in-page approval card should be shown');
    const approvalId = showMsg.msg.payload.id;

    // A content script or unknown sender cannot trigger popout
    const rejected = await sendBg(
      { target: 'TABSOCKET_BG', type: 'APPROVAL_POPOUT', id: approvalId },
      { id: 'ext-id', url: 'https://evil.example/' }
    );
    assert.equal(rejected.ok, false);

    // approve.html can pop out to a standalone window and hide the in-page card
    const popped = await sendBg({ target: 'TABSOCKET_BG', type: 'APPROVAL_POPOUT', id: approvalId });
    assert.equal(popped.ok, true);
    assert.ok(state.contentMsgs.some((m) => m.msg?.type === 'APPROVAL_HIDE' && m.msg.payload?.id === approvalId));
    assert.equal(state.approvals.length, 1);

    const res = parseUntrusted(await pendingCall);
    assert.equal(res.ok, true);
  } finally {
    state.inlineApproval = false;
  }
});

test('switch_tab groups an ungrouped tab into the TabSocket group, preserves user groups, and caches ref calls across SPA pushState', async () => {
  resetState({
    tabs: [
      { id: 301, title: 'Feed | LinkedIn', url: 'https://www.linkedin.com/feed/', active: true, groupId: -1 },
      { id: 302, title: 'User Grouped', url: 'https://example.com/', active: false, groupId: 777 },
    ],
    groups: [777],
    siteRules: { mcpDefault: 'allow', rules: [] },
  });
  const session = { id: 's-vis', label: 'antigravity' };

  // Switching to an ungrouped tab creates the purple TabSocket tab group and shows live pill with action
  const sw = parseUntrusted(await executeTool('switch_tab', { tab_id: 301, foreground: true }, session));
  assert.equal(sw.ok, true);
  assert.equal(state.groupedCalls.length, 1);
  assert.deepEqual(state.groupedCalls[0].tabIds, [301]);
  assert.equal(state.groupUpdates.at(-1)?.title, 'TabSocket · antigravity');
  assert.equal(state.groupUpdates.at(-1)?.color, 'purple');
  const liveMsg = state.contentMsgs.find((m) => m.tabId === 301 && m.msg?.type === 'AGENT_ACTIVE');
  assert.ok(liveMsg, 'AGENT_ACTIVE should be sent on switch_tab');

  // Ref-based actions reuse the injected content script without calling executeScript again
  const injectsAfterFirst = state.injectCalls;
  await executeTool('click_element', { tab_id: 301, ref: 'ref_tst_1' }, session);
  await executeTool('scroll_page', { tab_id: 301, ref: 'ref_tst_2' }, session);
  assert.equal(state.injectCalls, injectsAfterFirst, 'ref calls must use cached injection fast path');

  // SPA history.pushState (change.url without status=loading) must NOT invalidate the injection cache
  for (const fn of state.onTabUpdated) fn(301, { url: 'https://www.linkedin.com/jobs/' });
  await executeTool('click_element', { tab_id: 301, ref: 'ref_tst_3' }, session);
  assert.equal(state.injectCalls, injectsAfterFirst, 'SPA URL pushState must not trigger re-injection');

  // A real document reload re-shows AGENT_ACTIVE when status reaches complete
  state.contentMsgs.length = 0;
  for (const fn of state.onTabUpdated) fn(301, { status: 'loading', url: 'https://www.linkedin.com/jobs/view/1/' });
  for (const fn of state.onTabUpdated) fn(301, { status: 'complete' });
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(
    state.contentMsgs.some((m) => m.tabId === 301 && m.msg?.type === 'AGENT_ACTIVE'),
    'live tab must restore overlay after full navigation completes'
  );

  // Switching to a tab already inside a user-owned group must NOT steal it from that group
  state.groupedCalls.length = 0;
  await executeTool('switch_tab', { tab_id: 302 }, session);
  assert.equal(state.groupedCalls.length, 0, 'must not steal a tab from an existing user group');
  assert.equal(state.tabs.get(302).groupId, 777);
});

test('one-time Chrome access approval (allow_chrome) prompts once across sites and sessions while still honoring explicit site rules', async () => {
  resetState({
    tabs: [
      { id: 401, title: 'New Tab', url: 'http://localhost:3000/', active: true },
    ],
    siteRules: {
      mcpDefault: 'ask',
      rules: [
        { site: 'bank.example', mode: 'block' },
        { site: 'docs.example', mode: 'read_only' },
        { site: 'confirm.example', mode: 'ask' },
      ],
    },
    nextDecision: 'allow_chrome',
    allowCreateTabs: true,
  });

  // 1. First site (LinkedIn) asks once for Chrome access (scope: 'chrome')
  const linkedin = parseUntrusted(
    await executeTool('tabs_create', { url: 'https://www.linkedin.com', foreground: true }, { id: 's-one-1', label: 'antigravity' })
  );
  assert.equal(linkedin.ok, true);
  assert.equal(state.approvals.length, 1);
  assert.equal(state.approvals[0].scope, 'chrome');
  assert.equal(state.storage[SITE_RULES_KEY].mcpDefault, 'allow');

  // 2. Second site (Google Drive) in the SAME session runs immediately with NO second prompt
  const drive = parseUntrusted(
    await executeTool('tabs_create', { url: 'https://drive.google.com', foreground: true }, { id: 's-one-1', label: 'antigravity' })
  );
  assert.equal(drive.ok, true);
  assert.equal(state.approvals.length, 1, 'must not ask again on a second site');

  // 3. Another site from a NEW session also runs with NO prompt
  const github = parseUntrusted(
    await executeTool('tabs_create', { url: 'https://github.com', foreground: true }, { id: 's-one-2', label: 'claude' })
  );
  assert.equal(github.ok, true);
  assert.equal(state.approvals.length, 1, 'must not ask again in a new session once Chrome access is granted');

  // 4. Explicit block and read-only rules are STILL enforced
  const blocked = parseUntrusted(
    await executeTool('tabs_create', { url: 'https://bank.example/login' }, { id: 's-one-2', label: 'claude' })
  );
  assert.equal(blocked.ok, false);
  assert.equal(blocked.blocked_by_user_rule, 'block');

  const ro = parseUntrusted(
    await executeTool('tabs_create', { url: 'https://docs.example/page' }, { id: 's-one-2', label: 'claude' })
  );
  assert.equal(ro.ok, false);
  assert.equal(ro.blocked_by_user_rule, 'read_only');

  // 5. Explicit per-site "ask" rule still prompts per-site (scope: 'site')
  state.nextDecision = 'allow_session';
  const explicitAsk = parseUntrusted(
    await executeTool('tabs_create', { url: 'https://confirm.example/app' }, { id: 's-one-2', label: 'claude' })
  );
  assert.equal(explicitAsk.ok, true);
  assert.equal(state.approvals.length, 2);
  assert.equal(state.approvals[1].scope, 'site');
  assert.equal(state.approvals[1].host, 'confirm.example');
});

test('session-wide Chrome approval (allow_session_chrome) covers all default sites in that session and revokes immediately when policy changes', async () => {
  resetState({
    tabs: [{ id: 410, title: 'Local', url: 'http://localhost:3000/', active: true }],
    siteRules: { mcpDefault: 'ask', rules: [] },
    nextDecision: 'allow_session_chrome',
    allowCreateTabs: true,
  });

  // First site prompts once with scope: 'chrome'
  const r1 = parseUntrusted(
    await executeTool('tabs_create', { url: 'https://www.linkedin.com' }, { id: 's-sess-1', label: 'antigravity' })
  );
  assert.equal(r1.ok, true);
  assert.equal(state.approvals.length, 1);
  assert.equal(state.approvals[0].scope, 'chrome');
  assert.equal(state.storage[SITE_RULES_KEY].mcpDefault, 'ask', 'session-only grant must not change saved mcpDefault');

  // Second site in SAME session does not prompt again
  const r2 = parseUntrusted(
    await executeTool('tabs_create', { url: 'https://drive.google.com' }, { id: 's-sess-1', label: 'antigravity' })
  );
  assert.equal(r2.ok, true);
  assert.equal(state.approvals.length, 1);

  // Different session still prompts once
  const r3 = parseUntrusted(
    await executeTool('tabs_create', { url: 'https://github.com' }, { id: 's-sess-2', label: 'codex' })
  );
  assert.equal(r3.ok, true);
  assert.equal(state.approvals.length, 2);

  // Revoking via Settings (storage change to mcpDefault: 'ask') clears session.chromeApproved immediately
  await chrome.storage.local.set({ [SITE_RULES_KEY]: { mcpDefault: 'ask', rules: [] } });
  const r4 = parseUntrusted(
    await executeTool('tabs_create', { url: 'https://news.ycombinator.com' }, { id: 's-sess-1', label: 'antigravity' })
  );
  assert.equal(r4.ok, true);
  assert.equal(state.approvals.length, 3, 'revoking in Settings must re-require approval immediately');
});
