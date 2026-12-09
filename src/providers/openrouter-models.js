/**
 * Live OpenRouter model catalog helper.
 * Fetches currently served models from OpenRouter so the dropdown never gets
 * stuck on retired/404 model IDs, while keeping curated top families first.
 */

export const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models';

const FEATURED_PREFIXES = [
  'google/gemini',
  'anthropic/claude',
  'openai/gpt',
  'openai/o',
  'deepseek/',
  'x-ai/grok',
  'qwen/',
  'meta-llama/',
];

const CACHE_TTL_MS = 10 * 60 * 1000;

let cachedCatalog = null;
let cachedAt = 0;
let inFlightFetch = null;

function priorityRank(id) {
  if (id === 'openrouter/auto') return 0;
  for (let i = 0; i < FEATURED_PREFIXES.length; i += 1) {
    if (id.startsWith(FEATURED_PREFIXES[i])) return i + 1;
  }
  return FEATURED_PREFIXES.length + 1;
}

export function buildOpenRouterModelCatalog(rawModels, { limit = 60 } = {}) {
  const list = Array.isArray(rawModels) ? rawModels : [];
  const allLiveIds = new Set();
  const candidates = [];

  for (const item of list) {
    if (!item || typeof item.id !== 'string' || !item.id.trim()) continue;
    const id = item.id.trim();
    allLiveIds.add(id);

    const params = Array.isArray(item.supported_parameters) ? item.supported_parameters : [];
    const supportsTools = id === 'openrouter/auto' || params.includes('tools');
    if (!supportsTools) continue;

    // Exclude specialty batch/free-zero-routing/embedding-only endpoints if obviously non-chat
    if (id.endsWith(':batch') || id.endsWith(':nitro') || id.endsWith(':floor')) continue;

    const inputMods = Array.isArray(item.architecture?.input_modalities)
      ? item.architecture.input_modalities
      : [];
    const hasVision = inputMods.includes('image') || String(item.architecture?.modality || '').includes('image');

    candidates.push({
      id,
      label: item.name || id,
      created: Number(item.created) || 0,
      hasVision,
      rank: priorityRank(id),
    });
  }

  candidates.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    if (a.hasVision !== b.hasVision) return a.hasVision ? -1 : 1;
    return b.created - a.created;
  });

  const models = [];
  const seen = new Set();

  // Always keep OpenRouter Auto at the very top as a 404-proof option
  const autoEntry = candidates.find((c) => c.id === 'openrouter/auto');
  models.push({
    id: 'openrouter/auto',
    label: autoEntry?.label || 'OpenRouter: Auto (Best Available)',
  });
  seen.add('openrouter/auto');
  allLiveIds.add('openrouter/auto');

  for (const c of candidates) {
    if (seen.has(c.id)) continue;
    models.push({ id: c.id, label: c.label });
    seen.add(c.id);
    if (models.length >= limit) break;
  }

  return { models, allLiveIds };
}

export async function fetchOpenRouterModelCatalog({
  fetchImpl = fetch,
  forceRefresh = false,
  url = OPENROUTER_MODELS_URL,
} = {}) {
  const now = Date.now();
  if (!forceRefresh && fetchImpl === fetch && cachedCatalog && now - cachedAt < CACHE_TTL_MS) {
    return cachedCatalog;
  }

  const run = async () => {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) {
      throw new Error(`Failed to load OpenRouter models (${res.status}).`);
    }
    const payload = await res.json();
    const catalog = buildOpenRouterModelCatalog(payload?.data || []);
    if (fetchImpl === fetch) {
      cachedCatalog = catalog;
      cachedAt = Date.now();
    }
    return catalog;
  };

  if (fetchImpl !== fetch) {
    return run();
  }

  if (!inFlightFetch) {
    inFlightFetch = run().finally(() => {
      inFlightFetch = null;
    });
  }
  return inFlightFetch;
}

export function clearOpenRouterModelCache() {
  cachedCatalog = null;
  cachedAt = 0;
  inFlightFetch = null;
}
