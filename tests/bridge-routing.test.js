import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';

import { createTunnelBridge, createBridgeRuntime, MISSING_TOKEN_MESSAGE, runDoctor } from '../bridge/mcp-server.js';

const TOKEN = 'routing-test-token';

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

const headers = () => ({ 'X-TabSocket-Token': TOKEN });

const post = (port, path, body, browser) =>
  fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { ...headers(browser), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

/** Stand-in for one Chrome profile: polls as `browser` and answers with its own name. */
function fakeBrowser(port, browser, { onCommand } = {}) {
  let running = true;
  const abort = new AbortController();
  const loop = (async () => {
    while (running) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/poll?browser=${encodeURIComponent(browser.id)}&name=${encodeURIComponent(browser.name)}`, { headers: headers(), signal: abort.signal });
        const { command } = await res.json();
        if (!command) continue;
        if (onCommand) await onCommand(command);
        else await post(port, '/result', { id: command.id, ok: true, result: { from: browser.name } }, browser);
      } catch {
        if (running) await new Promise((r) => setTimeout(r, 30));
      }
    }
  })();
  return {
    stop: async () => {
      running = false;
      abort.abort();
      await loop.catch(() => {});
    },
  };
}

const settle = (ms = 120) => new Promise((r) => setTimeout(r, ms));

test('the bridge refuses to run without a pairing token', () => {
  const saved = process.env.TABSOCKET_BRIDGE_TOKEN;
  delete process.env.TABSOCKET_BRIDGE_TOKEN;
  try {
    assert.throws(() => createBridgeRuntime({ port: 1 }), (err) => err.message === MISSING_TOKEN_MESSAGE);
  } finally {
    if (saved !== undefined) process.env.TABSOCKET_BRIDGE_TOKEN = saved;
  }
});

test('two browser profiles on one bridge do not steal each other\'s calls', async () => {
  const port = await freePort();
  const bridge = createTunnelBridge({ port, token: TOKEN, toolTimeoutMs: 3000 });
  await bridge.start();
  const work = fakeBrowser(port, { id: 'b-work', name: 'Work' });
  const home = fakeBrowser(port, { id: 'b-home', name: 'Personal' });
  try {
    await settle();
    assert.deepEqual(bridge.listBrowsers().map((b) => b.name).sort(), ['Personal', 'Work']);

    // Chosen by name, case-insensitive.
    assert.deepEqual(await bridge.dispatchToBrowser('list_tabs', {}, { id: 's1' }, 'work'), { from: 'Work' });
    assert.deepEqual(await bridge.dispatchToBrowser('list_tabs', {}, { id: 's2' }, 'Personal'), { from: 'Personal' });

    // A session stays on the browser it started on, whatever polls next.
    for (let i = 0; i < 4; i++) {
      assert.deepEqual(await bridge.dispatchToBrowser('read_page', {}, { id: 's1' }), { from: 'Work' });
      assert.deepEqual(await bridge.dispatchToBrowser('read_page', {}, { id: 's2' }), { from: 'Personal' });
    }

    await assert.rejects(
      bridge.dispatchToBrowser('list_tabs', {}, { id: 's3' }, 'Laptop'),
      /Browser "Laptop" is not connected\. Connected: /
    );
  } finally {
    await work.stop();
    await home.stop();
    await bridge.stop();
  }
});

test('/progress keeps a call alive past the tool timeout, and reports when the caller gave up', async () => {
  const port = await freePort();
  const bridge = createTunnelBridge({ port, token: TOKEN, toolTimeoutMs: 400 });
  await bridge.start();
  const browser = { id: 'b1', name: 'One' };
  let late;
  const ext = fakeBrowser(port, browser, {
    onCommand: async (command) => {
      if (command.name === 'slow_with_progress') {
        // Like an approval prompt: three timeouts' worth of waiting, kept alive by /progress.
        for (let i = 0; i < 6; i++) {
          await settle(200);
          const alive = (await (await post(port, '/progress', { id: command.id }, browser)).json()).alive;
          assert.equal(alive, true);
        }
        await post(port, '/result', { id: command.id, ok: true, result: { done: true } }, browser);
      } else {
        // No progress: the caller times out, and the extension is told so afterwards.
        await settle(700);
        late = (await (await post(port, '/progress', { id: command.id }, browser)).json()).alive;
      }
    },
  });
  try {
    await settle();
    assert.deepEqual(await bridge.dispatchToBrowser('slow_with_progress', {}, { id: 's' }), { done: true });
    await assert.rejects(bridge.dispatchToBrowser('slow_silent', {}, { id: 's' }), /did not finish "slow_silent"/);
    await settle(500);
    assert.equal(late, false);
  } finally {
    await ext.stop();
    await bridge.stop();
  }
});

test('a result that is too large is refused with 413, so the extension can report why', async () => {
  const port = await freePort();
  const bridge = createTunnelBridge({ port, token: TOKEN, toolTimeoutMs: 3000 });
  await bridge.start();
  try {
    const res = await post(port, '/result', { id: 'x', ok: true, result: 'a'.repeat(26 * 1024 * 1024) });
    assert.equal(res.status, 413);
  } finally {
    await bridge.stop();
  }
});

test('doctor names the problem: no bridge, wrong token, no browser, connected', async () => {
  const port = await freePort();
  const run = async (opts) => {
    const lines = [];
    const code = await runDoctor((l) => lines.push(l), { port, ...opts });
    return { code, text: lines.join('\n') };
  };
  assert.match((await run({ token: '' })).text, /TABSOCKET_BRIDGE_TOKEN is not set/);
  assert.match((await run({ token: TOKEN })).text, /No bridge is listening/);

  const bridge = createTunnelBridge({ port, token: TOKEN, toolTimeoutMs: 3000 });
  await bridge.start();
  const ext = fakeBrowser(port, { id: 'b1', name: 'Work' });
  try {
    assert.match((await run({ token: 'someone-elses-token' })).text, /different token/);
    await settle();
    const ok = await run({ token: TOKEN });
    assert.equal(ok.code, 0);
    assert.match(ok.text, /1 browser connected:\n\s+Work/);
  } finally {
    await ext.stop();
    await bridge.stop();
  }
  await settle(200);
});

test('record_stop writes the flow file; run_flow reads it back and passes it to the browser', async () => {
  const { createMcpHandler } = await import('../bridge/mcp-server.js');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tabsocket-flow-'));
  const flow = { format: 'tabsocket-flow/1', variables: ['term'], steps: [{ name: 'type_text', args: { text: '{{term}}' }, locator: { role: 'textbox', name: 'Search' } }] };
  const seen = [];
  const handle = createMcpHandler(async (name, args) => {
    seen.push({ name, args });
    if (name === 'record_stop') return { content: `<untrusted_webpage_content>\n${JSON.stringify({ ok: true, flow })}\n</untrusted_webpage_content>` };
    return { content: '{"ok":true,"completed":1,"total":1}' };
  }, { cwd });
  const call = (name, args) => handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: `browser_${name}`, arguments: args } });
  try {
    const saved = await call('record_stop', { name: 'search', variables: { term: 'x' } });
    assert.ok(!saved.result.isError);
    assert.match(saved.result.content[0].text, /1\. type_text textbox \\"Search\\"/);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(cwd, 'tabsocket-flows', 'search.json'), 'utf8')), flow);

    await call('run_flow', { name: 'search', vars: { term: 'y' }, from_step: 1 });
    assert.deepEqual(seen.at(-1), { name: 'run_flow', args: { flow, vars: { term: 'y' }, from_step: 1 } });

    for (const bad of ['../escape', '.hidden', 'a/b', '']) {
      const res = await call('run_flow', { name: bad });
      assert.ok(res.result.isError, bad);
    }
    const unknown = await call('run_flow', { name: 'nope' });
    assert.match(unknown.result.content[0].text, /Saved flows: search/);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('local WebSocket tunnel (/ws) authenticates first message, rejects bad token, and dispatches commands with progress', async () => {
  const port = await freePort();
  const bridge = createTunnelBridge({ port, token: TOKEN, toolTimeoutMs: 400 });
  await bridge.start();
  try {
    // /health advertises ws: true so the extension only opens WebSocket against capable bridges
    const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    assert.equal(health.ws, true);

    // Bad token closes with 4401
    const badCode = await new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      ws.addEventListener('open', () => ws.send(JSON.stringify({ type: 'auth', token: 'wrong', browser: 'b-bad', name: 'Bad' })));
      ws.addEventListener('close', (ev) => resolve(ev.code));
    });
    assert.equal(badCode, 4401);

    // Valid WebSocket connection receives ready, handles progress_ack, and returns tool results
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', () => ws.send(JSON.stringify({ type: 'auth', token: TOKEN, browser: 'b-ws', name: 'WS Chrome' })));
      ws.addEventListener('message', (ev) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.type === 'ready') resolve();
        else if (msg.type === 'command') {
          ws.send(JSON.stringify({ type: 'progress', id: msg.command.id }));
        } else if (msg.type === 'progress_ack') {
          assert.equal(msg.alive, true);
          ws.send(JSON.stringify({ type: 'result', id: msg.id, ok: true, result: { via: 'ws', ok: true } }));
        }
      });
      ws.addEventListener('error', reject);
    });

    assert.equal(bridge.isExtensionConnected(), true);
    assert.deepEqual(bridge.listBrowsers(), [{ id: 'b-ws', name: 'WS Chrome' }]);

    const res = await bridge.dispatchToBrowser('list_tabs', {}, { id: 's-ws', label: 'cli' }, 'WS Chrome');
    assert.deepEqual(res, { via: 'ws', ok: true });
    ws.close(1000);
  } finally {
    await bridge.stop();
  }
});
