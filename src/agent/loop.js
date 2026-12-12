import { callLLM } from '../providers/index.js';
import {
  BROWSER_TOOLS,
  DEFAULT_SYSTEM_PROMPT,
  needsUserApproval,
} from '../tools/definitions.js';

// Tools that need a local file system (MCP bridge) are not offered to the side panel model.
const PANEL_TOOLS = BROWSER_TOOLS.filter((t) => !t.mcpOnly);
const TAKES_TAB = new Set(PANEL_TOOLS.filter((t) => t.parameters?.properties?.tab_id).map((t) => t.name));
// Tools whose result names the tab the run should follow from then on.
const MOVES_PIN = new Set(['switch_tab', 'tabs_create']);

const IMAGE_KEEP = 3;
const IMAGE_PRUNE_AT = 8;

/**
 * Drops screenshots from old tool results, in batches so the request prefix (and with it the
 * provider's prompt cache) changes rarely. Not used for Anthropic: there the server clears old
 * tool results, because editing earlier turns invalidates the model's thinking blocks.
 */
export function pruneOldImages(messages, { keep = IMAGE_KEEP, pruneAt = IMAGE_PRUNE_AT } = {}) {
  const withImage = messages.filter((m) => m.role === 'tool' && m.image);
  if (withImage.length < pruneAt) return 0;
  const drop = withImage.slice(0, withImage.length - keep);
  for (const m of drop) {
    delete m.image;
    m.content = `${m.content}\n[The screenshot from this step was removed to save space. Take a new one if you need it.]`;
  }
  return drop.length;
}

function movedTabId(content) {
  const text = String(content || '');
  if (/"ok":\s*false/.test(text)) return null;
  const m = text.match(/"tab_id":\s*(\d+)/);
  return m ? Number(m[1]) : null;
}

function closedTabIds(content) {
  const text = String(content || '')
    .replace(/^<untrusted_webpage_content>\n/, '')
    .replace(/\n<\/untrusted_webpage_content>$/, '');
  try {
    const parsed = JSON.parse(text);
    if (!parsed?.ok || !Array.isArray(parsed.closed)) return [];
    return parsed.closed.map((t) => t?.tab_id).filter((id) => typeof id === 'number');
  } catch {
    return [];
  }
}

/**
 * Multi-step agentic browser loop.
 * Decoupled from Chrome globals via callbacks so it is easy to test in Node and run in Side Panel.
 *
 * - pinnedTabId: the run stays on this tab even if the user looks at another one. It moves only
 *   when the model itself switches or opens a tab.
 * - checkPolicy(name, args): the user's site rules, the same ones MCP agents obey. Returns
 *   { action: 'run' | 'prompt' | 'deny', host, every }.
 * - requestApproval(toolCall, { host, sitePrompt }) resolves to 'allow' | 'allow_all' |
 *   'allow_site' | 'deny'. allowSite(host) stores an "always allow" rule.
 */
export async function runAgentLoop({
  settings,
  messages,
  executeTool,
  requestApproval,
  checkPolicy,
  allowSite,
  pinnedTabId = null,
  onAssistantMessage,
  onTextDelta,
  onStreamReset,
  onRetry,
  onToolStart,
  onToolEnd,
  signal,
  callLLMImpl = callLLM,
}) {
  const maxSteps = Math.max(1, Math.min(40, Number(settings.maxSteps) || 15));
  const systemPrompt = settings.systemPrompt?.trim()
    ? `${DEFAULT_SYSTEM_PROMPT}\n\nAdditional user instructions:\n${settings.systemPrompt.trim()}`
    : DEFAULT_SYSTEM_PROMPT;

  let allowAllThisRun = false;
  const approvedHosts = new Set();
  let pin = typeof pinnedTabId === 'number' ? pinnedTabId : null;
  let steps = 0;

  const aborted = () => new DOMException('Aborted by user', 'AbortError');
  const pushResult = (tc, content, extra = {}) => {
    const toolMsg = { role: 'tool', toolCallId: tc.id, name: tc.name, content, ...extra };
    messages.push(toolMsg);
    return toolMsg;
  };

  while (steps < maxSteps) {
    if (signal?.aborted) throw aborted();

    steps += 1;
    if (settings.activeProvider !== 'anthropic') pruneOldImages(messages);

    const response = await callLLMImpl({
      settings,
      systemPrompt,
      messages,
      tools: PANEL_TOOLS,
      signal,
      onTextDelta,
      onStreamReset,
      onRetry,
    });

    const assistantMsg = {
      role: 'assistant',
      text: response.text || '',
      ...(response.toolCalls?.length ? { toolCalls: response.toolCalls } : {}),
      ...(response.raw || {}),
    };

    messages.push(assistantMsg);
    onAssistantMessage?.(assistantMsg, response.usage);

    if (!response.toolCalls || response.toolCalls.length === 0) {
      return { status: 'completed', steps };
    }

    const answered = new Set();
    try {
      for (const tc of response.toolCalls) {
        if (signal?.aborted) throw aborted();

        if (tc.invalid) {
          const content = JSON.stringify({ ok: false, error: tc.invalid });
          pushResult(tc, content, { isError: true });
          answered.add(tc.id);
          onToolEnd?.(tc, { ok: false, error: tc.invalid, content });
          continue;
        }

        const args = { ...(tc.arguments || {}) };
        const hasExplicitTabs = typeof args.tab_id === 'number' || (Array.isArray(args.tab_ids) && args.tab_ids.length > 0);
        if (pin !== null && TAKES_TAB.has(tc.name) && !hasExplicitTabs) args.tab_id = pin;

        const policy = (checkPolicy && (await checkPolicy(tc.name, args).catch(() => null))) || { action: 'run' };
        const siteAsks = policy.action === 'prompt' && (policy.every || !approvedHosts.has(policy.host));
        const modeAsks = !allowAllThisRun && needsUserApproval(tc.name, settings.permissionMode, args);

        let approved = true;
        if ((siteAsks || modeAsks) && requestApproval) {
          const decision = await requestApproval(tc, { host: policy.host || '', sitePrompt: siteAsks });
          approved = decision === true || ['allow', 'allow_all', 'allow_site'].includes(decision);
          if (decision === 'allow_all') allowAllThisRun = true;
          if (approved && policy.host) approvedHosts.add(policy.host);
          if (decision === 'allow_site' && policy.host) await allowSite?.(policy.host);
        }

        if (!approved) {
          const deniedContent = JSON.stringify({
            ok: false,
            denied: true,
            message: 'User denied permission to run this action.',
          });
          pushResult(tc, deniedContent, { isError: true });
          answered.add(tc.id);
          onToolEnd?.(tc, { ok: false, denied: true, content: deniedContent });
          continue;
        }

        onToolStart?.(tc);

        try {
          const result = await executeTool(tc.name, args);
          const toolMsg = pushResult(tc, result?.content ?? JSON.stringify({ ok: true }), result?.image ? { image: result.image } : {});
          answered.add(tc.id);
          if (MOVES_PIN.has(tc.name)) pin = movedTabId(toolMsg.content) ?? pin;
          if (tc.name === 'close_tab' && pin !== null && closedTabIds(toolMsg.content).includes(pin)) pin = null;
          onToolEnd?.(tc, { ok: true, content: toolMsg.content, image: toolMsg.image });
        } catch (err) {
          const errContent = JSON.stringify({ ok: false, error: err?.message || String(err) });
          pushResult(tc, errContent, { isError: true });
          answered.add(tc.id);
          onToolEnd?.(tc, { ok: false, error: err?.message || String(err), content: errContent });
        }
      }
    } finally {
      // Every tool call needs a result, or the next request is rejected by the provider.
      // Stopping mid-turn answers the rest as cancelled.
      for (const tc of response.toolCalls) {
        if (answered.has(tc.id)) continue;
        const content = JSON.stringify({ ok: false, cancelled: true, message: 'The user stopped the run before this action was taken.' });
        pushResult(tc, content, { isError: true });
        onToolEnd?.(tc, { ok: false, denied: true, content });
      }
    }
  }

  return { status: 'max_steps_reached', steps };
}
