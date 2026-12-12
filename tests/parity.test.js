import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createMcpHandler,
  createBridgeRuntime,
  SUPPORTED_PROTOCOL_VERSIONS,
} from '../bridge/mcp-server.js';
import { BROWSER_TOOLS, needsUserApproval, toolCallCategory } from '../src/tools/definitions.js';
import { parseKeyChord, parseModifiers } from '../src/background/cdp.js';

test('MCP initialize negotiates protocol and sends usage instructions', async () => {
  const handle = createMcpHandler(async () => ({}));
  const known = await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', clientInfo: { name: 'codex' } } });
  assert.equal(known.result.protocolVersion, '2025-03-26');
  assert.match(known.result.instructions, /tab group/);

  const unknown = await handle({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } });
  assert.equal(unknown.result.protocolVersion, SUPPORTED_PROTOCOL_VERSIONS[0]);

  const ping = await handle({ jsonrpc: '2.0', id: 3, method: 'ping' });
  assert.deepEqual(ping.result, {});
});

test('MCP tools/list carries annotations matching tool categories', async () => {
  const handle = createMcpHandler(async () => ({}));
  const res = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const byName = Object.fromEntries(res.result.tools.map((t) => [t.name, t]));
  for (const name of ['browser_find', 'browser_form_input', 'browser_computer', 'browser_get_page_text',
    'browser_javascript_exec', 'browser_read_console', 'browser_read_network', 'browser_tabs_create', 'browser_close_tab']) {
    assert.ok(byName[name], `${name} missing`);
  }
  assert.equal(byName.browser_read_page.annotations.readOnlyHint, true);
  assert.equal(byName.browser_click_element.annotations.readOnlyHint, false);
  assert.equal(byName.browser_close_tab.annotations.readOnlyHint, false);
  assert.equal(byName.browser_close_tab.annotations.destructiveHint, true);
  assert.equal(byName.browser_javascript_exec.annotations.destructiveHint, true);
});

test('MCP tools/call forwards a per-process session and flags failures', async () => {
  const calls = [];
  const handle = createMcpHandler(
    async (name, args, session) => {
      calls.push({ name, args, session });
      if (name === 'click_element') return { content: '{"ok":false,"error":"Element ref_9 not found"}' };
      return { content: '{"ok":true}', image: { data: 'AAAA', mimeType: 'image/jpeg' } };
    },
    { sessionId: 'sess-1' }
  );
  await handle({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { clientInfo: { name: 'claude-code' } } });

  const shot = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser_screenshot', arguments: {} } });
  assert.equal(shot.result.isError, undefined);
  assert.equal(shot.result.content[1].type, 'image');
  assert.deepEqual(calls[0].session, { id: 'sess-1', label: 'claude-code' });

  const click = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'browser_click_element', arguments: { ref: 'ref_9' } } });
  assert.equal(click.result.isError, true);

  const bogus = await handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'browser_rm_rf', arguments: {} } });
  assert.equal(bogus.result.isError, true);
  assert.equal(calls.length, 2);
});

test('two MCP processes share one port: the newer one is the hub, the older one forwards', async () => {
  const port = 42000 + Math.floor(Math.random() * 2000);
  const token = 'tok-parity';
  const first = createBridgeRuntime({ port, token, toolTimeoutMs: 4000 });
  const second = createBridgeRuntime({ port, token, toolTimeoutMs: 4000 });
  const intruder = createBridgeRuntime({ port, token: 'nope', toolTimeoutMs: 2000 });
  try {
    assert.equal(await first.start(), true);
    assert.equal(await second.start(), true); // takes over the idle hub
    assert.equal(second.isHub(), true);
    assert.equal(first.isHub(), false);

    // Fake extension: poll once, answer the command, echoing the session it carried.
    const extension = (async () => {
      for (let i = 0; i < 20; i += 1) {
        const res = await fetch(`http://127.0.0.1:${port}/poll`, { headers: { 'X-TabSocket-Token': token } });
        const { command } = await res.json();
        if (!command) continue;
        await fetch(`http://127.0.0.1:${port}/result`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-TabSocket-Token': token },
          body: JSON.stringify({ id: command.id, ok: true, result: { content: JSON.stringify({ ok: true, session: command.session }) } }),
        });
        return;
      }
    })();

    const result = await first.dispatch('list_tabs', {}, { id: 'first', label: 'opencode' });
    await extension;
    assert.equal(JSON.parse(result.content).session.id, 'first');

    // Wrong token is rejected with a clear message, and cannot take the port over.
    assert.equal(await intruder.start(), false);
    await assert.rejects(intruder.dispatch('list_tabs', {}, null), /different TABSOCKET_BRIDGE_TOKEN/);
  } finally {
    await intruder.stop();
    await second.stop();
    await first.stop();
  }
});

test('approval categories: computer screenshot is read-only, clicks and JS need approval', () => {
  assert.equal(toolCallCategory('computer', { action: 'screenshot' }), 'read');
  assert.equal(needsUserApproval('computer', 'safe_auto', { action: 'zoom' }), false);
  assert.equal(needsUserApproval('computer', 'safe_auto', { action: 'left_click' }), true);
  assert.equal(needsUserApproval('find', 'safe_auto', {}), false);
  assert.equal(needsUserApproval('javascript_exec', 'safe_auto', {}), true);
  assert.equal(needsUserApproval('javascript_exec', 'auto', {}), false);
  assert.equal(needsUserApproval('close_tab', 'safe_auto', {}), true);
  assert.equal(needsUserApproval('close_tab', 'auto', {}), false);
  assert.equal(needsUserApproval('unknown_tool', 'safe_auto', {}), true);
});

test('tool schemas stay in the portable JSON-Schema subset every provider accepts', () => {
  const allowed = new Set(['object', 'string', 'integer', 'number', 'boolean', 'array']);
  const check = (schema, path) => {
    assert.ok(allowed.has(schema.type), `${path}: type ${schema.type}`);
    for (const bad of ['oneOf', 'anyOf', 'allOf', '$ref']) assert.ok(!(bad in schema), `${path}: ${bad}`);
    if (schema.type === 'array') check(schema.items, `${path}[]`);
    for (const [k, v] of Object.entries(schema.properties || {})) check(v, `${path}.${k}`);
    for (const r of schema.required || []) assert.ok(schema.properties[r], `${path}: required ${r} undefined`);
  };
  for (const tool of BROWSER_TOOLS) {
    assert.ok(['read', 'action', 'dangerous'].includes(tool.category), tool.name);
    assert.match(tool.name, /^[a-z_]{1,48}$/);
    check(tool.parameters, tool.name);
  }
});

test('CDP key chords parse modifiers, named keys and edit commands', () => {
  const selectAll = parseKeyChord('ctrl+a');
  assert.equal(selectAll.modifiers, 2);
  assert.equal(selectAll.code, 'KeyA');
  assert.equal(selectAll.text, undefined);
  assert.deepEqual(selectAll.commands, ['selectAll']);

  const enter = parseKeyChord('Enter');
  assert.equal(enter.keyCode, 13);
  assert.equal(enter.text, '\r');

  const reopen = parseKeyChord('cmd+shift+t');
  assert.equal(reopen.modifiers, 4 | 8);
  assert.equal(reopen.key, 'T');

  assert.equal(parseKeyChord('!').modifiers, 8);
  assert.equal(parseModifiers('ctrl+shift'), 10);
  assert.throws(() => parseKeyChord('hyper+x'), /Unknown modifier/);
});
