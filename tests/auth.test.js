import test from 'node:test';
import assert from 'node:assert/strict';

import { createAuthServer, verifyToken } from '../server/auth-server.js';
import { signUp, logIn, fetchSession, activateLicense } from '../src/auth/client.js';
import { getEntitlements } from '../src/auth/entitlements.js';

function createInProcessFetch(authServer) {
  return async (urlStr, options = {}) => {
    const parsedUrl = new URL(urlStr);
    const headers = {};
    for (const [k, v] of Object.entries(options.headers || {})) {
      headers[k.toLowerCase()] = v;
    }

    return new Promise((resolve) => {
      let statusCode = 200;
      const req = {
        method: options.method || 'GET',
        url: parsedUrl.pathname + parsedUrl.search,
        headers,
        parsedBody: options.body ? JSON.parse(options.body) : {},
      };
      const res = {
        setHeader() {},
        writeHead(code) {
          statusCode = code;
        },
        end(body = '') {
          resolve({
            ok: statusCode >= 200 && statusCode < 300,
            status: statusCode,
            json: async () => JSON.parse(body || '{}'),
          });
        },
      };
      authServer.handleHttpRequest(req, res);
    });
  };
}

test('full auth flow: signup -> login -> session check -> Pro license activation -> entitlements', async () => {
  const authServer = createAuthServer({ secret: 'test-secret-key' });
  const fetchImpl = createInProcessFetch(authServer);
  const baseUrl = 'http://127.0.0.1:41938';

  // 1. Signed-out entitlements
  const guestEnt = getEntitlements(null);
  assert.equal(guestEnt.signedIn, false);
  assert.equal(guestEnt.plan, 'free');
  assert.equal(guestEnt.canUseCliTunnel, false);

  // 2. Sign up
  const signedUp = await signUp({
    baseUrl,
    email: 'founder@tabsocket.local',
    password: 'supersecretpassword',
    name: 'Shakti',
    fetchImpl,
  });
  assert.equal(signedUp.ok, true);
  assert.equal(signedUp.user.plan, 'free');
  assert.ok(verifyToken(signedUp.token, 'test-secret-key'));

  // 3. Reject duplicate signup
  await assert.rejects(
    () =>
      signUp({
        baseUrl,
        email: 'founder@tabsocket.local',
        password: 'supersecretpassword',
        fetchImpl,
      }),
    /already exists/
  );

  // 4. Reject wrong password on login
  await assert.rejects(
    () =>
      logIn({
        baseUrl,
        email: 'founder@tabsocket.local',
        password: 'wrongpassword',
        fetchImpl,
      }),
    /Invalid email or password/
  );

  // 5. Login with correct credentials
  const loggedIn = await logIn({
    baseUrl,
    email: 'founder@tabsocket.local',
    password: 'supersecretpassword',
    fetchImpl,
  });
  assert.equal(loggedIn.user.email, 'founder@tabsocket.local');

  // 6. Verify session endpoint
  const me = await fetchSession({ baseUrl, token: loggedIn.token, fetchImpl });
  assert.equal(me.user.name, 'Shakti');

  // 7. Reject invalid license key
  await assert.rejects(
    () =>
      activateLicense({
        baseUrl,
        token: loggedIn.token,
        licenseKey: 'BAD-KEY',
        fetchImpl,
      }),
    /Invalid license key/
  );

  // 8. Activate demo Pro license key
  const upgraded = await activateLicense({
    baseUrl,
    token: loggedIn.token,
    licenseKey: 'TABSOCKET-PRO-DEMO-2026',
    fetchImpl,
  });
  assert.equal(upgraded.user.plan, 'pro');

  // 9. Pro entitlements unlocked
  const proEnt = getEntitlements({ token: upgraded.token, user: upgraded.user });
  assert.equal(proEnt.signedIn, true);
  assert.equal(proEnt.plan, 'pro');
  assert.equal(proEnt.canUseAutonomousMode, true);
  assert.equal(proEnt.canUseCliTunnel, true);
  assert.equal(proEnt.maxSteps, 40);
});
