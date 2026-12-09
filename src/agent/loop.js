import { callLLM } from '../providers/index.js';
import {
  BROWSER_TOOLS,
  DEFAULT_SYSTEM_PROMPT,
  needsUserApproval,
} from '../tools/definitions.js';

// Tools that need a local file system (MCP bridge) are not offered to the side panel model.
const PANEL_TOOLS = BROWSER_TOOLS.filter((t) => !t.mcpOnly);

/**
 * Multi-step agentic browser loop.
 * Decoupled from Chrome globals via callbacks so it is easy to test in Node and run in Side Panel.
 */
export async function runAgentLoop({
  settings,
  messages,
  executeTool,
  requestApproval,
  onAssistantMessage,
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
  let steps = 0;

  while (steps < maxSteps) {
    if (signal?.aborted) {
      throw new DOMException('Aborted by user', 'AbortError');
    }

    steps += 1;

    const response = await callLLMImpl({
      settings,
      systemPrompt,
      messages,
      tools: PANEL_TOOLS,
      signal,
    });

    const assistantMsg = {
      role: 'assistant',
      text: response.text || '',
      ...(response.toolCalls?.length ? { toolCalls: response.toolCalls } : {}),
    };

    messages.push(assistantMsg);
    onAssistantMessage?.(assistantMsg, response.usage);

    if (!response.toolCalls || response.toolCalls.length === 0) {
      return { status: 'completed', steps };
    }

    for (const tc of response.toolCalls) {
      if (signal?.aborted) {
        throw new DOMException('Aborted by user', 'AbortError');
      }

      const requireConfirm =
        !allowAllThisRun && needsUserApproval(tc.name, settings.permissionMode, tc.arguments || {});

      let approved = true;
      if (requireConfirm && requestApproval) {
        const decision = await requestApproval(tc);
        if (decision === 'allow_all') {
          allowAllThisRun = true;
          approved = true;
        } else {
          approved = decision === true || decision === 'allow';
        }
      }

      if (!approved) {
        const deniedContent = JSON.stringify({
          ok: false,
          denied: true,
          message: 'User denied permission to run this action.',
        });
        const toolMsg = {
          role: 'tool',
          toolCallId: tc.id,
          name: tc.name,
          content: deniedContent,
        };
        messages.push(toolMsg);
        onToolEnd?.(tc, { ok: false, denied: true, content: deniedContent });
        continue;
      }

      onToolStart?.(tc);

      try {
        const result = await executeTool(tc.name, tc.arguments || {});
        const toolMsg = {
          role: 'tool',
          toolCallId: tc.id,
          name: tc.name,
          content: result?.content ?? JSON.stringify({ ok: true }),
          ...(result?.image ? { image: result.image } : {}),
        };
        messages.push(toolMsg);
        onToolEnd?.(tc, {
          ok: true,
          content: toolMsg.content,
          image: toolMsg.image,
        });
      } catch (err) {
        const errContent = JSON.stringify({
          ok: false,
          error: err?.message || String(err),
        });
        const toolMsg = {
          role: 'tool',
          toolCallId: tc.id,
          name: tc.name,
          content: errContent,
        };
        messages.push(toolMsg);
        onToolEnd?.(tc, { ok: false, error: err?.message || String(err), content: errContent });
      }
    }
  }

  return { status: 'max_steps_reached', steps };
}
