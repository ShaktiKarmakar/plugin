/**
 * OpenAI & OpenRouter compatible Chat Completions adapter
 * (supports native tool calling, vision, and custom OpenAI-compatible base URLs).
 */

export function toOpenAITools(tools) {
  if (!tools?.length) return undefined;
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));
}

export function toOpenAIMessages(systemPrompt, messages) {
  const out = [];
  if (systemPrompt) {
    out.push({ role: 'system', content: systemPrompt });
  }

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];

    if (msg.role === 'user') {
      if (msg.image?.data) {
        const content = [];
        if (msg.text) content.push({ type: 'text', text: msg.text });
        content.push({
          type: 'image_url',
          image_url: {
            url: `data:${msg.image.mimeType || 'image/jpeg'};base64,${msg.image.data}`,
          },
        });
        out.push({ role: 'user', content });
      } else {
        out.push({ role: 'user', content: msg.text || '' });
      }
      continue;
    }

    if (msg.role === 'assistant') {
      const entry = {
        role: 'assistant',
        content: msg.text || null,
      };
      if (msg.toolCalls?.length) {
        entry.tool_calls = msg.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: {
            name: tc.name,
            arguments: JSON.stringify(tc.arguments || {}),
          },
        }));
      }
      out.push(entry);
      continue;
    }

    if (msg.role === 'tool') {
      const deferredImages = [];
      let j = i;
      while (j < messages.length && messages[j].role === 'tool') {
        const t = messages[j];
        out.push({
          role: 'tool',
          tool_call_id: t.toolCallId,
          content: t.content || '',
        });
        if (t.image?.data) {
          deferredImages.push({
            toolName: t.name,
            mimeType: t.image.mimeType || 'image/jpeg',
            data: t.image.data,
          });
        }
        j++;
      }
      if (deferredImages.length > 0) {
        const content = [
          {
            type: 'text',
            text: 'Visual screenshot(s) captured by the preceding browser tool call(s):',
          },
          ...deferredImages.map((img) => ({
            type: 'image_url',
            image_url: {
              url: `data:${img.mimeType};base64,${img.data}`,
            },
          })),
        ];
        out.push({ role: 'user', content });
      }
      i = j - 1;
    }
  }

  return out;
}

export function parseOpenAIResponse(data) {
  const message = data?.choices?.[0]?.message;
  if (!message) {
    throw new Error('Provider returned no completion choices.');
  }

  let text = '';
  if (typeof message.content === 'string') {
    text = message.content.trim();
  } else if (Array.isArray(message.content)) {
    text = message.content
      .filter((p) => p?.type === 'text' && p.text)
      .map((p) => p.text)
      .join('\n')
      .trim();
  }

  const toolCalls = (message.tool_calls || []).map((tc, idx) => {
    let args = {};
    const rawArgs = tc.function?.arguments;
    if (typeof rawArgs === 'string' && rawArgs.trim()) {
      try {
        args = JSON.parse(rawArgs);
      } catch {
        args = { _raw: rawArgs };
      }
    } else if (rawArgs && typeof rawArgs === 'object') {
      args = rawArgs;
    }
    return {
      id: tc.id || `call_${Date.now()}_${idx}`,
      name: tc.function?.name || '',
      arguments: args,
    };
  });

  return {
    text,
    toolCalls,
    usage: data.usage
      ? {
          inputTokens: data.usage.prompt_tokens || 0,
          outputTokens: data.usage.completion_tokens || 0,
        }
      : undefined,
  };
}

export async function callOpenAICompatible({
  providerName = 'OpenAI',
  apiKey,
  baseUrl,
  model,
  systemPrompt,
  messages,
  tools,
  extraHeaders = {},
  signal,
  fetchImpl = fetch,
}) {
  if (!apiKey) throw new Error(`${providerName} API key is not configured.`);

  const url = `${baseUrl}/chat/completions`;
  const body = {
    model,
    messages: toOpenAIMessages(systemPrompt, messages),
  };

  const openAiTools = toOpenAITools(tools);
  if (openAiTools) {
    body.tools = openAiTools;
    body.tool_choice = 'auto';
  }

  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
      ...extraHeaders,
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
    throw new Error(`${providerName} API error (${res.status}): ${detail}`);
  }

  const data = await res.json();
  return parseOpenAIResponse(data);
}
