export const DEPRECATED_MODEL_MIGRATIONS = {
  openrouter: {
    'google/gemini-2.5-flash': 'openrouter/auto',
    'google/gemini-2.5-pro': 'google/gemini-4-neon',
    'deepseek/deepseek-chat': 'deepseek/deepseek-v4.1-flash',
  },
  tabsocket: {
    'google/gemini-2.5-flash': 'openrouter/auto',
    'google/gemini-2.5-pro': 'google/gemini-4-neon',
  },
  anthropic: {
    'claude-sonnet-4-20250514': 'claude-sonnet-5-5',
    'claude-3-7-sonnet-latest': 'claude-sonnet-5-5',
    'claude-3-5-haiku-latest': 'claude-haiku-5-5',
  },
};

export function migrateProviderModel(providerId, modelId) {
  if (!modelId) return modelId;
  return DEPRECATED_MODEL_MIGRATIONS[providerId]?.[modelId] || modelId;
}

export const PROVIDERS = {
  tabsocket: {
    id: 'tabsocket',
    name: 'TabSocket Cloud',
    usesAccountAuth: true,
    defaultBaseUrl: 'http://127.0.0.1:41938/api/v1',
    defaultModel: 'openrouter/auto',
    models: [
      { id: 'openrouter/auto', label: 'Auto (Best Available · Managed)' },
      { id: 'google/gemini-4-hydrogen', label: 'Gemini 4 Hydrogen (Managed)' },
      { id: 'google/gemini-4-neon', label: 'Gemini 4 Neon (Managed)' },
      { id: 'openai/gpt-5.4', label: 'GPT-5.4 (Managed)' },
      { id: 'anthropic/claude-sonnet-5', label: 'Claude Sonnet 5 (Managed)' },
    ],
    apiKeyPlaceholder: 'Uses your signed-in TabSocket account',
    keyHelpUrl: '',
  },
  gemini: {
    id: 'gemini',
    name: 'Google Gemini',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    defaultModel: 'gemini-2.5-flash',
    models: [
      { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash (Fast & Vision)' },
      { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro (Deep Reasoning)' },
      { id: 'gemini-2.0-flash', label: 'Gemini 2.0 Flash' },
    ],
    apiKeyPlaceholder: 'AIza...',
    keyHelpUrl: 'https://aistudio.google.com/apikey',
  },
  openai: {
    id: 'openai',
    name: 'OpenAI',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4.1-mini',
    models: [
      { id: 'gpt-4.1-mini', label: 'GPT-4.1 Mini (Fast & Vision)' },
      { id: 'gpt-4.1', label: 'GPT-4.1 (Flagship)' },
      { id: 'gpt-4o', label: 'GPT-4o' },
      { id: 'o4-mini', label: 'o4-mini (Reasoning)' },
    ],
    apiKeyPlaceholder: 'sk-...',
    keyHelpUrl: 'https://platform.openai.com/api-keys',
  },
  openrouter: {
    id: 'openrouter',
    name: 'OpenRouter',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'openrouter/auto',
    models: [
      { id: 'openrouter/auto', label: 'OpenRouter: Auto (Best Available)' },
      { id: 'google/gemini-4-hydrogen', label: 'Google: Gemini 4 Hydrogen (Fast)' },
      { id: 'google/gemini-4-neon', label: 'Google: Gemini 4 Neon' },
      { id: 'google/gemini-4-argon', label: 'Google: Gemini 4 Argon' },
      { id: 'anthropic/claude-sonnet-5', label: 'Anthropic: Claude Sonnet 5' },
      { id: 'openai/gpt-5.4', label: 'OpenAI: GPT-5.4' },
      { id: 'deepseek/deepseek-v4.1-flash', label: 'DeepSeek: V4.1 Flash' },
    ],
    apiKeyPlaceholder: 'sk-or-v1-...',
    keyHelpUrl: 'https://openrouter.ai/keys',
  },
  anthropic: {
    id: 'anthropic',
    name: 'Anthropic',
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-opus-5-5',
    models: [
      { id: 'claude-opus-5-5', label: 'Claude Opus 5.5 (Recommended)' },
      { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5 (Fast)' },
      { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5 (Cheapest)' },
      { id: 'claude-fable-5-2', label: 'Claude Fable 5.2 (Most capable)' },
    ],
    apiKeyPlaceholder: 'sk-ant-...',
    keyHelpUrl: 'https://platform.claude.com/settings/keys',
  },
};

export const DEFAULT_SETTINGS = {
  activeProvider: 'gemini',
  permissionMode: 'safe_auto', // 'ask' | 'safe_auto' | 'auto'
  maxSteps: 15,
  autoAttachPage: true,
  trustedInput: true, // use chrome.debugger (CDP) for real mouse/keyboard events
  showAgentCursor: true, // visible agent cursor + live page glow with a Stop button
  agentTabPlacement: 'current', // 'current' (tab group in the user's window) | 'separate' (unfocused agent window)
  onSessionEnd: 'ungroup', // 'ungroup' | 'close' | 'keep'
  systemPrompt: '',
  auth: {
    serverUrl: 'http://127.0.0.1:41938',
    token: '',
    user: null,
  },
  tunnel: {
    enabled: false,
    url: 'http://127.0.0.1:41937',
    token: '', // generated per install (service worker onInstalled, or Generate in Settings)
    browserName: '', // shown to CLIs when several browsers/profiles are connected
  },
  providers: {
    tabsocket: {
      apiKey: '',
      model: PROVIDERS.tabsocket.defaultModel,
      customModel: '',
      baseUrl: '',
    },
    gemini: {
      apiKey: '',
      model: PROVIDERS.gemini.defaultModel,
      customModel: '',
      baseUrl: '',
    },
    openai: {
      apiKey: '',
      model: PROVIDERS.openai.defaultModel,
      customModel: '',
      baseUrl: '',
    },
    openrouter: {
      apiKey: '',
      model: PROVIDERS.openrouter.defaultModel,
      customModel: '',
      baseUrl: '',
    },
    anthropic: {
      apiKey: '',
      model: PROVIDERS.anthropic.defaultModel,
      customModel: '',
      baseUrl: '',
    },
  },
};

export function getEffectiveModel(settings, providerId = settings.activeProvider) {
  const cfg = settings.providers?.[providerId] || {};
  const custom = (cfg.customModel || '').trim();
  if (custom) return custom;
  const rawModel = cfg.model || PROVIDERS[providerId]?.defaultModel || '';
  return migrateProviderModel(providerId, rawModel);
}

export function getEffectiveBaseUrl(settings, providerId = settings.activeProvider) {
  const cfg = settings.providers?.[providerId] || {};
  const custom = (cfg.baseUrl || '').trim().replace(/\/+$/, '');
  return custom || PROVIDERS[providerId]?.defaultBaseUrl || '';
}
