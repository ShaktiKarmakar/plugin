import test from 'node:test';
import assert from 'node:assert/strict';

import {
  generateCodeVerifier,
  generateCodeChallenge,
  connectWithOpenRouter,
} from '../src/auth/openrouter-oauth.js';
import { createAuthServer } from '../server/auth-server.js';
import { signUp, topUpCredits } from '../src/auth/client.js';
import { callLLM, DEFAULT_SETTINGS } from '../src/providers/index.js';
import { buildMcpConfigSnippet } from '../src/utils/mcp-config.js';

function createInProcessFetch(authServer) {
  return async (urlStr, options = {}) => {
    const parsedUrl = new URL(urlStr);
    const headers = {};
    for (const [k, v] of Object.entries(options.headers || {})) {
      headers[k.toLowerCase()] = v;
    }

    return new Promise((resolve) => {
      let statusCode = 200;
      const resHeaders = {};
      const req = {
        method: options.method || 'GET',
        url: parsedUrl.pathname + parsedUrl.search,
        headers,
        parsedBody: options.body ? JSON.parse(options.body) : {},
      };
      const res = {
        setHeader(k, v) {
          resHeaders[k.toLowerCase()] = v;
        },
        writeHead(code) {
          statusCode = code;
        },
        end(body = '') {
          resolve({
            ok: statusCode >= 200 && statusCode < 300,
            status: statusCode,
            headers: resHeaders,
            text: async () => body,
            json: async () => JSON.parse(body || '{}'),
          });
        },
      };
      authServer.handleHttpRequest(req, res);
    });
  };
}

test('Path 2: OpenRouter OAuth PKCE launches web auth flow and exchanges code for sk-or-v1 key', async () => {
  const verifier = generateCodeVerifier();
  const challenge = await generateCodeChallenge(verifier);
  assert.ok(verifier.length >= 40);
  assert.ok(challenge.length >= 40);
  assert.notEqual(verifier, challenge);

  let launchedUrl = '';
  let exchangedPayload = null;

  const mockIdentity = {
    getRedirectURL: () => 'https://abcdef123456.chromiumapp.org/',
    launchWebAuthFlow: ({ url, interactive }, cb) => {
      launchedUrl = url;
      assert.equal(interactive, true);
      cb('https://abcdef123456.chromiumapp.org/?code=or_auth_code_999');
    },
  };

  const apiKey = await connectWithOpenRouter({
    identityApi: mockIdentity,
    fetchImpl: async (url, opts) => {
      assert.equal(url, 'https://openrouter.ai/api/v1/auth/keys');
      exchangedPayload = JSON.parse(opts.body);
      return {
        ok: true,
        status: 200,
        json: async () => ({ key: 'sk-or-v1-provisioned-key' }),
      };
    },
  });

  assert.equal(apiKey, 'sk-or-v1-provisioned-key');
  assert.ok(launchedUrl.includes('code_challenge_method=S256'));
  assert.equal(exchangedPayload.code, 'or_auth_code_999');
  assert.equal(exchangedPayload.code_challenge_method, 'S256');
  assert.ok(exchangedPayload.code_verifier.length >= 40);
});

test('OpenRouter OAuth deduplicates concurrent clicks and handles already-open Chrome auth flow', async () => {
  let launchCount = 0;
  let pendingCb = null;
  let focusedWindowId = null;

  const mockIdentity = {
    getRedirectURL: () => 'https://abcdef123456.chromiumapp.org/',
    launchWebAuthFlow: (_opts, cb) => {
      launchCount += 1;
      pendingCb = cb;
    },
  };
  const mockTabs = {
    query: async () => [{ id: 7, windowId: 42 }],
    update: async () => {},
  };
  const mockWindows = {
    update: async (winId) => {
      focusedWindowId = winId;
    },
  };
  const mockFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ key: 'sk-or-v1-dedup-key' }),
  });

  const p1 = connectWithOpenRouter({
    identityApi: mockIdentity,
    tabsApi: mockTabs,
    windowsApi: mockWindows,
    fetchImpl: mockFetch,
  });
  const p2 = connectWithOpenRouter({
    identityApi: mockIdentity,
    tabsApi: mockTabs,
    windowsApi: mockWindows,
    fetchImpl: mockFetch,
  });

  // Give microtasks time to invoke launchWebAuthFlow
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(launchCount, 1);
  assert.equal(focusedWindowId, 42);

  pendingCb('https://abcdef123456.chromiumapp.org/?code=code_once');
  const [k1, k2] = await Promise.all([p1, p2]);
  assert.equal(k1, 'sk-or-v1-dedup-key');
  assert.equal(k2, 'sk-or-v1-dedup-key');

  // Simulate Chrome returning "Only one web auth flow is allowed at a time." from another window
  const prevChrome = globalThis.chrome;
  globalThis.chrome = {
    runtime: { lastError: { message: 'Only one web auth flow is allowed at a time.' } },
  };
  try {
    await assert.rejects(
      () =>
        connectWithOpenRouter({
          identityApi: {
            getRedirectURL: () => 'https://abcdef123456.chromiumapp.org/',
            launchWebAuthFlow: (_opts, cb) => cb(undefined),
          },
          tabsApi: mockTabs,
          windowsApi: mockWindows,
          fetchImpl: mockFetch,
        }),
      (err) => err.code === 'AUTH_FLOW_IN_PROGRESS' && /already open/i.test(err.message)
    );
  } finally {
    if (prevChrome === undefined) {
      delete globalThis.chrome;
    } else {
      globalThis.chrome = prevChrome;
    }
  }
});

test('Path 3: TabSocket Cloud provider routes through managed credits proxy and deducts credits', async () => {
  const authServer = createAuthServer({
    secret: 'cloud-test-secret',
    upstreamApiKey: 'sk-or-server-master-key',
    fetchImpl: async (url, opts) => {
      assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions');
      assert.equal(opts.headers.Authorization, 'Bearer sk-or-server-master-key');
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: 'Hello from TabSocket Cloud!' } }],
        }),
      };
    },
  });

  const serverFetch = createInProcessFetch(authServer);
  const baseUrl = 'http://127.0.0.1:41938';

  const signedUp = await signUp({
    baseUrl,
    email: 'buyer@example.com',
    password: 'password123',
    fetchImpl: serverFetch,
  });
  assert.equal(signedUp.user.credits, 50);

  const settings = {
    ...DEFAULT_SETTINGS,
    activeProvider: 'tabsocket',
    auth: {
      serverUrl: baseUrl,
      token: signedUp.token,
      user: signedUp.user,
    },
  };

  const reply = await callLLM({
    settings,
    systemPrompt: 'Be brief.',
    messages: [{ role: 'user', text: 'Say hi' }],
    fetchImpl: serverFetch,
  });
  assert.equal(reply.text, 'Hello from TabSocket Cloud!');

  // Top up credits and confirm balance reflects 50 - 1 + 500 = 549
  const toppedUp = await topUpCredits({
    baseUrl,
    token: signedUp.token,
    amount: 500,
    fetchImpl: serverFetch,
  });
  assert.equal(toppedUp.user.credits, 549);
});

test('Path 1: MCP config generator outputs valid JSON for Antigravity/Cursor and OpenCode', () => {
  const std = JSON.parse(
    buildMcpConfigSnippet({ target: 'standard', token: 'tok123', port: 41937 })
  );
  assert.equal(std.mcpServers.tabsocket.env.TABSOCKET_BRIDGE_TOKEN, 'tok123');
  assert.equal(std.mcpServers.tabsocket.env.TABSOCKET_BRIDGE_PORT, '41937');

  const oc = JSON.parse(
    buildMcpConfigSnippet({ target: 'opencode', token: 'tok123', port: 41937 })
  );
  assert.equal(oc.mcp.tabsocket.type, 'local');
  assert.equal(oc.mcp.tabsocket.environment.TABSOCKET_BRIDGE_TOKEN, 'tok123');
});
