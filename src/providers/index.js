import { PROVIDERS, getEffectiveBaseUrl, getEffectiveModel } from './config.js';
import { callGemini } from './gemini.js';
import { callOpenAICompatible } from './openai.js';
import { callAnthropic } from './anthropic.js';

export { PROVIDERS, DEFAULT_SETTINGS, getEffectiveBaseUrl, getEffectiveModel } from './config.js';

/**
 * Unified entry point to invoke whichever provider is currently selected.
 */
export async function callLLM({
  settings,
  providerId = settings.activeProvider,
  systemPrompt,
  messages,
  tools,
  signal,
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
