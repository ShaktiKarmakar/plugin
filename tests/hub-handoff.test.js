import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';

import { createBridgeRuntime } from '../bridge/mcp-server.js';

const TOKEN = 'handoff-test-token';

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

// Minimal stand-in for the Chrome extension: long-polls the hub and answers every command.
function fakeExtension(port) {
  let running = true;
  const abort = new AbortController();
  const loop = (async () => {
    while (running) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/poll`, { headers: { 'X-TabSocket-Token': TOKEN }, signal: abort.signal });
        const body = await res.json();
        if (body.command) {
          await fetch(`http://127.0.0.1:${port}/result`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-TabSocket-Token': TOKEN },
            body: JSON.stringify({ id: body.command.id, ok: true, result: { echo: body.command.name } }),
          });
        }
      } catch {
        if (running) await new Promise((r) => setTimeout(r, 50));
      }
    }
  })();
  return { stop: async () => { running = false; abort.abort(); await loop.catch(() => {}); } };
}

test('a newer process takes the port from an idle hub; the old one keeps working as a forwarder', async () => {
  const port = await freePort();
  const opts = { port, token: TOKEN, toolTimeoutMs: 5000 };
  const older = createBridgeRuntime(opts);
  const newer = createBridgeRuntime(opts);
  try {
    assert.equal(await older.start(), true);
    assert.equal(older.isHub(), true);

    assert.equal(await newer.start(), true);
    assert.equal(newer.isHub(), true);
    assert.equal(older.isHub(), false);

    const ext = fakeExtension(port);
    try {
      assert.deepEqual(await newer.dispatch('list_tabs', {}, 's-new'), { echo: 'list_tabs' });
      assert.deepEqual(await older.dispatch('list_tabs', {}, 's-old'), { echo: 'list_tabs' });
    } finally {
      await ext.stop();
    }
  } finally {
    await newer.stop();
    await older.stop();
  }
});

test('a hub with a different token is not taken over', async () => {
  const port = await freePort();
  const hub = createBridgeRuntime({ port, token: 'other-token' });
  const intruder = createBridgeRuntime({ port, token: TOKEN });
  try {
    assert.equal(await hub.start(), true);
    assert.equal(await intruder.start(), false);
    assert.equal(hub.isHub(), true);
  } finally {
    await intruder.stop();
    await hub.stop();
  }
});

test('a busy hub refuses to hand over', async () => {
  const port = await freePort();
  const hub = createBridgeRuntime({ port, token: TOKEN, toolTimeoutMs: 2000 });
  const newer = createBridgeRuntime({ port, token: TOKEN });
  try {
    assert.equal(await hub.start(), true);
    const inFlight = hub.dispatch('list_tabs', {}, 's').catch(() => {}); // no extension: stays pending
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(await newer.start(), false);
    assert.equal(hub.isHub(), true);
    await inFlight;
  } finally {
    await newer.stop();
    await hub.stop();
  }
});
