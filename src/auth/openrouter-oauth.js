/**
 * Official OpenRouter OAuth PKCE flow for Chrome Extensions
 * Uses chrome.identity.launchWebAuthFlow + SHA-256 S256 code challenge
 * to provision a scoped OpenRouter API key in one click.
 */

export const OPENROUTER_AUTH_URL = 'https://openrouter.ai/auth';
export const OPENROUTER_EXCHANGE_URL = 'https://openrouter.ai/api/v1/auth/keys';

export function base64UrlEncode(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function generateCodeVerifier(length = 32) {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

export async function generateCodeChallenge(verifier) {
  const encoded = new TextEncoder().encode(verifier);
  const digest = await crypto.subtle.digest('SHA-256', encoded);
  return base64UrlEncode(new Uint8Array(digest));
}

export function buildOpenRouterAuthUrl({ redirectUrl, codeChallenge }) {
  const url = new URL(OPENROUTER_AUTH_URL);
  url.searchParams.set('callback_url', redirectUrl);
  url.searchParams.set('code_challenge', codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

export function extractAuthCode(redirectedToUrl) {
  const parsed = new URL(redirectedToUrl);
  const error = parsed.searchParams.get('error');
  if (error) {
    throw new Error(`OpenRouter authorization declined: ${error}`);
  }
  const code = parsed.searchParams.get('code');
  if (!code) {
    throw new Error('OpenRouter callback did not include an authorization code.');
  }
  return code;
}

export async function exchangeOpenRouterCode({
  code,
  codeVerifier,
  fetchImpl = fetch,
}) {
  const res = await fetchImpl(OPENROUTER_EXCHANGE_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      code,
      code_verifier: codeVerifier,
      code_challenge_method: 'S256',
    }),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.key) {
    throw new Error(
      data?.error?.message || data?.error || `OpenRouter key exchange failed (${res.status}).`
    );
  }
  return data.key;
}

const inFlightFlows = new WeakMap();

async function focusExistingOpenRouterAuthWindow({
  tabsApi = typeof chrome !== 'undefined' ? chrome.tabs : null,
  windowsApi = typeof chrome !== 'undefined' ? chrome.windows : null,
} = {}) {
  if (!tabsApi?.query) return false;
  try {
    const tabs = await tabsApi.query({ url: 'https://openrouter.ai/auth*' });
    const authTab = Array.isArray(tabs) ? tabs[0] : null;
    if (!authTab) return false;
    if (windowsApi?.update && typeof authTab.windowId === 'number') {
      await windowsApi.update(authTab.windowId, { focused: true }).catch(() => {});
    }
    if (tabsApi.update && typeof authTab.id === 'number') {
      await tabsApi.update(authTab.id, { active: true }).catch(() => {});
    }
    return true;
  } catch {
    return false;
  }
}

export async function connectWithOpenRouter({
  identityApi = typeof chrome !== 'undefined' ? chrome.identity : null,
  tabsApi = typeof chrome !== 'undefined' ? chrome.tabs : null,
  windowsApi = typeof chrome !== 'undefined' ? chrome.windows : null,
  fetchImpl = fetch,
} = {}) {
  if (!identityApi?.launchWebAuthFlow || !identityApi?.getRedirectURL) {
    throw new Error(
      'Chrome identity API unavailable. Reload the extension in chrome://extensions to enable OAuth.'
    );
  }

  // Deduplicate concurrent calls (e.g. double-clicks or clicking both banner & settings)
  // so Chrome never rejects with "Only one web auth flow is allowed at a time."
  const existing = inFlightFlows.get(identityApi);
  if (existing) {
    void focusExistingOpenRouterAuthWindow({ tabsApi, windowsApi });
    return existing;
  }

  const flowPromise = (async () => {
    const codeVerifier = generateCodeVerifier();
    const codeChallenge = await generateCodeChallenge(codeVerifier);
    const redirectUrl = identityApi.getRedirectURL();
    const authUrl = buildOpenRouterAuthUrl({ redirectUrl, codeChallenge });

    const redirectedToUrl = await new Promise((resolve, reject) => {
      identityApi.launchWebAuthFlow({ url: authUrl, interactive: true }, (resultUrl) => {
        if (typeof chrome !== 'undefined' && chrome.runtime?.lastError) {
          const rawMsg = chrome.runtime.lastError.message || 'OpenRouter sign-in failed.';
          if (/only one web auth flow/i.test(rawMsg)) {
            void focusExistingOpenRouterAuthWindow({ tabsApi, windowsApi });
            const err = new Error(
              'An OpenRouter sign-in window is already open. Finish signing in there, or close it and try again.'
            );
            err.code = 'AUTH_FLOW_IN_PROGRESS';
            reject(err);
            return;
          }
          reject(new Error(rawMsg));
          return;
        }
        if (!resultUrl) {
          reject(new Error('OpenRouter sign-in window was closed before completing.'));
          return;
        }
        resolve(resultUrl);
      });
    });

    const code = extractAuthCode(redirectedToUrl);
    const apiKey = await exchangeOpenRouterCode({ code, codeVerifier, fetchImpl });
    return apiKey;
  })();

  inFlightFlows.set(identityApi, flowPromise);
  try {
    return await flowPromise;
  } finally {
    if (inFlightFlows.get(identityApi) === flowPromise) {
      inFlightFlows.delete(identityApi);
    }
  }
}
