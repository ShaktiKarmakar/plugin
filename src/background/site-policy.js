/**
 * User-controlled site rules. Unlike a hidden server-side blocklist, every rule lives in
 * the user's own Chrome storage, is visible in Settings, and can be changed at any time.
 *
 * Modes:
 *   allow      — every tool runs without asking
 *   ask        — reading is automatic; actions ask once per session per site
 *                (dangerous tools such as javascript_exec / file_upload ask every time)
 *   read_only  — reading is allowed; every action is refused
 *   block      — nothing runs on the site, and navigation to it is refused
 */

export const SITE_RULES_KEY = 'tabsocket_site_rules_v1';
export const SITE_MODES = ['allow', 'ask', 'read_only', 'block'];

export const DEFAULT_SITE_RULES = {
  // Default for sites without a rule, for external agents (MCP). The side panel keeps its
  // own Safe Auto / Ask / Autonomous mode and only honours read_only and block rules.
  mcpDefault: 'ask',
  rules: [],
};

/** Normalise "https://www.Example.com/x", "*.example.com" or "example.com" to a rule site. */
export function normaliseSite(input) {
  let s = String(input || '').trim().toLowerCase();
  if (!s) return '';
  const wildcard = s.startsWith('*.');
  if (wildcard) s = s.slice(2);
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(s)) {
    try {
      s = new URL(s).hostname;
    } catch {
      return '';
    }
  }
  s = s.split('/')[0].split(':')[0].replace(/\.$/, '');
  if (!/^[a-z0-9.-]+$/.test(s) || s.startsWith('.') || s.includes('..')) return '';
  return wildcard ? `*.${s}` : s;
}

export function hostOf(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Loopback and reserved local-development names are trusted by default. ".local" and
 * ".internal" are not: those are real machines on home and company networks.
 */
export function isLocalDevHost(host) {
  if (!host) return false;
  if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1') return true;
  if (/^127\.\d+\.\d+\.\d+$/.test(host)) return true;
  return /\.(localhost|test|lndo\.site|ddev\.site)$/.test(host);
}

/**
 * Find the rule for a host. A plain "example.com" rule covers example.com and its
 * subdomains; "*.example.com" covers only subdomains. The most specific rule wins.
 */
export function findRule(rules, host) {
  if (!host) return null;
  let best = null;
  let bestLen = -1;
  for (const rule of rules || []) {
    const site = normaliseSite(rule.site);
    if (!site || !SITE_MODES.includes(rule.mode)) continue;
    const wildcard = site.startsWith('*.');
    const base = wildcard ? site.slice(2) : site;
    const matches = wildcard
      ? host.endsWith(`.${base}`)
      : host === base || host.endsWith(`.${base}`);
    if (!matches) continue;
    const len = base.length + (host === base ? 1 : 0); // exact host beats parent domain
    if (len > bestLen) {
      best = { ...rule, site };
      bestLen = len;
    }
  }
  return best;
}

export function effectiveMode(policy, host, { forPanel = false } = {}) {
  if (!host) return { mode: 'allow', source: 'no-site' };
  const rule = findRule(policy?.rules, host);
  if (rule) return { mode: rule.mode, source: `rule:${rule.site}` };
  if (forPanel) return { mode: 'allow', source: 'side-panel' };
  if (isLocalDevHost(host)) return { mode: 'allow', source: 'local-dev' };
  const def = SITE_MODES.includes(policy?.mcpDefault) ? policy.mcpDefault : 'ask';
  return { mode: def, source: 'default' };
}

/**
 * Decide what happens to a tool call.
 * @returns {{ action: 'run' } | { action: 'deny', reason: string } | { action: 'prompt', every: boolean }}
 */
export function decide({ mode, category, sessionApproved = false }) {
  if (mode === 'block') {
    return { action: 'deny', reason: 'block' };
  }
  if (category === 'read') return { action: 'run' };
  if (mode === 'read_only') return { action: 'deny', reason: 'read_only' };
  if (mode === 'allow') return { action: 'run' };
  // ask
  if (category === 'dangerous') return { action: 'prompt', every: true };
  if (sessionApproved) return { action: 'run' };
  return { action: 'prompt', every: false };
}

export function denialMessage(reason, host, source) {
  const where = source?.startsWith('rule:') ? ` (rule "${source.slice(5)}")` : '';
  if (reason === 'block') {
    return `The user has blocked ${host} in TabSocket site permissions${where}. Do not retry on this site; ask the user if they want to change the rule.`;
  }
  if (reason === 'read_only') {
    return `The user has set ${host} to read-only in TabSocket site permissions${where}. Reading tools work; clicks, typing, navigation and scripts are refused. Ask the user to allow actions if needed.`;
  }
  if (reason === 'denied') return `The user denied this action on ${host}.`;
  if (reason === 'timeout') return `The approval request for ${host} timed out without an answer. Ask the user before retrying.`;
  return `Action on ${host} was not allowed.`;
}

/** Add or replace a rule, returning a new policy object. */
export function upsertRule(policy, site, mode) {
  const norm = normaliseSite(site);
  if (!norm || !SITE_MODES.includes(mode)) throw new Error(`Invalid site rule: ${site} → ${mode}`);
  const rules = (policy?.rules || []).filter((r) => normaliseSite(r.site) !== norm);
  rules.push({ site: norm, mode, updated: new Date().toISOString() });
  rules.sort((a, b) => a.site.localeCompare(b.site));
  return { ...DEFAULT_SITE_RULES, ...policy, rules };
}

export function removeRule(policy, site) {
  const norm = normaliseSite(site);
  return { ...DEFAULT_SITE_RULES, ...policy, rules: (policy?.rules || []).filter((r) => normaliseSite(r.site) !== norm) };
}
