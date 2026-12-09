/**
 * Client for TabSocket Auth & License API (local dev or production HTTPS backend).
 */

export const DEFAULT_AUTH_URL = 'http://127.0.0.1:41938';

function normalizeUrl(baseUrl) {
  return (baseUrl || DEFAULT_AUTH_URL).trim().replace(/\/+$/, '');
}

async function requestJson(url, options = {}, fetchImpl = fetch) {
  let res;
  try {
    res = await fetchImpl(url, options);
  } catch (err) {
    throw new Error(
      `Cannot reach auth server at ${url}. Start it with "npm run auth-server" or update your Auth Server URL.`
    );
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `Auth request failed (${res.status})`);
  }
  return data;
}

export async function signUp({ baseUrl, email, password, name, fetchImpl = fetch }) {
  return requestJson(
    `${normalizeUrl(baseUrl)}/api/auth/signup`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, name }),
    },
    fetchImpl
  );
}

export async function logIn({ baseUrl, email, password, fetchImpl = fetch }) {
  return requestJson(
    `${normalizeUrl(baseUrl)}/api/auth/login`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    },
    fetchImpl
  );
}

export async function fetchSession({ baseUrl, token, fetchImpl = fetch }) {
  if (!token) throw new Error('No session token.');
  return requestJson(
    `${normalizeUrl(baseUrl)}/api/auth/me`,
    {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    },
    fetchImpl
  );
}

export async function activateLicense({ baseUrl, token, licenseKey, fetchImpl = fetch }) {
  if (!token) throw new Error('Sign in first to activate a license key.');
  return requestJson(
    `${normalizeUrl(baseUrl)}/api/license/activate`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ licenseKey }),
    },
    fetchImpl
  );
}

export async function topUpCredits({ baseUrl, token, amount = 500, fetchImpl = fetch }) {
  if (!token) throw new Error('Sign in first to add credits.');
  return requestJson(
    `${normalizeUrl(baseUrl)}/api/credits/topup`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ amount }),
    },
    fetchImpl
  );
}
