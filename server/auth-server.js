#!/usr/bin/env node
/**
 * TabSocket Auth & License Server (zero external dependencies)
 *
 * Provides:
 *  - POST /api/auth/signup         (email + password -> signed HMAC token + user profile + starter credits)
 *  - POST /api/auth/login          (email + password -> signed HMAC token + user profile)
 *  - GET  /api/auth/me             (validate Bearer token -> current user, plan & credits)
 *  - POST /api/license/activate    (activate Pro license key for signed-in user, +1000 credits)
 *  - POST /api/credits/topup       (add demo credits locally / wire Stripe webhook in prod)
 *  - POST /api/v1/chat/completions (managed AI proxy deducting credits, forwarding via TABSOCKET_UPSTREAM_API_KEY)
 *  - GET  /api/health              (server status)
 *
 * Designed for instant local testing in Chrome and easy deployment behind HTTPS
 * with Stripe or Lemon Squeezy webhooks when ready to sell.
 */

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_PORT = Number(process.env.TABSOCKET_AUTH_PORT) || 41938;
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_SECRET = process.env.TABSOCKET_AUTH_SECRET || 'tabsocket-dev-secret-change-in-prod';

const DEMO_LICENSE_KEYS = new Set([
  'TABSOCKET-PRO-DEMO-2026',
  'TABSOCKET-PRO-FOUNDER-001',
]);

function base64UrlEncode(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function base64UrlDecode(str) {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (str.length % 4)) % 4);
  return Buffer.from(padded, 'base64').toString('utf8');
}

export function signToken(payload, secret = DEFAULT_SECRET, ttlSeconds = 60 * 60 * 24 * 30) {
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const now = Math.floor(Date.now() / 1000);
  const body = base64UrlEncode(
    JSON.stringify({
      ...payload,
      iat: now,
      exp: now + ttlSeconds,
    })
  );
  const sig = crypto
    .createHmac('sha256', secret)
    .update(`${header}.${body}`)
    .digest('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
  return `${header}.${body}.${sig}`;
}

export function verifyToken(token, secret = DEFAULT_SECRET) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(`${header}.${body}`)
    .digest('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');

  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  try {
    const decoded = JSON.parse(base64UrlDecode(body));
    if (decoded.exp && decoded.exp < Math.floor(Date.now() / 1000)) return null;
    return decoded;
  } catch {
    return null;
  }
}

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const derived = crypto.pbkdf2Sync(password, salt, 100000, 32, 'sha256').toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, stored) {
  const [salt, hash] = String(stored || '').split(':');
  if (!salt || !hash) return false;
  const derived = crypto.pbkdf2Sync(password, salt, 100000, 32, 'sha256').toString('hex');
  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(derived, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1024 * 1024) {
        reject(new Error('Body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

export function createAuthServer({
  port = DEFAULT_PORT,
  host = DEFAULT_HOST,
  secret = DEFAULT_SECRET,
  dbFile = null,
  upstreamApiKey = process.env.TABSOCKET_UPSTREAM_API_KEY || '',
  upstreamBaseUrl = (process.env.TABSOCKET_UPSTREAM_BASE_URL || 'https://openrouter.ai/api/v1').replace(/\/+$/, ''),
  fetchImpl = fetch,
} = {}) {
  let users = new Map();

  function loadDb() {
    if (!dbFile || !fs.existsSync(dbFile)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
      users = new Map(Object.entries(parsed.users || {}));
    } catch {
      users = new Map();
    }
  }

  function saveDb() {
    if (!dbFile) return;
    fs.mkdirSync(path.dirname(dbFile), { recursive: true });
    fs.writeFileSync(
      dbFile,
      JSON.stringify({ users: Object.fromEntries(users.entries()) }, null, 2)
    );
  }

  loadDb();

  function sanitizeUser(u) {
    return {
      id: u.id,
      email: u.email,
      name: u.name || u.email.split('@')[0],
      plan: u.plan || 'free',
      credits: typeof u.credits === 'number' ? u.credits : 50,
      licenseKey: u.licenseKey || null,
      createdAt: u.createdAt,
    };
  }

  function getAuthUser(req) {
    const authHeader = req.headers?.authorization || req.headers?.Authorization || '';
    const match = String(authHeader).match(/^Bearer\s+(.+)$/i);
    if (!match) return null;
    const decoded = verifyToken(match[1].trim(), secret);
    if (!decoded?.email) return null;
    return users.get(decoded.email.toLowerCase()) || null;
  }

  async function handleHttpRequest(req, res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url || '/', `http://${host}:${port}`);

    if (url.pathname === '/api/health' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, service: 'tabsocket-auth', users: users.size });
      return;
    }

    if (url.pathname === '/api/auth/signup' && req.method === 'POST') {
      try {
        const body = req.parsedBody ?? (await readJsonBody(req));
        const email = String(body.email || '').trim().toLowerCase();
        const password = String(body.password || '');
        const name = String(body.name || '').trim();

        if (!email || !email.includes('@')) {
          sendJson(res, 400, { ok: false, error: 'Enter a valid email address.' });
          return;
        }
        if (password.length < 6) {
          sendJson(res, 400, { ok: false, error: 'Password must be at least 6 characters.' });
          return;
        }
        if (users.has(email)) {
          sendJson(res, 409, { ok: false, error: 'An account with this email already exists.' });
          return;
        }

        const user = {
          id: `usr_${crypto.randomBytes(8).toString('hex')}`,
          email,
          name: name || email.split('@')[0],
          passwordHash: hashPassword(password),
          plan: 'free',
          credits: 50,
          licenseKey: null,
          createdAt: new Date().toISOString(),
        };
        users.set(email, user);
        saveDb();

        const token = signToken({ sub: user.id, email: user.email, plan: user.plan }, secret);
        sendJson(res, 201, { ok: true, token, user: sanitizeUser(user) });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message });
      }
      return;
    }

    if (url.pathname === '/api/auth/login' && req.method === 'POST') {
      try {
        const body = req.parsedBody ?? (await readJsonBody(req));
        const email = String(body.email || '').trim().toLowerCase();
        const password = String(body.password || '');

        const user = users.get(email);
        if (!user || !verifyPassword(password, user.passwordHash)) {
          sendJson(res, 401, { ok: false, error: 'Invalid email or password.' });
          return;
        }

        const token = signToken({ sub: user.id, email: user.email, plan: user.plan }, secret);
        sendJson(res, 200, { ok: true, token, user: sanitizeUser(user) });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message });
      }
      return;
    }

    if (url.pathname === '/api/auth/me' && req.method === 'GET') {
      const user = getAuthUser(req);
      if (!user) {
        sendJson(res, 401, { ok: false, error: 'Session expired or unauthorized.' });
        return;
      }
      sendJson(res, 200, { ok: true, user: sanitizeUser(user) });
      return;
    }

    if (url.pathname === '/api/license/activate' && req.method === 'POST') {
      const user = getAuthUser(req);
      if (!user) {
        sendJson(res, 401, { ok: false, error: 'Sign in first to activate a license key.' });
        return;
      }
      try {
        const body = req.parsedBody ?? (await readJsonBody(req));
        const key = String(body.licenseKey || '').trim().toUpperCase();
        const isValidFormat = DEMO_LICENSE_KEYS.has(key) || /^TABSOCKET-PRO-[A-Z0-9]{4,}-[A-Z0-9]{3,}$/.test(key);
        if (!isValidFormat) {
          sendJson(res, 400, {
            ok: false,
            error: 'Invalid license key. Expected format: TABSOCKET-PRO-XXXX-XXXX (or use TABSOCKET-PRO-DEMO-2026 to test).',
          });
          return;
        }

        user.plan = 'pro';
        user.licenseKey = key;
        user.credits = (typeof user.credits === 'number' ? user.credits : 0) + 1000;
        users.set(user.email, user);
        saveDb();

        const token = signToken({ sub: user.id, email: user.email, plan: user.plan }, secret);
        sendJson(res, 200, { ok: true, token, user: sanitizeUser(user) });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message });
      }
      return;
    }

    if (url.pathname === '/api/credits/topup' && req.method === 'POST') {
      const user = getAuthUser(req);
      if (!user) {
        sendJson(res, 401, { ok: false, error: 'Sign in first to add credits.' });
        return;
      }
      try {
        const body = req.parsedBody ?? (await readJsonBody(req));
        const amount = Math.max(1, Math.min(10000, Number(body.amount) || 500));
        user.credits = (typeof user.credits === 'number' ? user.credits : 0) + amount;
        users.set(user.email, user);
        saveDb();
        sendJson(res, 200, { ok: true, user: sanitizeUser(user) });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message });
      }
      return;
    }

    if (url.pathname === '/api/v1/chat/completions' && req.method === 'POST') {
      const user = getAuthUser(req);
      if (!user) {
        sendJson(res, 401, {
          error: { message: 'Sign in to your TabSocket account to use Managed Cloud Credits.' },
        });
        return;
      }

      const currentCredits = typeof user.credits === 'number' ? user.credits : 0;
      if (currentCredits < 1) {
        sendJson(res, 402, {
          error: { message: 'Out of TabSocket Cloud credits. Top up in Account settings or switch to BYOK/OpenRouter.' },
        });
        return;
      }

      if (!upstreamApiKey) {
        sendJson(res, 503, {
          error: {
            message:
              'Managed Cloud proxy is running, but TABSOCKET_UPSTREAM_API_KEY is not set on the server. Start the server with TABSOCKET_UPSTREAM_API_KEY=<openrouter-or-openai-key> npm run auth-server.',
          },
        });
        return;
      }

      try {
        const body = req.parsedBody ?? (await readJsonBody(req));
        const upstreamRes = await fetchImpl(`${upstreamBaseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${upstreamApiKey}`,
            'HTTP-Referer': 'https://tabsocket.local',
            'X-Title': 'TabSocket Cloud',
          },
          body: JSON.stringify(body),
        });

        const upstreamData = await upstreamRes.json().catch(() => ({}));
        if (!upstreamRes.ok) {
          sendJson(res, upstreamRes.status, upstreamData);
          return;
        }

        const cost = 1;
        user.credits = Math.max(0, currentCredits - cost);
        users.set(user.email, user);
        saveDb();

        res.setHeader('X-TabSocket-Credits-Remaining', String(user.credits));
        sendJson(res, 200, upstreamData);
      } catch (err) {
        sendJson(res, 502, {
          error: { message: `Managed Cloud upstream error: ${err.message}` },
        });
      }
      return;
    }

    sendJson(res, 404, { ok: false, error: 'Not found' });
  }

  const server = http.createServer(handleHttpRequest);

  return {
    server,
    handleHttpRequest,
    start() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          const addr = server.address();
          resolve({ host, port: addr.port });
        });
      });
    },
    stop() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

const isMain =
  typeof process !== 'undefined' &&
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'));

if (isMain) {
  const dbPath = path.resolve(process.cwd(), '.data/auth-db.json');
  const authServer = createAuthServer({ dbFile: dbPath });
  authServer
    .start()
    .then(({ host, port }) => {
      console.log(`[TabSocket Auth] Running at http://${host}:${port}`);
      console.log(`[TabSocket Auth] Demo Pro License Key: TABSOCKET-PRO-DEMO-2026`);
    })
    .catch((err) => {
      console.error(`[TabSocket Auth] Failed to start: ${err.message}`);
      process.exit(1);
    });
}
