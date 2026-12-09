import { DEFAULT_SETTINGS, migrateProviderModel } from '../providers/config.js';

const STORAGE_KEY = 'tabsocket_settings_v1';

export function deepMergeSettings(saved = {}) {
  const mergedProviders = {};
  for (const [id, defaults] of Object.entries(DEFAULT_SETTINGS.providers)) {
    const merged = {
      ...defaults,
      ...(saved.providers?.[id] || {}),
    };
    merged.model = migrateProviderModel(id, merged.model);
    mergedProviders[id] = merged;
  }
  return {
    ...DEFAULT_SETTINGS,
    ...saved,
    auth: {
      ...DEFAULT_SETTINGS.auth,
      ...(saved.auth || {}),
    },
    tunnel: {
      ...DEFAULT_SETTINGS.tunnel,
      ...(saved.tunnel || {}),
    },
    providers: mergedProviders,
  };
}

export async function loadSettings() {
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    const res = await chrome.storage.local.get(STORAGE_KEY);
    return deepMergeSettings(res?.[STORAGE_KEY]);
  }
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return deepMergeSettings(raw ? JSON.parse(raw) : {});
  } catch {
    return deepMergeSettings({});
  }
}

export async function saveSettings(settings) {
  const normalized = deepMergeSettings(settings);
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    await chrome.storage.local.set({ [STORAGE_KEY]: normalized });
    return normalized;
  }
  localStorage.setItem(STORAGE_KEY, JSON.stringify(normalized));
  return normalized;
}
