import { PROVIDERS, getEffectiveBaseUrl, getEffectiveModel } from './config.js';
import { callGemini } from './gemini.js';
import { callOpenAICompatible } from './openai.js';
import { callAnthropic } from './anthropic.js';

export { PROVIDERS, DEFAULT_SETTINGS, getEffectiveBaseUrl, getEffectiveModel } from './config.js';

const RETRY_STATUS = new Set([408, 409, 429, 500, 502, 503, 504, 529]);
const MAX_RETRIES = 3;

function retryable(err) {
  if (err?.name === 'AbortError') return false;
  if (typeof err?.status === 'number') return RETRY_STATUS.has(err.status);
  return err instanceof TypeError; // fetch network failure
}

const pause = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException('Aborted by user', 'AbortError'));
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new DOMException('Aborted by user', 'AbortError')); }, { once: true });
  });

/**
 * Calls the selected provider, retrying rate limits, overload and network failures with backoff.
 * onTextDelta turns on streaming where the provider supports it; onStreamReset tells the caller
 * to discard text streamed by an attempt that then failed.
 */
export async function callLLM({ onTextDelta, onStreamReset, onRetry, retryDelayMs = 1000, ...request }) {
  for (let attempt = 0; ; attempt++) {
    let streamed = false;
    const delta = onTextDelta
      ? (text) => {
          streamed = true;
          onTextDelta(text);
        }
      : undefined;
    try {
      return await callProvider({ ...request, onTextDelta: delta });
    } catch (err) {
      if (attempt >= MAX_RETRIES || !retryable(err) || request.signal?.aborted) throw err;
      if (streamed) onStreamReset?.();
      const wait = Math.min(err.retryAfterMs || retryDelayMs * 2 ** attempt, 30000);
      onRetry?.({ attempt: attempt + 1, waitMs: wait, error: err });
      await pause(wait, request.signal);
    }
  }
}

async function callProvider({
  settings,
  providerId = settings.activeProvider,
  systemPrompt,
  messages,
  tools,
  signal,
  onTextDelta,
  fetchImpl = fetch,
}) {
  const providerCfg = settings.providers?.[providerId];
  if (!providerCfg) {
    throw new Error(`Unknown provider: ${providerId}`);
  }

  const apiKey = (providerCfg.apiKey || '').trim();
  const model = getEffectiveModel(settings, providerId);
  const baseUrl = getEffectiveBaseUrl(settings, providerId);

  if (!model) {
    throw new Error(`No model selected for ${PROVIDERS[providerId]?.name || providerId}.`);
  }

  switch (providerId) {
    case 'tabsocket': {
      const sessionToken = (settings.auth?.token || '').trim();
      if (!sessionToken) {
        throw new Error('Sign in to your TabSocket account to use TabSocket Cloud credits.');
      }
      const authOrigin = (settings.auth?.serverUrl || 'http://127.0.0.1:41938').trim().replace(/\/+$/, '');
      const cloudBaseUrl = (providerCfg.baseUrl || '').trim().replace(/\/+$/, '') || `${authOrigin}/api/v1`;
      return callOpenAICompatible({
        providerName: 'TabSocket Cloud',
        apiKey: sessionToken,
        baseUrl: cloudBaseUrl,
        model,
        systemPrompt,
        messages,
        tools,
        signal,
        fetchImpl,
      });
    }

    case 'gemini':
      return callGemini({
        apiKey,
        baseUrl,
        model,
        systemPrompt,
        messages,
        tools,
        signal,
        fetchImpl,
      });

    case 'openai':
      return callOpenAICompatible({
        providerName: 'OpenAI',
        onTextDelta,
        apiKey,
        baseUrl,
        model,
        systemPrompt,
        messages,
        tools,
        signal,
        fetchImpl,
      });

    case 'openrouter':
      return callOpenAICompatible({
        providerName: 'OpenRouter',
        onTextDelta,
        apiKey,
        baseUrl,
        model,
        systemPrompt,
        messages,
        tools,
        extraHeaders: {
          'HTTP-Referer': 'https://tabsocket.local',
          'X-Title': 'TabSocket',
        },
        signal,
        fetchImpl,
      });

    case 'anthropic':
      return callAnthropic({
        onTextDelta,
        apiKey,
        baseUrl,
        model,
        systemPrompt,
        messages,
        tools,
        signal,
        fetchImpl,
      });

    default:
      throw new Error(`Unsupported provider: ${providerId}`);
  }
}
