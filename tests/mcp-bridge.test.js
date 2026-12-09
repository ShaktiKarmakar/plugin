import test from 'node:test';
import assert from 'node:assert/strict';

import { createTunnelBridge, handleMcpRequest } from '../bridge/mcp-server.js';

function invokeHandler(handler, { method, url, headers = {}, parsedBody }) {
  return new Promise((resolve) => {
    const resHeaders = {};
    let statusCode = 200;
    const req = {
      method,
      url,
      headers,
      parsedBody,
      on() {},
    };
    const res = {
      setHeader(k, v) {
        resHeaders[k.toLowerCase()] = v;
      },
      writeHead(code, h = {}) {
        statusCode = code;
        for (const [k, v] of Object.entries(h)) {
          resHeaders[k.toLowerCase()] = v;
        }
      },
      end(body = '') {
        resolve({
          status: statusCode,
          headers: resHeaders,
          body,
          json: () => JSON.parse(body || '{}'),
        });
      },
    };
    handler(req, res);
  });
}

test('MCP server exposes browser tools and tunnels tool calls to connected extension', async () => {
  const bridge = createTunnelBridge({
    port: 41937,
    token: 'secret-test-token',
    toolTimeoutMs: 5000,
  });

  // 1. MCP initialize & tools/list
  const initRes = await handleMcpRequest(
    { jsonrpc: '2.0', id: 1, method: 'initialize' },
    bridge.dispatchToBrowser
  );
  assert.equal(initRes.result.serverInfo.name, 'tabsocket-mcp');

  const listRes = await handleMcpRequest(
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    bridge.dispatchToBrowser
  );
  const toolNames = listRes.result.tools.map((t) => t.name);
  assert.ok(toolNames.includes('browser_read_page'));
  assert.ok(toolNames.includes('browser_screenshot'));
  assert.ok(toolNames.includes('browser_click_element'));
  assert.ok(toolNames.includes('browser_type_text'));

  // 2. Unauthorized poll must be rejected with 401
  const unauth = await invokeHandler(bridge.handleHttpRequest, {
    method: 'GET',
    url: '/poll',
    headers: { 'x-tabsocket-token': 'wrong-token' },
  });
  assert.equal(unauth.status, 401);

  // 3. Simulate Chrome extension long-polling while Antigravity/OpenCode invokes browser_read_page
  const pollPromise = invokeHandler(bridge.handleHttpRequest, {
    method: 'GET',
    url: '/poll',
    headers: { 'x-tabsocket-token': bridge.token },
  });

  const callPromise = handleMcpRequest(
    {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'browser_read_page', arguments: {} },
    },
    bridge.dispatchToBrowser
  );

  const pollRes = await pollPromise;
  assert.equal(pollRes.status, 200);
  const { command } = pollRes.json();
  assert.equal(command.name, 'read_page');

  const postRes = await invokeHandler(bridge.handleHttpRequest, {
    method: 'POST',
    url: '/result',
    headers: { 'x-tabsocket-token': bridge.token },
    parsedBody: {
      id: command.id,
      ok: true,
      result: { content: '{"ok":true,"title":"Logged-in Dashboard"}' },
    },
  });
  assert.equal(postRes.status, 200);

  const callRes = await callPromise;
  assert.equal(callRes.result.isError, undefined);
  assert.ok(callRes.result.content[0].text.includes('Logged-in Dashboard'));
});
