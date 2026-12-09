/**
 * Chrome DevTools Protocol helpers (chrome.debugger) for trusted input, background-safe
 * screenshots, JavaScript evaluation and console / network capture.
 *
 * Attaching shows Chrome's "TabSocket started debugging this browser" bar; we detach
 * after an idle period so the bar goes away when the agent stops working.
 */

const PROTOCOL_VERSION = '1.3';
const IDLE_DETACH_MS = 5 * 60 * 1000;
const MAX_CONSOLE = 500;
const MAX_NETWORK = 500;

const attached = new Map(); // tabId -> { lastUsed }
const attaching = new Map(); // tabId -> Promise
const consoleBuffers = new Map(); // tabId -> Array
const networkBuffers = new Map(); // tabId -> Map(requestId -> entry)
const inflight = new Map(); // tabId -> Map(requestId -> { type, started })
/** Request types that carry page data; images, fonts, media and pings do not hold up "settled". */
const DATA_REQUEST_TYPES = new Set(['Fetch', 'XHR', 'Document', 'Script']);

export function isCdpAvailable() {
  return typeof chrome !== 'undefined' && Boolean(chrome.debugger?.attach);
}

function pushBounded(arr, item, max) {
  arr.push(item);
  if (arr.length > max) arr.splice(0, arr.length - max);
}

function remoteObjectToText(obj) {
  if (!obj) return '';
  if (obj.type === 'string') return obj.value;
  if (obj.value !== undefined) {
    try {
      return typeof obj.value === 'object' ? JSON.stringify(obj.value) : String(obj.value);
    } catch {
      return String(obj.value);
    }
  }
  if (obj.preview?.properties) {
    const props = obj.preview.properties.map((p) => `${p.name}: ${p.value}`).join(', ');
    return obj.subtype === 'array' ? `[${props}]` : `{${props}}`;
  }
  return obj.description || obj.type || '';
}

function onEvent(source, method, params) {
  const tabId = source.tabId;
  if (tabId === undefined) return;

  if (method === 'Runtime.consoleAPICalled') {
    const buf = consoleBuffers.get(tabId) || [];
    consoleBuffers.set(tabId, buf);
    const frame = params.stackTrace?.callFrames?.[0];
    pushBounded(
      buf,
      {
        level: params.type === 'warning' ? 'warn' : params.type,
        text: (params.args || []).map(remoteObjectToText).join(' ').slice(0, 2000),
        source: frame ? `${frame.url}:${frame.lineNumber + 1}` : undefined,
        time: Math.round(params.timestamp || Date.now()),
      },
      MAX_CONSOLE
    );
  } else if (method === 'Runtime.exceptionThrown') {
    const buf = consoleBuffers.get(tabId) || [];
    consoleBuffers.set(tabId, buf);
    const d = params.exceptionDetails || {};
    pushBounded(
      buf,
      {
        level: 'exception',
        text: (d.exception?.description || d.text || 'Uncaught exception').slice(0, 2000),
        source: d.url ? `${d.url}:${(d.lineNumber || 0) + 1}` : undefined,
        time: Math.round(params.timestamp || Date.now()),
      },
      MAX_CONSOLE
    );
  } else if (method === 'Log.entryAdded') {
    const buf = consoleBuffers.get(tabId) || [];
    consoleBuffers.set(tabId, buf);
    const e = params.entry || {};
    pushBounded(
      buf,
      {
        level: e.level === 'warning' ? 'warn' : e.level,
        text: String(e.text || '').slice(0, 2000),
        source: e.url || e.source,
        time: Math.round(e.timestamp || Date.now()),
      },
      MAX_CONSOLE
    );
  } else if (method === 'Network.requestWillBeSent') {
    const map = networkBuffers.get(tabId) || new Map();
    networkBuffers.set(tabId, map);
    map.set(params.requestId, {
      method: params.request?.method,
      url: params.request?.url,
      type: params.type,
      status: null,
      time: Math.round((params.wallTime || Date.now() / 1000) * 1000),
    });
    if (map.size > MAX_NETWORK) {
      const firstKey = map.keys().next().value;
      map.delete(firstKey);
    }
    if (DATA_REQUEST_TYPES.has(params.type)) {
      const open = inflight.get(tabId) || new Map();
      inflight.set(tabId, open);
      open.set(params.requestId, { type: params.type, started: Date.now() });
    }
  } else if (method === 'Network.loadingFinished') {
    inflight.get(tabId)?.delete(params.requestId);
  } else if (method === 'Network.responseReceived') {
    const entry = networkBuffers.get(tabId)?.get(params.requestId);
    if (entry) {
      entry.status = params.response?.status;
      entry.mimeType = params.response?.mimeType;
    }
  } else if (method === 'Network.loadingFailed') {
    inflight.get(tabId)?.delete(params.requestId);
    const entry = networkBuffers.get(tabId)?.get(params.requestId);
    if (entry) {
      entry.failed = params.canceled ? 'canceled' : params.errorText || 'failed';
    }
  }
}

let listenersInstalled = false;
function installListeners() {
  if (listenersInstalled || !isCdpAvailable()) return;
  listenersInstalled = true;
  chrome.debugger.onEvent.addListener(onEvent);
  chrome.debugger.onDetach.addListener((source) => {
    if (source.tabId !== undefined) {
      attached.delete(source.tabId);
      inflight.delete(source.tabId);
    }
  });
  chrome.tabs?.onRemoved?.addListener((tabId) => {
    attached.delete(tabId);
    consoleBuffers.delete(tabId);
    networkBuffers.delete(tabId);
    inflight.delete(tabId);
  });
  setInterval(() => {
    const now = Date.now();
    for (const [tabId, info] of attached) {
      if (now - info.lastUsed > IDLE_DETACH_MS) {
        attached.delete(tabId);
        chrome.debugger.detach({ tabId }).catch(() => {});
      }
    }
  }, 60 * 1000);
}

export async function attach(tabId) {
  if (!isCdpAvailable()) throw new Error('chrome.debugger is not available.');
  installListeners();
  if (attached.has(tabId)) {
    attached.get(tabId).lastUsed = Date.now();
    return;
  }
  if (attaching.has(tabId)) return attaching.get(tabId);

  const p = (async () => {
    try {
      await chrome.debugger.attach({ tabId }, PROTOCOL_VERSION);
    } catch (err) {
      // Already attached by us in a previous service-worker life is fine.
      if (!/already attached/i.test(err?.message || '')) throw err;
    }
    attached.set(tabId, { lastUsed: Date.now() });
    const target = { tabId };
    await Promise.allSettled([
      chrome.debugger.sendCommand(target, 'Runtime.enable'),
      chrome.debugger.sendCommand(target, 'Log.enable'),
      chrome.debugger.sendCommand(target, 'Network.enable', { maxTotalBufferSize: 0 }),
      chrome.debugger.sendCommand(target, 'Page.enable'),
      // Pages in an unfocused agent window still behave as focused (focus events, caret, keyboard).
      chrome.debugger.sendCommand(target, 'Emulation.setFocusEmulationEnabled', { enabled: true }),
    ]);
  })();
  attaching.set(tabId, p);
  try {
    await p;
  } finally {
    attaching.delete(tabId);
  }
}

export async function send(tabId, method, params = {}) {
  await attach(tabId);
  attached.get(tabId).lastUsed = Date.now();
  return chrome.debugger.sendCommand({ tabId }, method, params);
}

export function detach(tabId) {
  if (!attached.has(tabId)) return;
  attached.delete(tabId);
  chrome.debugger.detach({ tabId }).catch(() => {});
}

export function detachAll() {
  for (const tabId of attached.keys()) {
    chrome.debugger.detach({ tabId }).catch(() => {});
  }
  attached.clear();
}

// ------------------------------------------------------------------ keyboard

const MODIFIER_BITS = { alt: 1, option: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, command: 4, super: 4, win: 4, shift: 8 };

const NAMED_KEYS = {
  enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  return: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
  space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  up: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  down: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  left: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  right: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  home: { key: 'Home', code: 'Home', keyCode: 36 },
  end: { key: 'End', code: 'End', keyCode: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  insert: { key: 'Insert', code: 'Insert', keyCode: 45 },
};
for (let i = 1; i <= 12; i += 1) {
  NAMED_KEYS[`f${i}`] = { key: `F${i}`, code: `F${i}`, keyCode: 111 + i };
}

const SHIFTED = { '!': '1', '@': '2', '#': '3', $: '4', '%': '5', '^': '6', '&': '7', '*': '8', '(': '9', ')': '0' };
const PUNCT_CODES = {
  '-': ['Minus', 189], '=': ['Equal', 187], '[': ['BracketLeft', 219], ']': ['BracketRight', 221],
  '\\': ['Backslash', 220], ';': ['Semicolon', 186], "'": ['Quote', 222], ',': ['Comma', 188],
  '.': ['Period', 190], '/': ['Slash', 191], '`': ['Backquote', 192],
};

/** Editing commands Chrome needs explicitly when shortcuts come through CDP. */
const EDIT_COMMANDS = { a: 'selectAll', c: 'copy', x: 'cut', v: 'paste', z: 'undo', y: 'redo' };

export function parseKeyChord(chord) {
  const parts = String(chord).split('+').filter((p) => p !== '');
  if (chord.endsWith('++')) parts.push('+');
  const keyName = parts.pop() ?? '';
  let modifiers = 0;
  for (const m of parts) {
    const bit = MODIFIER_BITS[m.toLowerCase()];
    if (bit === undefined) throw new Error(`Unknown modifier "${m}" in "${chord}".`);
    modifiers |= bit;
  }

  const lower = keyName.toLowerCase();
  let def = NAMED_KEYS[lower];
  if (!def) {
    if (keyName.length !== 1) throw new Error(`Unknown key "${keyName}".`);
    const ch = keyName;
    if (/[a-z]/i.test(ch)) {
      const upper = ch.toUpperCase();
      const isShift = (modifiers & 8) !== 0 || ch !== ch.toLowerCase();
      def = { key: isShift ? upper : ch.toLowerCase(), code: `Key${upper}`, keyCode: upper.charCodeAt(0) };
      def.text = def.key;
    } else if (/[0-9]/.test(ch)) {
      def = { key: ch, code: `Digit${ch}`, keyCode: ch.charCodeAt(0), text: ch };
    } else if (SHIFTED[ch]) {
      const d = SHIFTED[ch];
      def = { key: ch, code: `Digit${d}`, keyCode: d.charCodeAt(0), text: ch };
      modifiers |= 8;
    } else if (PUNCT_CODES[ch]) {
      const [code, keyCode] = PUNCT_CODES[ch];
      def = { key: ch, code, keyCode, text: ch };
    } else {
      def = { key: ch, code: '', keyCode: 0, text: ch };
    }
  }

  // Ctrl/Meta chords do not insert text.
  const text = modifiers & (2 | 4) ? undefined : def.text;
  const commands = [];
  if (modifiers & (2 | 4) && EDIT_COMMANDS[lower]) commands.push(EDIT_COMMANDS[lower]);
  return { ...def, text, modifiers, commands };
}

export async function pressKeys(tabId, sequence) {
  const chords = String(sequence).trim().split(/\s+/).filter(Boolean);
  if (!chords.length) throw new Error('No keys given.');
  const pressed = [];
  for (const chord of chords) {
    const k = parseKeyChord(chord);
    const base = {
      modifiers: k.modifiers,
      key: k.key,
      code: k.code,
      windowsVirtualKeyCode: k.keyCode,
      nativeVirtualKeyCode: k.keyCode,
    };
    await send(tabId, 'Input.dispatchKeyEvent', {
      ...base,
      type: k.text ? 'keyDown' : 'rawKeyDown',
      ...(k.text ? { text: k.text, unmodifiedText: k.text } : {}),
      ...(k.commands.length ? { commands: k.commands } : {}),
    });
    await send(tabId, 'Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
    pressed.push(chord);
  }
  return pressed;
}

export async function insertText(tabId, text) {
  await send(tabId, 'Input.insertText', { text: String(text) });
}

// ------------------------------------------------------------------ mouse

export function parseModifiers(str) {
  if (!str) return 0;
  let bits = 0;
  for (const m of String(str).split(/[+\s,]+/).filter(Boolean)) {
    const bit = MODIFIER_BITS[m.toLowerCase()];
    if (bit === undefined) throw new Error(`Unknown modifier "${m}".`);
    bits |= bit;
  }
  return bits;
}

export async function mouseMove(tabId, x, y, modifiers = 0) {
  await send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, modifiers, button: 'none' });
}

export async function click(tabId, x, y, { button = 'left', clickCount = 1, modifiers = 0 } = {}) {
  await mouseMove(tabId, x, y, modifiers);
  for (let i = 1; i <= clickCount; i += 1) {
    await send(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount: i, modifiers });
    await send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount: i, modifiers });
  }
}

export async function drag(tabId, from, to, modifiers = 0) {
  await mouseMove(tabId, from[0], from[1], modifiers);
  await send(tabId, 'Input.dispatchMouseEvent', {
    type: 'mousePressed', x: from[0], y: from[1], button: 'left', clickCount: 1, modifiers,
  });
  const steps = 12;
  for (let i = 1; i <= steps; i += 1) {
    const x = from[0] + ((to[0] - from[0]) * i) / steps;
    const y = from[1] + ((to[1] - from[1]) * i) / steps;
    await send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1, modifiers });
  }
  await send(tabId, 'Input.dispatchMouseEvent', {
    type: 'mouseReleased', x: to[0], y: to[1], button: 'left', clickCount: 1, modifiers,
  });
}

export async function wheel(tabId, x, y, deltaX, deltaY) {
  await send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX, deltaY });
}

// ------------------------------------------------------------------ page

export async function layoutMetrics(tabId) {
  const m = await send(tabId, 'Page.getLayoutMetrics');
  const vv = m.cssVisualViewport || m.visualViewport || {};
  return {
    width: vv.clientWidth,
    height: vv.clientHeight,
    pageX: vv.pageX || 0,
    pageY: vv.pageY || 0,
  };
}

export async function captureScreenshot(tabId, { clip, format = 'jpeg' } = {}) {
  const params = format === 'png' ? { format: 'png', captureBeyondViewport: false } : { format: 'jpeg', quality: 80, captureBeyondViewport: false };
  if (clip) params.clip = { ...clip, scale: 1 };
  const res = await send(tabId, 'Page.captureScreenshot', params);
  return res.data; // base64 jpeg
}

export async function evaluate(tabId, expression, { timeoutMs = 20000 } = {}) {
  const res = await send(tabId, 'Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
    timeout: timeoutMs,
    replMode: true,
  });
  if (res.exceptionDetails) {
    const d = res.exceptionDetails;
    throw new Error(d.exception?.description || d.text || 'Evaluation failed');
  }
  return res.result;
}

// ------------------------------------------------------------------ buffers

export function readConsole(tabId, { pattern, only_errors, limit, clear } = {}) {
  let entries = consoleBuffers.get(tabId) || [];
  if (only_errors) entries = entries.filter((e) => e.level === 'error' || e.level === 'exception');
  if (pattern) {
    const re = new RegExp(pattern, 'i');
    entries = entries.filter((e) => re.test(e.text));
  }
  const max = Math.max(1, Math.min(500, Number(limit) || 100));
  const out = entries.slice(-max);
  if (clear) consoleBuffers.set(tabId, []);
  return { capturing: attached.has(tabId), total: entries.length, messages: out };
}

/**
 * Data requests (fetch/XHR/document/script) this tab still has open, ignoring ones older
 * than maxAgeMs: long-polls, streams and beacons never finish and must not block forever.
 * Returns null when the tab's network is not being watched (CDP not attached).
 */
export function pendingDataRequests(tabId, { maxAgeMs = 5000 } = {}) {
  if (!attached.has(tabId)) return null;
  const open = inflight.get(tabId);
  if (!open) return 0;
  const cutoff = Date.now() - maxAgeMs;
  let n = 0;
  for (const [id, r] of open) {
    if (r.started < cutoff) open.delete(id);
    else n += 1;
  }
  return n;
}

export function readNetwork(tabId, { url_pattern, only_failed, limit, clear } = {}) {
  let entries = Array.from((networkBuffers.get(tabId) || new Map()).values());
  if (only_failed) entries = entries.filter((e) => e.failed || (e.status && e.status >= 400));
  if (url_pattern) {
    let re;
    try {
      re = new RegExp(url_pattern, 'i');
    } catch {
      re = null;
    }
    entries = entries.filter((e) => (re ? re.test(e.url) : e.url.includes(url_pattern)));
  }
  const max = Math.max(1, Math.min(500, Number(limit) || 100));
  const out = entries.slice(-max).map((e) => ({ ...e, url: e.url?.length > 300 ? `${e.url.slice(0, 300)}…` : e.url }));
  if (clear) networkBuffers.set(tabId, new Map());
  return { capturing: attached.has(tabId), total: entries.length, requests: out };
}
