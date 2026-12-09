#!/usr/bin/env node
/**
 * TabSocket MCP Server + Local Browser Tunnel Bridge
 *
 * Exposes the Chrome extension's browser tools over Model Context Protocol (MCP stdio)
 * so any agent or CLI (Claude Code, Codex CLI, OpenCode, Antigravity, Cursor, Gemini CLI…)
 * can drive the user's logged-in browser through a token-authenticated localhost tunnel.
 *
 * Several CLIs can run at once: one process owns the port ("hub"); the others forward
 * their calls to it over POST /call. A newly started process asks an idle hub with the
 * same token to hand over (POST /handoff), so a client that restarts its server without
 * stopping the old one (e.g. Claude Code's /mcp reconnect) never leaves a stale hub on
 * the port. If the hub exits, the next call promotes a forwarding process to hub. Each MCP process is its own
 * session, which the extension maps to its own Chrome tab group.
 *
 * Usage:
 *   TABSOCKET_BRIDGE_TOKEN=your-secret node bridge/mcp-server.js
 *   (optional) TABSOCKET_BRIDGE_PORT=41937
 */

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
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
export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

export function createTunnelBridge({
  port = DEFAULT_PORT,
  host = DEFAULT_HOST,
  token = process.env.TABSOCKET_BRIDGE_TOKEN || crypto.randomBytes(16).toString('hex'),
  toolTimeoutMs = 60000,
  onHandoff = null,
} = {}) {
  const commandQueue = [];
  const pendingCalls = new Map(); // id -> { resolve, reject, timer }
  let waitingPollRes = null;
  let waitingPollTimer = null;
  let lastExtensionHeartbeat = 0;

  function flushNextCommand() {
    if (!waitingPollRes || commandQueue.length === 0) return;
    const res = waitingPollRes;
    waitingPollRes = null;
    if (waitingPollTimer) {
      clearTimeout(waitingPollTimer);
      waitingPollTimer = null;
    }
    const cmd = commandQueue.shift();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, command: cmd }));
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
        if (body.length > 25 * 1024 * 1024) {
          reject(new Error('Payload too large'));
          req.destroy();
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
        connected: Date.now() - lastExtensionHeartbeat < 35000,
      });
      return;
    }

    if (!isAuthorized(req)) {
      sendJson(res, 401, { ok: false, error: 'Unauthorized: invalid X-TabSocket-Token' });
      return;
    }

    // Extension long-polls for the next browser command
    if (url.pathname === '/poll' && req.method === 'GET') {
      lastExtensionHeartbeat = Date.now();

      if (commandQueue.length > 0) {
        sendJson(res, 200, { ok: true, command: commandQueue.shift() });
        return;
      }

      if (waitingPollRes) {
        if (waitingPollTimer) {
          clearTimeout(waitingPollTimer);
          waitingPollTimer = null;
        }
        try {
          sendJson(waitingPollRes, 200, { ok: true, command: null });
        } catch {
          // ignore
        }
      }

      waitingPollRes = res;
      waitingPollTimer = setTimeout(() => {
        if (waitingPollRes === res) {
          waitingPollRes = null;
          waitingPollTimer = null;
          sendJson(res, 200, { ok: true, command: null });
        }
      }, 25000);

      req.on?.('close', () => {
        if (waitingPollRes === res) {
          clearTimeout(waitingPollTimer);
          waitingPollTimer = null;
          waitingPollRes = null;
        }
      });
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
        sendJson(res, 200, { ok: true });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message });
      }
      return;
    }

    // A newer MCP process asks to own the port. MCP clients (e.g. Claude Code's
    // /mcp reconnect) can leave the old process running, so the newest one wins.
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
        const result = await dispatchToBrowser(body.name, body.args || {}, body.session || null);
        sendJson(res, 200, { ok: true, result });
      } catch (err) {
        sendJson(res, 200, { ok: false, error: err?.message || String(err) });
      }
      return;
    }

    sendJson(res, 404, { ok: false, error: 'Not found' });
  }

  const server = http.createServer(handleHttpRequest);

  function dispatchToBrowser(name, args = {}, session = null) {
    return new Promise((resolve, reject) => {
      const id = `cmd_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
      const timer = setTimeout(() => {
        pendingCalls.delete(id);
        const idx = commandQueue.findIndex((c) => c.id === id);
        if (idx >= 0) commandQueue.splice(idx, 1);
        reject(
          new Error(
            Date.now() - lastExtensionHeartbeat < 35000
              ? `The browser did not finish "${name}" within ${Math.round(toolTimeoutMs / 1000)}s.`
              : `TabSocket Chrome extension is not connected. Open the extension Settings, enable "CLI / MCP Tunnel" with URL http://127.0.0.1:${port} and the same token as TABSOCKET_BRIDGE_TOKEN, then retry.`
          )
        );
      }, toolTimeoutMs);

      pendingCalls.set(id, { resolve, reject, timer });
      commandQueue.push({ id, name, args, ...(session ? { session } : {}) });
      flushNextCommand();
    });
  }

  return {
    token,
    server,
    handleHttpRequest,
    dispatchToBrowser,
    isExtensionConnected: () => Date.now() - lastExtensionHeartbeat < 35000,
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
      if (waitingPollTimer) {
        clearTimeout(waitingPollTimer);
        waitingPollTimer = null;
      }
      if (waitingPollRes) {
        try {
          sendJson(waitingPollRes, 200, { ok: true, command: null });
        } catch {
          // ignore
        }
        waitingPollRes = null;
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

/**
 * Hub-or-forwarder runtime: owns the tunnel port if free, otherwise forwards calls to the
 * process that does, and takes over the port if that process goes away.
 */
export function createBridgeRuntime({
  port = DEFAULT_PORT,
  host = DEFAULT_HOST,
  token = process.env.TABSOCKET_BRIDGE_TOKEN || 'tabsocket-dev-token',
  toolTimeoutMs = 60000,
  log = () => {},
} = {}) {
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
      body: JSON.stringify({ name, args, session }),
      signal: AbortSignal.timeout(toolTimeoutMs + 5000),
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
    if (bridge) return bridge.dispatchToBrowser(name, args, session);
    try {
      return await forward(name, args, session);
    } catch (err) {
      const refused = err?.cause?.code === 'ECONNREFUSED' || /ECONNREFUSED|fetch failed/i.test(String(err?.message));
      if (!refused) throw err;
      // Hub went away: take over the port and retry locally.
      if (await becomeHub()) return bridge.dispatchToBrowser(name, args, session);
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
  return { args: out, saveTarget };
}

function negotiateProtocol(requested) {
  return SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : SUPPORTED_PROTOCOL_VERSIONS[0];
}

function looksLikeFailure(text) {
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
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
        const result = await dispatchToBrowser(toolName, prepared.args, { ...session });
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
  if (!process.env.TABSOCKET_BRIDGE_TOKEN) {
    log('TABSOCKET_BRIDGE_TOKEN not set; using the development token "tabsocket-dev-token".');
  }
  const runtime = createBridgeRuntime({ log });
  runtime.start().catch((err) => {
    log(`Failed to start tunnel: ${err.message}`);
    process.exit(1);
  });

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
