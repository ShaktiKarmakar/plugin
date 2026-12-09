/**
 * Anthropic Messages API adapter (supports direct browser access, tool use, and vision).
 */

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
      });
    }
  }

  return {
    text: textParts.join('\n').trim(),
    toolCalls,
    usage: data.usage
      ? {
          inputTokens: data.usage.input_tokens || 0,
          outputTokens: data.usage.output_tokens || 0,
        }
      : undefined,
  };
}

export async function callAnthropic({
  apiKey,
  baseUrl,
  model,
  systemPrompt,
  messages,
  tools,
  signal,
  fetchImpl = fetch,
}) {
  if (!apiKey) throw new Error('Anthropic API key is not configured.');

  const url = `${baseUrl}/messages`;
  const body = {
    model,
    max_tokens: 4096,
    messages: toAnthropicMessages(messages),
  };

  if (systemPrompt) {
    body.system = systemPrompt;
  }

  const anthropicTools = toAnthropicTools(tools);
  if (anthropicTools) {
    body.tools = anthropicTools;
  }

  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true',
    },
    body: JSON.stringify(body),
    signal,
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    let detail = errText;
    try {
      const parsed = JSON.parse(errText);
      detail = parsed?.error?.message || errText;
    } catch {
      // keep raw
    }
    throw new Error(`Anthropic API error (${res.status}): ${detail}`);
  }

  const data = await res.json();
  return parseAnthropicResponse(data);
}
