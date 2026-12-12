/**
 * Anthropic Messages API adapter (supports direct browser access, tool use, and vision).
 */

import { apiError, isEventStream, readSSE } from './http.js';

export function toAnthropicTools(tools) {
  if (!tools?.length) return undefined;
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.parameters,
  }));
}

export function toAnthropicMessages(messages) {
  const out = [];

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];

    if (msg.role === 'user') {
      const content = [];
      if (msg.image?.data) {
        content.push({
          type: 'image',
          source: {
            type: 'base64',
            media_type: msg.image.mimeType || 'image/jpeg',
            data: msg.image.data,
          },
        });
      }
      if (msg.text) {
        content.push({ type: 'text', text: msg.text });
      }
      if (content.length > 0) {
        out.push({ role: 'user', content });
      }
      continue;
    }

    if (msg.role === 'assistant') {
      // Blocks from an earlier Anthropic reply go back exactly as they came: thinking blocks
      // are only valid unchanged, and tool_use ids must match the results that follow.
      if (Array.isArray(msg.anthropicContent) && msg.anthropicContent.length) {
        out.push({ role: 'assistant', content: msg.anthropicContent });
        continue;
      }
      const content = [];
      if (msg.text) {
        content.push({ type: 'text', text: msg.text });
      }
      if (msg.toolCalls?.length) {
        for (const tc of msg.toolCalls) {
          content.push({
            type: 'tool_use',
            id: tc.id,
            name: tc.name,
            input: tc.arguments || {},
          });
        }
      }
      if (content.length > 0) {
        out.push({ role: 'assistant', content });
      }
      continue;
    }

    if (msg.role === 'tool') {
      const content = [];
      let j = i;
      while (j < messages.length && messages[j].role === 'tool') {
        const t = messages[j];
        const blocks = [];
        if (t.content) blocks.push({ type: 'text', text: t.content });
        if (t.image?.data) {
          blocks.push({
            type: 'image',
            source: {
              type: 'base64',
              media_type: t.image.mimeType || 'image/jpeg',
              data: t.image.data,
            },
          });
        }
        content.push({
          type: 'tool_result',
          tool_use_id: t.toolCallId,
          content: blocks.length === 1 && blocks[0].type === 'text' ? blocks[0].text : blocks,
          ...(t.isError ? { is_error: true } : {}),
        });
        j++;
      }
      out.push({ role: 'user', content });
      i = j - 1;
    }
  }

  return out;
}

export function parseAnthropicResponse(data) {
  const blocks = data?.content || [];
  const textParts = [];
  const toolCalls = [];

  for (const block of blocks) {
    if (block.type === 'text' && block.text) {
      textParts.push(block.text);
    } else if (block.type === 'tool_use') {
      toolCalls.push({
        id: block.id || `toolu_${Date.now()}_${toolCalls.length}`,
        name: block.name,
        arguments: block.input || {},
        ...(block._invalid ? { invalid: block._invalid } : {}),
      });
    }
  }
  for (const block of blocks) delete block._invalid;

  const usage = data.usage
    ? {
        inputTokens:
          (data.usage.input_tokens || 0) +
          (data.usage.cache_read_input_tokens || 0) +
          (data.usage.cache_creation_input_tokens || 0),
        outputTokens: data.usage.output_tokens || 0,
        cacheReadTokens: data.usage.cache_read_input_tokens || 0,
      }
    : undefined;

  // A safety classifier declined: HTTP 200, no usable content.
  if (data.stop_reason === 'refusal') {
    const category = data.stop_details?.category ? ` (category: ${data.stop_details.category})` : '';
    return { text: `The model declined this request${category}. Rephrase it or pick another model.`, toolCalls: [], usage, refusal: true };
  }

  // Cut off by the output limit: a tool call may be half-written, so none of them run.
  const truncated = data.stop_reason === 'max_tokens';
  let text = textParts.join('\n').trim();
  if (truncated && toolCalls.length) {
    return { text: `${text}\n\n(The reply hit the output limit before its tool calls were complete, so they were not run.)`.trim(), toolCalls: [], usage };
  }
  if (truncated) text = `${text}\n\n(The reply hit the output limit.)`.trim();

  return {
    text,
    toolCalls,
    usage,
    // Kept on the assistant message and replayed verbatim on the next request.
    ...(blocks.length ? { raw: { anthropicContent: blocks } } : {}),
  };
}

/** Rebuilds the message from a streamed response. */
export async function readAnthropicStream(res, { onTextDelta } = {}) {
  const content = [];
  const partialJson = new Map();
  const data = { content, usage: {} };
  for await (const ev of readSSE(res)) {
    switch (ev.type) {
      case 'message_start':
        Object.assign(data.usage, ev.message?.usage || {});
        break;
      case 'content_block_start':
        content[ev.index] = { ...ev.content_block };
        if (ev.content_block?.type === 'tool_use') partialJson.set(ev.index, '');
        break;
      case 'content_block_delta': {
        const block = content[ev.index];
        const d = ev.delta || {};
        if (!block) break;
        if (d.type === 'text_delta') {
          block.text = (block.text || '') + d.text;
          if (d.text) onTextDelta?.(d.text);
        } else if (d.type === 'input_json_delta') {
          partialJson.set(ev.index, (partialJson.get(ev.index) || '') + (d.partial_json || ''));
        } else if (d.type === 'thinking_delta') {
          block.thinking = (block.thinking || '') + (d.thinking || '');
        } else if (d.type === 'signature_delta') {
          block.signature = d.signature;
        }
        break;
      }
      case 'content_block_stop': {
        const block = content[ev.index];
        if (block?.type === 'tool_use') {
          const raw = partialJson.get(ev.index) || '';
          try {
            const input = raw.trim() ? JSON.parse(raw) : {};
            if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('not an object');
            block.input = input;
          } catch {
            block.input = {};
            block._invalid = 'The arguments for this tool call were not valid JSON. Send the call again.';
          }
        }
        break;
      }
      case 'message_delta':
        if (ev.delta?.stop_reason) data.stop_reason = ev.delta.stop_reason;
        if (ev.delta?.stop_details) data.stop_details = ev.delta.stop_details;
        Object.assign(data.usage, ev.usage || {});
        break;
      case 'error': {
        const err = new Error(`Anthropic API error (stream): ${ev.error?.message || 'stream failed'}`);
        err.status = ev.error?.type === 'overloaded_error' ? 529 : ev.error?.type === 'rate_limit_error' ? 429 : 500;
        throw err;
      }
      default:
        break;
    }
  }
  data.content = content.filter(Boolean);
  if (!data.stop_reason) {
    const err = new Error('Anthropic API error (stream): the connection closed before the reply finished.');
    err.status = 503;
    throw err;
  }
  return data;
}

const OFFICIAL_BASE = 'https://api.anthropic.com';
// Server-side fallback on a safety decline is offered for these models.
const FALLBACK_MODELS = new Set(['claude-fable-5-2', 'claude-fable-5-1', 'claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5']);
// Endpoint + model pairs that rejected the optional request features; they get the plain request.
const plainOnly = new Set();

export function buildAnthropicRequest({ baseUrl, model, systemPrompt, messages, tools, stream, plain = false, maxTokens }) {
  const official = String(baseUrl || '').startsWith(OFFICIAL_BASE);
  const body = {
    model,
    // Room to finish a long answer; streaming has no request timeout to worry about.
    max_tokens: maxTokens || (stream ? 64000 : 16000),
    messages: toAnthropicMessages(messages),
  };
  if (stream) body.stream = true;
  if (systemPrompt) body.system = systemPrompt;
  const anthropicTools = toAnthropicTools(tools);
  if (anthropicTools) body.tools = anthropicTools;

  const betas = [];
  if (!plain) {
    // Caches tools + system + the conversation so far; each step re-reads it at a fraction of the price.
    body.cache_control = { type: 'ephemeral' };
    if (official) {
      // Old tool results (page dumps, screenshots) are cleared on the server. Removing them here
      // would change earlier turns, which invalidates the model's thinking blocks and the cache.
      body.context_management = { edits: [{ type: 'clear_tool_uses_20250919' }] };
      betas.push('context-management-2025-06-27');
      if (FALLBACK_MODELS.has(model)) {
        body.fallbacks = 'default';
        betas.push('server-side-fallback-2026-07-01');
      }
      if (stream && anthropicTools) {
        body.tools = anthropicTools.map((t) => ({ ...t, eager_input_streaming: true }));
      }
    }
  }

  const headers = {
    'Content-Type': 'application/json',
    'anthropic-version': '2023-06-01',
    'anthropic-dangerous-direct-browser-access': 'true',
    ...(betas.length ? { 'anthropic-beta': betas.join(',') } : {}),
  };
  return { body, headers };
}

export async function callAnthropic({
  apiKey,
  baseUrl,
  model,
  systemPrompt,
  messages,
  tools,
  signal,
  onTextDelta,
  fetchImpl = fetch,
}) {
  if (!apiKey) throw new Error('Anthropic API key is not configured.');

  const url = `${baseUrl}/messages`;
  const stream = typeof onTextDelta === 'function';
  const key = `${baseUrl}|${model}`;

  const send = async (plain, maxTokens) => {
    const { body, headers } = buildAnthropicRequest({ baseUrl, model, systemPrompt, messages, tools, stream, plain, maxTokens });
    return fetchImpl(url, {
      method: 'POST',
      headers: { ...headers, 'x-api-key': apiKey },
      body: JSON.stringify(body),
      signal,
    });
  };

  let res = await send(plainOnly.has(key));
  if (res.status === 400 && !plainOnly.has(key)) {
    // An older model or a proxy may not accept the optional features: try once without them.
    const first = await res.text().catch(() => '');
    const retry = await send(true, /max_tokens/.test(first) ? 8192 : undefined);
    if (retry.ok) {
      plainOnly.add(key);
      res = retry;
    } else {
      throw apiError('Anthropic', res, first);
    }
  }

  if (!res.ok) {
    throw apiError('Anthropic', res, await res.text().catch(() => ''));
  }

  const data = stream && isEventStream(res) ? await readAnthropicStream(res, { onTextDelta }) : await res.json();
  return parseAnthropicResponse(data);
}
