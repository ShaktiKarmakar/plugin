#!/usr/bin/env node
/**
 * TabSocket MCP Server + Local Browser Tunnel Bridge
 *
 * Exposes the Chrome extension's browser tools over Model Context Protocol (MCP stdio)
 * so any MCP-compatible agent or CLI can drive the user's real, logged-in browser
 * through a token-authenticated localhost tunnel.
 *
 * Several CLIs can run at once: one process owns the port ("hub"); the others forward
 * their calls to it over POST /call. A newly started process asks an idle hub with the
 * same token to hand over (POST /handoff), so a client that restarts its server without
 * stopping the old one never leaves a stale hub on the port. If the hub exits, the next
 * call promotes a forwarding process to hub. Each MCP process is its own session, which
 * the extension maps to its own Chrome tab group.
 *
 * Usage:
 *   npx -y tabsocket-mcp@latest setup --token <your-token>
 *   npx -y tabsocket-mcp@latest doctor
 *   TABSOCKET_BRIDGE_TOKEN=your-secret node bridge/mcp-server.js
 */

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  BROWSER_TOOLS,
  MCP_INSTRUCTIONS,
  toolAnnotations,
} from '../src/tools/definitions.js';

const DEFAULT_PORT = Number(process.env.TABSOCKET_BRIDGE_PORT) || 41937;
const DEFAULT_HOST = '127.0.0.1';
const SERVER_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
})();
const MAX_BODY_BYTES = 25 * 1024 * 1024;
const MAX_PROGRESS_EXTENSION_MS = 150000;
export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function wsSendFrame(socket, opcode, payload = Buffer.alloc(0)) {
  if (!socket || socket.destroyed || !socket.writable) return false;
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const len = body.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  try {
    socket.write(Buffer.concat([header, body]));
    return true;
  } catch {
    return false;
  }
}

function wsSendJson(socket, obj) {
  return wsSendFrame(socket, 0x1, Buffer.from(JSON.stringify(obj), 'utf8'));
}

function wsClose(socket, code = 1000) {
  if (!socket || socket.destroyed) return;
  const buf = Buffer.alloc(2);
  buf.writeUInt16BE(code, 0);
  wsSendFrame(socket, 0x8, buf);
  try {
    socket.end();
  } catch {
    // ignore
  }
}

function attachWsReader(socket, { maxBytes = MAX_BODY_BYTES, onText, onPong, onClose, head = null } = {}) {
  let buf = Buffer.alloc(0);
  let fragments = null;
  let fragBytes = 0;
  let closed = false;
  const finish = () => {
    if (closed) return;
    closed = true;
    onClose?.();
  };

  function processChunk(chunk) {
    if (closed || !chunk?.length) return;
    buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
    while (buf.length >= 2) {
      const b0 = buf[0];
      const b1 = buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buf.length < 4) break;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) break;
        const big = buf.readBigUInt64BE(2);
        if (big > BigInt(maxBytes)) {
          wsClose(socket, 1009);
          finish();
          return;
        }
        len = Number(big);
        offset = 10;
      }
      if (len > maxBytes) {
        wsClose(socket, 1009);
        finish();
        return;
      }
      const total = offset + (masked ? 4 : 0) + len;
      if (buf.length < total) break;

      let payload;
      if (masked) {
        const mask = buf.subarray(offset, offset + 4);
        payload = Buffer.from(buf.subarray(offset + 4, total));
        for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i & 3];
      } else {
        payload = Buffer.from(buf.subarray(offset, total));
      }
      buf = buf.subarray(total);

      if (opcode === 0x8) {
        wsClose(socket, 1000);
        finish();
        return;
      }
      if (opcode === 0x9) {
        wsSendFrame(socket, 0xA, payload);
        continue;
      }
      if (opcode === 0xA) {
        onPong?.();
        continue;
      }
      if (opcode === 0x1) {
        if (fin) {
          onText?.(payload.toString('utf8'));
        } else {
          fragments = [payload];
          fragBytes = payload.length;
        }
      } else if (opcode === 0x0 && fragments) {
        fragBytes += payload.length;
        if (fragBytes > maxBytes) {
          wsClose(socket, 1009);
          finish();
          return;
        }
        fragments.push(payload);
        if (fin) {
          const text = Buffer.concat(fragments).toString('utf8');
          fragments = null;
          fragBytes = 0;
          onText?.(text);
        }
      }
    }
  }

  socket.on('data', processChunk);
  socket.on('close', finish);
  socket.on('error', finish);
  if (head?.length) processChunk(head);
}

export function createTunnelBridge({
  port = DEFAULT_PORT,
  host = DEFAULT_HOST,
  token = process.env.TABSOCKET_BRIDGE_TOKEN || crypto.randomBytes(16).toString('hex'),
  toolTimeoutMs = 60000,
  onHandoff = null,
} = {}) {
  const commandQueue = []; // { id, name, args, session?, target? } — target is a browser id
  const pendingCalls = new Map(); // id -> { resolve, reject, timer, name, startedAt }
  /** browserId -> { id, name, lastSeen, res, timer, ws, pingTimer }: one active transport per browser/profile. */
  const browsers = new Map();
  const sessionBrowser = new Map(); // MCP session id -> browser id it last used
  let lastExtensionHeartbeat = 0;
  const LIVE_MS = 35000;
  // An approval prompt may hold a call open; /progress extends it, up to this hard cap.
  const maxCallMs = toolTimeoutMs + MAX_PROGRESS_EXTENSION_MS;

  const isLive = (b) => Boolean(b) && (Boolean(b.ws && !b.ws.destroyed) || Date.now() - b.lastSeen < LIVE_MS);
  const liveBrowsers = () => [...browsers.values()].filter(isLive);

  function clearPoll(b) {
    if (b.timer) clearTimeout(b.timer);
    b.timer = null;
    b.res = null;
  }

  function clearWs(b) {
    if (b.pingTimer) clearInterval(b.pingTimer);
    b.pingTimer = null;
    b.ws = null;
  }

  function takeCommandFor(browserId) {
    const idx = commandQueue.findIndex((c) => !c.target || c.target === browserId);
    return idx >= 0 ? commandQueue.splice(idx, 1)[0] : null;
  }

  function flushNextCommand() {
    for (const b of browsers.values()) {
      if (b.ws && !b.ws.destroyed && b.ws.writable) {
        let cmd;
        while ((cmd = takeCommandFor(b.id))) {
          if (cmd.session?.id) sessionBrowser.set(cmd.session.id, b.id);
          if (!wsSendJson(b.ws, { type: 'command', command: cmd })) {
            commandQueue.unshift(cmd);
            break;
          }
        }
        continue;
      }
      if (!b.res) continue;
      const cmd = takeCommandFor(b.id);
      if (!cmd) continue;
      const res = b.res;
      clearPoll(b);
      if (cmd.session?.id) sessionBrowser.set(cmd.session.id, b.id);
      sendJson(res, 200, { ok: true, command: cmd });
    }
  }

  /** Which browser a call goes to: the session's own, then the preferred one, then the most recent. */
  function pickBrowser(session, preferred) {
    const sticky = browsers.get(sessionBrowser.get(session?.id));
    if (isLive(sticky)) return sticky.id;
    const live = liveBrowsers();
    if (preferred) {
      const want = String(preferred).toLowerCase();
      const match = live.find((b) => b.id.toLowerCase() === want || b.name.toLowerCase() === want);
      if (match) return match.id;
      if (live.length) {
        throw new Error(
          `Browser "${preferred}" is not connected. Connected: ${live.map((b) => b.name || b.id).join(', ')}.`
        );
      }
    }
    live.sort((a, b) => b.lastSeen - a.lastSeen);
    return live[0]?.id;
  }

  function armTimer(id) {
    const pending = pendingCalls.get(id);
    if (!pending) return false;
    clearTimeout(pending.timer);
    const left = Math.min(toolTimeoutMs, pending.startedAt + maxCallMs - Date.now());
    pending.timer = setTimeout(() => {
      pendingCalls.delete(id);
      const idx = commandQueue.findIndex((c) => c.id === id);
      if (idx >= 0) commandQueue.splice(idx, 1);
      pending.reject(
        new Error(
          Date.now() - lastExtensionHeartbeat < LIVE_MS
            ? `The browser did not finish "${pending.name}" within ${Math.round((Date.now() - pending.startedAt) / 1000)}s.`
            : `TabSocket Chrome extension is not connected. Open the extension Settings, enable "CLI / MCP Tunnel" with URL http://127.0.0.1:${port} and the same token as TABSOCKET_BRIDGE_TOKEN, then retry.`
        )
      );
    }, Math.max(0, left));
    return true;
  }

  function isAuthorized(req) {
    const headerToken = req.headers['x-tabsocket-token'];
    if (typeof headerToken !== 'string') return false;
    return safeEqual(headerToken, token);
  }

  function readJsonBody(req) {
    return new Promise((resolve, reject) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
        if (body.length > MAX_BODY_BYTES) {
          const err = new Error('Payload too large');
          err.tooLarge = true;
          reject(err);
          req.resume(); // drain so the 413 reaches the sender
        }
      });
      req.on('end', () => {
        try {
          resolve(body ? JSON.parse(body) : {});
        } catch (err) {
          reject(err);
        }
      });
      req.on('error', reject);
    });
  }

  function sendJson(res, status, data) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  }

  async function handleHttpRequest(req, res) {
    // Only the extension (chrome-extension:// origin, no CORS needed for host-permitted
    // fetches) and local processes talk to us; never reflect arbitrary web origins.
    const origin = req.headers.origin;
    if (typeof origin === 'string' && origin.startsWith('chrome-extension://')) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-TabSocket-Token');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url || '/', `http://${host}:${port}`);

    if (url.pathname === '/health' && req.method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        service: 'tabsocket-mcp',
        version: SERVER_VERSION,
        ws: true,
        connected: liveBrowsers().length > 0 || Date.now() - lastExtensionHeartbeat < LIVE_MS,
      });
      return;
    }

    if (!isAuthorized(req)) {
      sendJson(res, 401, { ok: false, error: 'Unauthorized: invalid X-TabSocket-Token' });
      return;
    }

    // Authorised status for `doctor` and for forwarders: who is connected, what is running.
    if (url.pathname === '/status' && req.method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        browsers: liveBrowsers().map((b) => ({ id: b.id, name: b.name, last_seen_ms: Date.now() - b.lastSeen })),
        pending_calls: pendingCalls.size,
      });
      return;
    }

    // Extension long-polls for the next browser command (one waiting poll per browser profile)
    if (url.pathname === '/poll' && req.method === 'GET') {
      lastExtensionHeartbeat = Date.now();
      // Sent as query parameters, so an extension can talk to an older bridge that ignores them.
      const browserId = String(url.searchParams.get('browser') || 'default').slice(0, 64);
      const name = String(url.searchParams.get('name') || '');
      let b = browsers.get(browserId);
      if (!b) {
        b = { id: browserId, name: '', lastSeen: 0, res: null, timer: null };
        browsers.set(browserId, b);
      }
      b.lastSeen = Date.now();
      b.name = name.slice(0, 48) || b.name || browserId;

      const ready = takeCommandFor(browserId);
      if (ready) {
        if (ready.session?.id) sessionBrowser.set(ready.session.id, browserId);
        sendJson(res, 200, { ok: true, command: ready });
        return;
      }

      // A second poll from the same browser replaces its first one.
      if (b.res) {
        const old = b.res;
        clearPoll(b);
        try {
          sendJson(old, 200, { ok: true, command: null });
        } catch {
          // ignore
        }
      }

      b.res = res;
      b.timer = setTimeout(() => {
        if (b.res === res) {
          clearPoll(b);
          sendJson(res, 200, { ok: true, command: null });
        }
      }, 25000);

      req.on?.('close', () => {
        if (b.res === res) clearPoll(b);
      });
      return;
    }

    // Extension says a call is still alive (waiting for the user to approve): extend its timer.
    if (url.pathname === '/progress' && req.method === 'POST') {
      lastExtensionHeartbeat = Date.now();
      try {
        const payload = req.parsedBody ?? (await readJsonBody(req));
        sendJson(res, 200, { ok: true, alive: armTimer(payload.id) });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message });
      }
      return;
    }

    // Extension posts tool execution result back
    if (url.pathname === '/result' && req.method === 'POST') {
      lastExtensionHeartbeat = Date.now();
      try {
        const payload = req.parsedBody ?? (await readJsonBody(req));
        const pending = pendingCalls.get(payload.id);
        if (pending) {
          clearTimeout(pending.timer);
          pendingCalls.delete(payload.id);
          if (payload.ok) pending.resolve(payload.result);
          else pending.reject(new Error(payload.error || 'Browser tool failed'));
        }
        sendJson(res, 200, { ok: true, delivered: Boolean(pending) });
      } catch (err) {
        sendJson(res, err.tooLarge ? 413 : 400, { ok: false, error: err.message });
      }
      return;
    }

    // A newer MCP process asks to own the port. MCP clients that reconnect
    // can leave the old process running, so the newest one wins.
    // Only hand over when idle, so no in-flight browser call is lost.
    if (url.pathname === '/handoff' && req.method === 'POST') {
      if (!onHandoff) {
        sendJson(res, 409, { ok: false, error: 'This hub does not hand over' });
        return;
      }
      if (pendingCalls.size > 0 || commandQueue.length > 0) {
        sendJson(res, 409, { ok: false, busy: true, error: 'Hub is busy' });
        return;
      }
      sendJson(res, 200, { ok: true });
      setImmediate(() => onHandoff());
      return;
    }

    // Another MCP process (second CLI) forwards a tool call through this hub
    if (url.pathname === '/call' && req.method === 'POST') {
      try {
        const body = req.parsedBody ?? (await readJsonBody(req));
        const result = await dispatchToBrowser(body.name, body.args || {}, body.session || null, body.browser || null);
        sendJson(res, 200, { ok: true, result });
      } catch (err) {
        sendJson(res, 200, { ok: false, error: err?.message || String(err) });
      }
      return;
    }

    sendJson(res, 404, { ok: false, error: 'Not found' });
  }

  const server = http.createServer(handleHttpRequest);

  // Persistent local WebSocket tunnel (GET /ws) with first-message token auth for <2ms dispatch.
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const key = req.headers['sec-websocket-key'];
    if (url.pathname !== '/ws' || typeof key !== 'string' || !key) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    socket.setNoDelay?.(true);
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );

    let authedBrowser = null;
    const authTimer = setTimeout(() => {
      if (!authedBrowser) wsClose(socket, 4401);
    }, 5000);
    authTimer.unref?.();

    const onClose = () => {
      clearTimeout(authTimer);
      if (authedBrowser && authedBrowser.ws === socket) {
        clearWs(authedBrowser);
      }
    };

    attachWsReader(socket, {
      maxBytes: MAX_BODY_BYTES,
      head,
      onClose,
      onPong: () => {
        if (authedBrowser) {
          authedBrowser.lastSeen = Date.now();
          lastExtensionHeartbeat = Date.now();
        }
      },
      onText: (text) => {
        let msg;
        try {
          msg = JSON.parse(text);
        } catch {
          return;
        }
        if (!authedBrowser) {
          if (msg?.type !== 'auth' || typeof msg.token !== 'string' || !safeEqual(msg.token, token)) {
            wsClose(socket, 4401);
            return;
          }
          clearTimeout(authTimer);
          const browserId = String(msg.browser || 'default').slice(0, 64);
          const browserName = String(msg.name || (browserId === 'default' ? 'Chrome' : browserId)).slice(0, 64);
          let b = browsers.get(browserId);
          if (!b) {
            b = { id: browserId, name: browserName, lastSeen: 0, res: null, timer: null, ws: null, pingTimer: null };
            browsers.set(browserId, b);
          } else {
            b.name = browserName;
            if (b.res) {
              const oldRes = b.res;
              clearPoll(b);
              try {
                sendJson(oldRes, 200, { ok: true, command: null });
              } catch {
                // ignore
              }
            }
            if (b.ws && b.ws !== socket) {
              const oldWs = b.ws;
              clearWs(b);
              wsClose(oldWs, 1000);
            }
          }
          b.ws = socket;
          b.lastSeen = Date.now();
          lastExtensionHeartbeat = Date.now();
          b.pingTimer = setInterval(() => {
            if (!b.ws || b.ws.destroyed) return;
            wsSendFrame(b.ws, 0x9);
          }, 20000);
          b.pingTimer.unref?.();
          authedBrowser = b;
          wsSendJson(socket, { type: 'ready', version: SERVER_VERSION });
          flushNextCommand();
          return;
        }

        authedBrowser.lastSeen = Date.now();
        lastExtensionHeartbeat = Date.now();

        if (msg?.type === 'ping') {
          wsSendJson(socket, { type: 'pong' });
          return;
        }
        if (msg?.type === 'progress') {
          const alive = armTimer(msg.id);
          wsSendJson(socket, { type: 'progress_ack', id: msg.id, alive });
          return;
        }
        if (msg?.type === 'result') {
          const pending = pendingCalls.get(msg.id);
          if (pending) {
            clearTimeout(pending.timer);
            pendingCalls.delete(msg.id);
            if (msg.ok) pending.resolve(msg.result);
            else pending.reject(new Error(msg.error || 'Browser tool failed'));
          }
        }
      },
    });
  });

  function dispatchToBrowser(name, args = {}, session = null, preferredBrowser = null) {
    return new Promise((resolve, reject) => {
      let target;
      try {
        target = pickBrowser(session, preferredBrowser);
      } catch (err) {
        reject(err);
        return;
      }
      const id = `cmd_${crypto.randomUUID()}`;
      pendingCalls.set(id, { resolve, reject, timer: null, name, startedAt: Date.now() });
      armTimer(id);
      commandQueue.push({ id, name, args, ...(session ? { session } : {}), ...(target ? { target } : {}) });
      flushNextCommand();
    });
  }

  return {
    token,
    server,
    handleHttpRequest,
    dispatchToBrowser,
    isExtensionConnected: () => liveBrowsers().length > 0 || Date.now() - lastExtensionHeartbeat < LIVE_MS,
    listBrowsers: () => liveBrowsers().map((b) => ({ id: b.id, name: b.name })),
    start() {
      return new Promise((resolve, reject) => {
        const onError = (err) => {
          server.off('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          server.off('error', onError);
          const addr = server.address();
          resolve({ host, port: addr.port, token });
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, host);
      });
    },
    stop() {
      for (const [, pending] of pendingCalls) {
        clearTimeout(pending.timer);
        pending.reject(new Error('Bridge shutting down'));
      }
      pendingCalls.clear();
      for (const b of browsers.values()) {
        const res = b.res;
        clearPoll(b);
        if (res) {
          try {
            sendJson(res, 200, { ok: true, command: null });
          } catch {
            // ignore
          }
        }
        const ws = b.ws;
        clearWs(b);
        if (ws) wsClose(ws, 1001);
      }
      if (!server.listening) return Promise.resolve();
      const closed = new Promise((resolve) => server.close(() => resolve()));
      // Drop keep-alive sockets now: otherwise Chrome keeps polling this process
      // over its open connection and server.close() never finishes.
      server.closeAllConnections?.();
      return closed;
    },
  };
}

export const MISSING_TOKEN_MESSAGE =
  'TABSOCKET_BRIDGE_TOKEN is not set. Open the TabSocket extension Settings, enable "CLI / MCP Tunnel", ' +
  'and copy the MCP config from there: it carries the pairing token for this browser.';

/**
 * Hub-or-forwarder runtime: owns the tunnel port if free, otherwise forwards calls to the
 * process that does, and takes over the port if that process goes away.
 */
export function createBridgeRuntime({
  port = DEFAULT_PORT,
  host = DEFAULT_HOST,
  token = process.env.TABSOCKET_BRIDGE_TOKEN,
  browser = process.env.TABSOCKET_BROWSER || null,
  toolTimeoutMs = 60000,
  log = () => {},
} = {}) {
  if (!token) throw new Error(MISSING_TOKEN_MESSAGE);
  let bridge = null; // set when this process is the hub
  let starting = null;

  // A newer process asked for the port: stop listening and forward from now on.
  async function stepDown() {
    const old = bridge;
    if (!old) return;
    bridge = null;
    await old.stop();
    log('Handed the hub to a newer TabSocket process; forwarding calls to it.');
  }

  async function becomeHub({ quiet = false } = {}) {
    if (bridge) return true;
    if (starting) return starting;
    starting = (async () => {
      const candidate = createTunnelBridge({ port, host, token, toolTimeoutMs, onHandoff: stepDown });
      try {
        await candidate.start();
        bridge = candidate;
        log(`Hub listening on http://${host}:${port}`);
        return true;
      } catch (err) {
        if (err?.code !== 'EADDRINUSE') throw err;
        if (!quiet) log(`Port ${port} in use; forwarding calls to the existing TabSocket hub.`);
        return false;
      } finally {
        starting = null;
      }
    })();
    return starting;
  }

  // Ask the current hub (same token) to hand over the port, then claim it.
  async function takeOver() {
    try {
      const res = await fetch(`http://${host}:${port}/handoff`, {
        method: 'POST',
        headers: { 'X-TabSocket-Token': token },
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) return false; // busy, older version without /handoff, or different token
    } catch {
      return false;
    }
    for (let i = 0; i < 30; i++) {
      if (await becomeHub({ quiet: true })) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  }

  async function start() {
    if (await becomeHub({ quiet: true })) return true;
    if (await takeOver()) {
      log(`Took over http://${host}:${port} from an older TabSocket process.`);
      return true;
    }
    log(`Port ${port} in use; forwarding calls to the existing TabSocket hub.`);
    return false;
  }

  async function forward(name, args, session) {
    const res = await fetch(`http://${host}:${port}/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-TabSocket-Token': token },
      body: JSON.stringify({ name, args, session, browser }),
      signal: AbortSignal.timeout(toolTimeoutMs + MAX_PROGRESS_EXTENSION_MS + 5000),
    });
    if (res.status === 401) {
      throw new Error(`Another process owns port ${port} with a different TABSOCKET_BRIDGE_TOKEN. Use the same token for every CLI.`);
    }
    if (res.status === 404) {
      throw new Error(`Port ${port} is used by a different program. Set TABSOCKET_BRIDGE_PORT to a free port (and the same in the extension).`);
    }
    const body = await res.json();
    if (!body.ok) throw new Error(body.error || 'Browser tool failed');
    return body.result;
  }

  async function dispatch(name, args, session) {
    if (bridge) return bridge.dispatchToBrowser(name, args, session, browser);
    try {
      return await forward(name, args, session);
    } catch (err) {
      const refused = err?.cause?.code === 'ECONNREFUSED' || /ECONNREFUSED|fetch failed/i.test(String(err?.message));
      if (!refused) throw err;
      // Hub went away: take over the port and retry locally.
      if (await becomeHub()) return bridge.dispatchToBrowser(name, args, session, browser);
      return forward(name, args, session);
    }
  }

  return {
    start,
    dispatch,
    isHub: () => Boolean(bridge),
    stop: async () => {
      if (bridge) await bridge.stop();
      bridge = null;
    },
  };
}

// ------------------------------------------------------------------ local files

const SAVE_EXTENSIONS = {
  image: ['.png', '.jpg', '.jpeg'],
  pdf: ['.pdf'],
};

/**
 * Resolve a model-supplied path safely: it must stay inside the agent's working directory
 * (or TABSOCKET_FILES_DIR), must not pass through hidden folders (.ssh, .git, .env…), and for
 * saving must carry an expected extension. Guards against prompt-injected requests such as
 * "upload ~/.ssh/id_rsa" or "save the screenshot to ~/.zshrc".
 */
export function resolveSafePath(p, { cwd = process.cwd(), extraRoot = process.env.TABSOCKET_FILES_DIR, extensions, mustExist = false } = {}) {
  if (typeof p !== 'string' || !p.trim()) throw new Error('A file path is required.');
  const roots = [cwd, extraRoot].filter(Boolean).map((r) => path.resolve(r));
  const abs = path.resolve(cwd, p.trim());
  const within = (target) =>
    roots.some((root) => target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep));
  if (!within(abs)) {
    throw new Error(`Path "${p}" is outside the agent's working directory${extraRoot ? ' and TABSOCKET_FILES_DIR' : ''}. Use a relative path, or set TABSOCKET_FILES_DIR.`);
  }
  const rel = path.relative(roots.find((r) => abs === r || abs.startsWith(r + path.sep)) || cwd, abs);
  if (rel.split(path.sep).some((seg) => seg.startsWith('.') && seg !== '.' && seg !== '..')) {
    throw new Error(`Path "${p}" goes through a hidden file or folder, which TabSocket refuses for safety.`);
  }
  if (extensions && !extensions.includes(path.extname(abs).toLowerCase())) {
    throw new Error(`Path "${p}" must end in ${extensions.join(', ')}.`);
  }
  if (mustExist) {
    let real;
    try {
      real = fs.realpathSync(abs);
    } catch {
      throw new Error(`File not found: ${p}`);
    }
    const realRoots = roots.map((r) => {
      try {
        return fs.realpathSync(r);
      } catch {
        return r;
      }
    });
    const realWithin = realRoots.some((root) => real === root || real.startsWith(root + path.sep));
    if (!realWithin) throw new Error(`Path "${p}" links outside the working directory.`);
    if (!fs.statSync(real).isFile()) throw new Error(`Not a file: ${p}`);
    return real;
  }
  return abs;
}

function writeFileSafe(abs, base64) {
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, Buffer.from(base64, 'base64'));
  return fs.statSync(abs).size;
}

/** Validate/rewrite file arguments before a call leaves this process. */
function prepareFileArgs(toolName, args, cwd) {
  const out = { ...args };
  let saveTarget = null;
  if (toolName === 'file_upload') {
    const paths = Array.isArray(args.paths) ? args.paths : [];
    if (!paths.length) throw new Error('paths is required.');
    out.paths = paths.map((p) => resolveSafePath(String(p), { cwd, mustExist: true }));
  }
  if (toolName === 'save_pdf') {
    const name = args.save_to || `page-${new Date().toISOString().replace(/[:.]/g, '-')}.pdf`;
    saveTarget = resolveSafePath(name, { cwd, extensions: SAVE_EXTENSIONS.pdf });
    out.save_to = saveTarget;
  } else if ((toolName === 'screenshot' || (toolName === 'computer' && args.action === 'screenshot')) && args.save_to) {
    saveTarget = resolveSafePath(args.save_to, { cwd, extensions: SAVE_EXTENSIONS.image });
    out.save_to = saveTarget;
  }
  if (toolName === 'record_stop' || toolName === 'run_flow') {
    const flowFile = flowPath(args.name, cwd);
    if (toolName === 'record_stop') return { args: { variables: args.variables }, saveTarget: null, flowFile };
    let flow;
    try {
      flow = JSON.parse(fs.readFileSync(resolveSafePath(flowFile, { cwd, mustExist: true }), 'utf8'));
    } catch {
      const known = listFlows(cwd);
      throw new Error(`No flow named "${args.name}" in ${FLOW_DIR}/.${known.length ? ` Saved flows: ${known.join(', ')}.` : ' Nothing has been recorded here yet.'}`);
    }
    return { args: { flow, vars: args.vars, from_step: args.from_step }, saveTarget: null };
  }
  return { args: out, saveTarget };
}

const FLOW_DIR = 'tabsocket-flows';

function flowPath(name, cwd) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,60}$/.test(name)) {
    throw new Error('A flow name is required: letters, digits, - and _ (for example "weekly-export").');
  }
  return resolveSafePath(path.join(FLOW_DIR, `${name}.json`), { cwd });
}

function listFlows(cwd) {
  try {
    return fs.readdirSync(path.join(cwd, FLOW_DIR)).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).sort();
  } catch {
    return [];
  }
}

/** record_stop: the extension returns the flow; it is written here and summarised for the agent. */
function saveRecordedFlow(result, flowFile) {
  let data;
  try {
    data = JSON.parse(String(result?.content || '').replace(/^<untrusted_webpage_content>\s*/, '').replace(/\s*<\/untrusted_webpage_content>$/, ''));
  } catch {
    return result;
  }
  if (!data?.ok || !data.flow) return result;
  fs.mkdirSync(path.dirname(flowFile), { recursive: true });
  fs.writeFileSync(flowFile, `${JSON.stringify(data.flow, null, 2)}\n`);
  const summary = {
    ok: true,
    saved_to: flowFile,
    steps: data.flow.steps.map((s, i) => `${i + 1}. ${s.name}${s.locator ? ` ${s.locator.role}${s.locator.name ? ` "${s.locator.name}"` : ''}` : s.args?.url ? ` ${s.args.url}` : s.args?.action ? ` ${s.args.action}` : ''}${s.fragile ? ' (uses coordinates)' : ''}`),
    variables: data.flow.variables,
    ...(data.warning ? { warning: data.warning } : {}),
    note: 'Replay with run_flow. The file is plain JSON and can be edited or committed.',
  };
  return { ...result, content: `<untrusted_webpage_content>\n${JSON.stringify(summary, null, 2).replace(/<(?=\/?\s*untrusted_webpage_content)/gi, '\\u003c')}\n</untrusted_webpage_content>` };
}

function negotiateProtocol(requested) {
  return SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : SUPPORTED_PROTOCOL_VERSIONS[0];
}

function looksLikeFailure(text) {
  if (typeof text !== 'string') return false;
  // Results that carry page text arrive inside the untrusted-content wrapper.
  const trimmed = text
    .trim()
    .replace(/^<untrusted_webpage_content>\s*/, '')
    .replace(/\s*<\/untrusted_webpage_content>$/, '');
  if (!trimmed.startsWith('{')) return false;
  try {
    return JSON.parse(trimmed)?.ok === false;
  } catch {
    return false;
  }
}

/**
 * Creates an MCP JSON-RPC handler bound to one session (one CLI process).
 * `dispatchToBrowser(name, args, session)` delivers a tool call to the extension.
 */
export function createMcpHandler(dispatchToBrowser, { sessionId = crypto.randomUUID(), cwd = process.cwd() } = {}) {
  const session = { id: sessionId, label: 'Agent' };

  async function handle(msg) {
    const { id, method, params } = msg;

    if (method === 'initialize') {
      const client = params?.clientInfo?.name;
      if (client) session.label = String(client).replace(/[^\w .-]/g, '').slice(0, 24) || 'Agent';
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: negotiateProtocol(params?.protocolVersion),
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'tabsocket-mcp', title: 'TabSocket', version: SERVER_VERSION },
          instructions: MCP_INSTRUCTIONS,
        },
      };
    }

    if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };

    if (typeof method === 'string' && method.startsWith('notifications/')) return null;

    if (method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: BROWSER_TOOLS.map((tool) => ({
            name: `browser_${tool.name}`,
            title: toolAnnotations(tool).title,
            description: tool.description,
            inputSchema: tool.parameters,
            annotations: toolAnnotations(tool),
          })),
        },
      };
    }

    if (method === 'tools/call') {
      const rawName = String(params?.name || '');
      const toolName = rawName.startsWith('browser_') ? rawName.slice('browser_'.length) : rawName;
      const args = params?.arguments || {};

      if (!BROWSER_TOOLS.some((t) => t.name === toolName)) {
        return {
          jsonrpc: '2.0',
          id,
          result: { isError: true, content: [{ type: 'text', text: `Unknown tool: ${rawName}` }] },
        };
      }

      try {
        const prepared = prepareFileArgs(toolName, args, cwd);
        let result = await dispatchToBrowser(toolName, prepared.args, { ...session });
        if (prepared.flowFile) result = saveRecordedFlow(result, prepared.flowFile);
        const content = [];
        if (result?.content) content.push({ type: 'text', text: result.content });
        if (result?.file?.data && prepared.saveTarget) {
          const bytes = writeFileSafe(prepared.saveTarget, result.file.data);
          content.push({ type: 'text', text: `Saved ${result.file.mimeType || 'file'} to ${prepared.saveTarget} (${bytes} bytes).` });
        }
        if (result?.image?.data) {
          content.push({ type: 'image', data: result.image.data, mimeType: result.image.mimeType || 'image/jpeg' });
        }
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: content.length ? content : [{ type: 'text', text: '{"ok":true}' }],
            ...(looksLikeFailure(result?.content) ? { isError: true } : {}),
          },
        };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          result: { isError: true, content: [{ type: 'text', text: err?.message || String(err) }] },
        };
      }
    }

    if (id === undefined) return null;

    return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
  }

  handle.session = session;
  /** Tell the extension this CLI is gone so it can tidy the session's tab group. */
  handle.endSession = () => dispatchToBrowser('__session_end', {}, { ...session });
  return handle;
}

/** Back-compat single-call helper (uses a shared default session). */
const defaultHandlers = new WeakMap();
export async function handleMcpRequest(msg, dispatchToBrowser) {
  let handler = defaultHandlers.get(dispatchToBrowser);
  if (!handler) {
    handler = createMcpHandler(dispatchToBrowser, { sessionId: 'default' });
    defaultHandlers.set(dispatchToBrowser, handler);
  }
  return handler(msg);
}

export function defaultConfigPath(home = os.homedir()) {
  return path.join(home, '.tabsocket', 'config.json');
}

export function readSavedConfig(configPath = defaultConfigPath()) {
  try {
    const raw = fs.readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function writeSavedConfig({ token, port = 41937, browser = '' }, configPath = defaultConfigPath()) {
  const dir = path.dirname(configPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const payload = {
    token: String(token || '').trim(),
    port: Number(port) || 41937,
    ...(String(browser || '').trim() ? { browser: String(browser).trim() } : {}),
  };
  fs.writeFileSync(configPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(configPath, 0o600);
  } catch {
    // ignore chmod failures on Windows
  }
  return configPath;
}

export function resolveBridgeConfig(env = process.env, configPath = defaultConfigPath()) {
  const saved = readSavedConfig(configPath);
  return {
    token: String(env.TABSOCKET_BRIDGE_TOKEN || saved.token || '').trim(),
    port: Number(env.TABSOCKET_BRIDGE_PORT) || Number(saved.port) || 41937,
    browser: String(env.TABSOCKET_BROWSER || saved.browser || '').trim() || null,
  };
}

function upsertTomlMcpServer(content, sectionName, bodyLines) {
  const header = `[${sectionName}]`;
  const block = [header, ...bodyLines].join('\n');
  const lines = String(content || '').split(/\r?\n/);
  const start = lines.findIndex((l) => l.trim() === header);
  if (start === -1) {
    const trimmed = String(content || '').trimEnd();
    return trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`;
  }
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^\s*\[/.test(lines[i])) {
      end = i;
      break;
    }
  }
  const before = lines.slice(0, start).join('\n').trimEnd();
  const after = lines.slice(end).join('\n').trimStart();
  return [before, block, after].filter(Boolean).join('\n\n') + '\n';
}

function mcpClientTargets(home) {
  return [
    {
      id: 'antigravity',
      label: 'Antigravity',
      file: path.join(home, '.gemini', 'config', 'mcp_config.json'),
      detectDir: path.join(home, '.gemini', 'config'),
      format: 'json',
      rootKey: 'mcpServers',
    },
    {
      id: 'cursor',
      label: 'Cursor',
      file: path.join(home, '.cursor', 'mcp.json'),
      detectDir: path.join(home, '.cursor'),
      format: 'json',
      rootKey: 'mcpServers',
    },
    {
      id: 'gemini',
      label: 'Gemini CLI',
      file: path.join(home, '.gemini', 'settings.json'),
      detectFile: path.join(home, '.gemini', 'settings.json'),
      format: 'json',
      rootKey: 'mcpServers',
    },
    {
      id: 'codex',
      label: 'Codex CLI',
      file: path.join(home, '.codex', 'config.toml'),
      detectDir: path.join(home, '.codex'),
      format: 'toml',
      section: 'mcp_servers.tabsocket',
    },
    {
      id: 'opencode',
      label: 'OpenCode',
      file: path.join(home, '.config', 'opencode', 'opencode.json'),
      detectDir: path.join(home, '.config', 'opencode'),
      format: 'opencode',
      rootKey: 'mcp',
    },
    {
      id: 'windsurf',
      label: 'Windsurf',
      file: path.join(home, '.codeium', 'windsurf', 'mcp_config.json'),
      detectDir: path.join(home, '.codeium', 'windsurf'),
      format: 'json',
      rootKey: 'mcpServers',
    },
  ];
}

function parseSetupFlags(argv = []) {
  const out = { token: '', port: null, browser: '', clients: [], dryRun: false, help: false, skipCheck: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] || '');
    if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--dry-run') out.dryRun = true;
    else if (arg === '--skip-check') out.skipCheck = true;
    else if (arg === '--token' && argv[i + 1]) out.token = String(argv[++i]).trim();
    else if (arg.startsWith('--token=')) out.token = arg.slice('--token='.length).trim();
    else if (arg === '--port' && argv[i + 1]) out.port = Number(argv[++i]);
    else if (arg.startsWith('--port=')) out.port = Number(arg.slice('--port='.length));
    else if (arg === '--browser' && argv[i + 1]) out.browser = String(argv[++i]).trim();
    else if (arg.startsWith('--browser=')) out.browser = arg.slice('--browser='.length).trim();
    else if ((arg === '--client' || arg === '--clients') && argv[i + 1]) {
      out.clients.push(...String(argv[++i]).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
    } else if (arg.startsWith('--client=')) {
      out.clients.push(...arg.slice('--client='.length).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
    }
  }
  return out;
}

/**
 * `tabsocket-mcp setup --token <token>`: auto-detect installed MCP clients, safely merge
 * the `tabsocket` MCP server config into each, save `~/.tabsocket/config.json` (0600),
 * and run a live connection check.
 */
export async function runSetup(
  argv = [],
  print = (line) => process.stdout.write(`${line}\n`),
  { home = os.homedir(), configPath = defaultConfigPath(home), host = DEFAULT_HOST } = {}
) {
  const opts = parseSetupFlags(argv);
  if (opts.help) {
    print(`TabSocket MCP setup (v${SERVER_VERSION})`);
    print('');
    print('Usage:');
    print('  npx -y tabsocket-mcp@latest setup --token <token> [--port 41937] [--browser <name>] [--client antigravity,cursor,...] [--dry-run]');
    print('  npx -y tabsocket-mcp@latest doctor');
    return 0;
  }

  const saved = readSavedConfig(configPath);
  const token = opts.token || process.env.TABSOCKET_BRIDGE_TOKEN || saved.token || '';
  const port = Number.isInteger(opts.port) && opts.port > 0 && opts.port < 65536
    ? opts.port
    : Number(process.env.TABSOCKET_BRIDGE_PORT) || Number(saved.port) || 41937;
  const browser = opts.browser || process.env.TABSOCKET_BROWSER || saved.browser || '';

  if (!token) {
    print('✗ Missing pairing token.');
    print('  Open the TabSocket Side Panel in Chrome → click "Connect CLI" → "Copy Setup Command", then paste it here.');
    return 1;
  }

  const command = 'npx';
  const args = ['-y', 'tabsocket-mcp@latest'];
  const envObj = {
    TABSOCKET_BRIDGE_TOKEN: token,
    TABSOCKET_BRIDGE_PORT: String(port),
    ...(browser ? { TABSOCKET_BROWSER: browser } : {}),
  };

  const allTargets = mcpClientTargets(home);
  let selected;
  if (opts.clients.length) {
    const knownIds = new Set(allTargets.map((t) => t.id));
    const unknown = opts.clients.filter((c) => !knownIds.has(c));
    if (unknown.length) {
      print(`✗ Unknown client(s): ${unknown.join(', ')}. Supported: ${[...knownIds].join(', ')}.`);
      return 1;
    }
    const want = new Set(opts.clients);
    selected = allTargets.filter((t) => want.has(t.id));
  } else {
    selected = allTargets.filter((t) =>
      t.detectFile ? fs.existsSync(t.detectFile) : fs.existsSync(t.file) || fs.existsSync(t.detectDir)
    );
  }

  print(`TabSocket MCP setup (v${SERVER_VERSION})`);
  if (!opts.dryRun) {
    writeSavedConfig({ token, port, browser }, configPath);
    print(`✓ Saved local bridge config to ${configPath}`);
  } else {
    print(`[dry-run] Would save local bridge config to ${configPath}`);
  }

  const configured = [];
  const skipped = [];

  for (const target of selected) {
    try {
      if (target.format === 'toml') {
        const existing = fs.existsSync(target.file) ? fs.readFileSync(target.file, 'utf8') : '';
        const tomlStr = (v) => JSON.stringify(String(v));
        const next = upsertTomlMcpServer(existing, target.section, [
          `command = ${tomlStr(command)}`,
          `args = [${args.map(tomlStr).join(', ')}]`,
          `env = { ${Object.entries(envObj).map(([k, v]) => `${k} = ${tomlStr(v)}`).join(', ')} }`,
        ]);
        if (!opts.dryRun) {
          fs.mkdirSync(path.dirname(target.file), { recursive: true });
          fs.writeFileSync(target.file, next, 'utf8');
        }
        configured.push(target);
        print(`${opts.dryRun ? '[dry-run] Would configure' : '✓ Configured'} ${target.label}: ${target.file}`);
      } else {
        let data = {};
        if (fs.existsSync(target.file)) {
          const raw = fs.readFileSync(target.file, 'utf8').trim();
          if (raw) {
            try {
              data = JSON.parse(raw);
            } catch {
              skipped.push({ target, reason: 'existing file is not valid JSON (left untouched)' });
              print(`! Skipped ${target.label} (${target.file}): existing file is not valid JSON.`);
              continue;
            }
          }
        }
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
          skipped.push({ target, reason: 'unexpected top-level JSON structure' });
          print(`! Skipped ${target.label} (${target.file}): unexpected JSON structure.`);
          continue;
        }
        const bucket = data[target.rootKey] && typeof data[target.rootKey] === 'object' ? { ...data[target.rootKey] } : {};
        bucket.tabsocket =
          target.format === 'opencode'
            ? { type: 'local', command: [command, ...args], environment: envObj, enabled: true }
            : { command, args, env: envObj };
        data[target.rootKey] = bucket;
        if (!opts.dryRun) {
          fs.mkdirSync(path.dirname(target.file), { recursive: true });
          fs.writeFileSync(target.file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
        }
        configured.push(target);
        print(`${opts.dryRun ? '[dry-run] Would configure' : '✓ Configured'} ${target.label}: ${target.file}`);
      }
    } catch (err) {
      skipped.push({ target, reason: err?.message || String(err) });
      print(`! Could not configure ${target.label} (${target.file}): ${err?.message || err}`);
    }
  }

  if (!configured.length && !skipped.length) {
    print('! No supported MCP client config directories were detected automatically.');
    print(`  Pass --client <name> (${allTargets.map((t) => t.id).join(', ')}) or paste this into your MCP client config:`);
    print(JSON.stringify({ mcpServers: { tabsocket: { command, args, env: envObj } } }, null, 2));
  } else if (configured.length) {
    print('');
    print('Next step: reload MCP servers (or restart your CLI/IDE) so it loads TabSocket.');
  }

  if (!opts.dryRun && !opts.skipCheck) {
    print('');
    await runDoctor(print, { port, host, token, configPath });
  }

  return skipped.length && !configured.length ? 1 : 0;
}

/**
 * `tabsocket-mcp doctor`: say in plain words why the browser is or is not reachable.
 * Returns the process exit code (0 when a browser is connected).
 */
export async function runDoctor(
  print,
  { port, host = DEFAULT_HOST, token, configPath = defaultConfigPath() } = {}
) {
  const saved = readSavedConfig(configPath);
  const resolvedPort = Number(port) || Number(process.env.TABSOCKET_BRIDGE_PORT) || Number(saved.port) || 41937;
  const resolvedToken = token !== undefined ? token : process.env.TABSOCKET_BRIDGE_TOKEN || saved.token || '';
  const base = `http://${host}:${resolvedPort}`;
  print(`TabSocket doctor (bridge ${SERVER_VERSION}, ${base})`);
  if (!resolvedToken) {
    print('✗ TABSOCKET_BRIDGE_TOKEN is not set in this environment.');
    print('  Open TabSocket in Chrome → Connect CLI → Copy Setup Command, then run it in your terminal.');
    return 1;
  }
  print('✓ Pairing token is set.');
  let health;
  try {
    health = await (await fetch(`${base}/health`, { signal: AbortSignal.timeout(2000) })).json();
  } catch {
    print(`✗ No bridge is listening on port ${resolvedPort}.`);
    print('  The bridge starts with your CLI\'s MCP server. Start or reload your MCP client, then run doctor again.');
    return 1;
  }
  if (health?.service !== 'tabsocket-mcp') {
    print(`✗ Port ${resolvedPort} is used by another program. Set TABSOCKET_BRIDGE_PORT to a free port here and in the extension.`);
    return 1;
  }
  print('✓ A TabSocket bridge is running.');
  const res = await fetch(`${base}/status`, { headers: { 'X-TabSocket-Token': resolvedToken }, signal: AbortSignal.timeout(2000) }).catch(() => null);
  if (res?.status === 401) {
    print('✗ The running bridge uses a different token. Every CLI and the extension must share one token.');
    return 1;
  }
  if (!res?.ok) {
    print(health.connected ? '✓ The extension is connected (older bridge: no browser list).' : '✗ The extension is not connected.');
    return health.connected ? 0 : 1;
  }
  const status = await res.json();
  if (!status.browsers.length) {
    print('✗ No browser is connected.');
    print(`  In TabSocket (Chrome): click "Connect CLI", turn on the tunnel (${base}), and make sure the pairing token matches.`);
    return 1;
  }
  print(`✓ ${status.browsers.length} browser${status.browsers.length > 1 ? 's' : ''} connected:`);
  for (const b of status.browsers) print(`    ${b.name}  (last seen ${Math.round(b.last_seen_ms / 1000)} s ago)`);
  if (status.browsers.length > 1) {
    const want = process.env.TABSOCKET_BROWSER || saved.browser;
    print(want ? `  This CLI is set to use "${want}" (TABSOCKET_BROWSER).` : '  Set TABSOCKET_BROWSER=<name> to pick one; otherwise the most recently active is used.');
  }
  if (status.pending_calls) print(`  ${status.pending_calls} call(s) in progress.`);
  return 0;
}

// Run as MCP stdio server when invoked directly
// Resolve symlinks: npx / npm i -g launch us through node_modules/.bin/tabsocket-mcp.
function resolvesToThisFile(argvPath) {
  if (!argvPath) return false;
  try {
    return pathToFileURL(fs.realpathSync(argvPath)).href === pathToFileURL(fs.realpathSync(fileURLToPath(import.meta.url))).href;
  } catch {
    return import.meta.url.endsWith(argvPath.replace(/\\/g, '/'));
  }
}
const isMain = typeof process !== 'undefined' && resolvesToThisFile(process.argv[1]);

if (isMain) {
  const log = (m) => process.stderr.write(`[TabSocket MCP] ${m}\n`);
  const cmd = process.argv[2];
  if (cmd === 'doctor') {
    process.exit(await runDoctor((line) => process.stdout.write(`${line}\n`)));
  }
  if (cmd === 'setup' || cmd === 'install' || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    const args = cmd === 'setup' || cmd === 'install' ? process.argv.slice(3) : ['--help'];
    process.exit(await runSetup(args, (line) => process.stdout.write(`${line}\n`)));
  }

  // Without a pairing token there is nothing safe to listen with. Stay up as an MCP server
  // so the client shows the reason on the first tool call instead of a silent failed start.
  const cfg = resolveBridgeConfig(process.env);
  let runtime;
  if (cfg.token) {
    runtime = createBridgeRuntime({ port: cfg.port, token: cfg.token, browser: cfg.browser, log });
    runtime.start().catch((err) => {
      log(`Failed to start tunnel: ${err.message}`);
      process.exit(1);
    });
  } else {
    log(MISSING_TOKEN_MESSAGE);
    runtime = {
      dispatch: async () => {
        throw new Error(MISSING_TOKEN_MESSAGE);
      },
      stop: async () => {},
    };
  }

  const handle = createMcpHandler(runtime.dispatch);
  const write = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);

  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    let newlineIdx;
    while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newlineIdx).trim();
      buffer = buffer.slice(newlineIdx + 1);
      if (!line) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        continue;
      }
      const messages = Array.isArray(parsed) ? parsed : [parsed];
      for (const m of messages) {
        handle(m)
          .then((reply) => {
            if (reply) write(reply);
          })
          .catch((err) => {
            if (m.id !== undefined) {
              write({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: err.message } });
            }
          });
      }
    }
  });

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await Promise.race([handle.endSession().catch(() => {}), new Promise((r) => setTimeout(r, 3000))]);
    await runtime.stop();
    process.exit(0);
  };
  process.stdin.on('end', shutdown);
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
