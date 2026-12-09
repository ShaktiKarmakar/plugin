/**
 * Google Gemini API adapter (generateContent with native function calling + vision).
 */

function stripAdditionalProperties(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) return schema.map(stripAdditionalProperties);
  const out = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'additionalProperties') continue;
    out[key] = stripAdditionalProperties(value);
  }
  return out;
}

export function toGeminiTools(tools) {
  if (!tools?.length) return undefined;
  return [
    {
      functionDeclarations: tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: stripAdditionalProperties(tool.parameters),
      })),
    },
  ];
}

export function toGeminiContents(messages) {
  const contents = [];

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];

    if (msg.role === 'user') {
      const parts = [];
      if (msg.text) parts.push({ text: msg.text });
      if (msg.image?.data) {
        parts.push({
          inlineData: {
            mimeType: msg.image.mimeType || 'image/jpeg',
            data: msg.image.data,
          },
        });
      }
      if (parts.length > 0) {
        contents.push({ role: 'user', parts });
      }
      continue;
    }

    if (msg.role === 'assistant') {
      const parts = [];
      if (msg.text) parts.push({ text: msg.text });
      if (msg.toolCalls?.length) {
        for (const tc of msg.toolCalls) {
          const part = {
            functionCall: {
              name: tc.name,
              args: tc.arguments || {},
            },
          };
          if (tc.thoughtSignature) {
            part.thoughtSignature = tc.thoughtSignature;
          }
          parts.push(part);
        }
      }
      if (parts.length > 0) {
        contents.push({ role: 'model', parts });
      }
      continue;
    }

    if (msg.role === 'tool') {
      // Group consecutive tool responses into a single user turn as Gemini expects
      const parts = [];
      const trailingImages = [];
      let j = i;
      while (j < messages.length && messages[j].role === 'tool') {
        const t = messages[j];
        let parsed;
        try {
          parsed = JSON.parse(t.content);
          if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
            parsed = { result: parsed };
          }
        } catch {
          parsed = { result: t.content };
        }
        parts.push({
          functionResponse: {
            name: t.name,
            response: parsed,
          },
        });
        if (t.image?.data) {
          trailingImages.push({
            mimeType: t.image.mimeType || 'image/jpeg',
            data: t.image.data,
            toolName: t.name,
          });
        }
        j++;
      }
      for (const img of trailingImages) {
        parts.push({ text: `Image returned by ${img.toolName}:` });
        parts.push({
          inlineData: {
            mimeType: img.mimeType,
            data: img.data,
          },
        });
      }
      contents.push({ role: 'user', parts });
      i = j - 1;
    }
  }

  return contents;
}

export function parseGeminiResponse(data) {
  const candidate = data?.candidates?.[0];
  if (!candidate) {
    const blockReason = data?.promptFeedback?.blockReason;
    throw new Error(
      blockReason
        ? `Gemini blocked the request (${blockReason}).`
        : 'Gemini returned no candidates.'
    );
  }

  const parts = candidate.content?.parts || [];
  const textParts = [];
  const toolCalls = [];

  for (const part of parts) {
    if (part.thought) continue;
    if (typeof part.text === 'string' && part.text.length > 0) {
      textParts.push(part.text);
    }
    if (part.functionCall) {
      toolCalls.push({
        id: `gemini_${Date.now()}_${toolCalls.length}_${Math.random().toString(36).slice(2, 7)}`,
        name: part.functionCall.name,
        arguments: part.functionCall.args || {},
        ...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}),
      });
    }
  }

  return {
    text: textParts.join('\n').trim(),
    toolCalls,
    usage: data.usageMetadata
      ? {
          inputTokens: data.usageMetadata.promptTokenCount || 0,
          outputTokens: data.usageMetadata.candidatesTokenCount || 0,
        }
      : undefined,
  };
}

export async function callGemini({
  apiKey,
  baseUrl,
  model,
  systemPrompt,
  messages,
  tools,
  signal,
  fetchImpl = fetch,
}) {
  if (!apiKey) throw new Error('Gemini API key is not configured.');

  const url = `${baseUrl}/models/${encodeURIComponent(model)}:generateContent`;
  const body = {
    contents: toGeminiContents(messages),
  };

  if (systemPrompt) {
    body.systemInstruction = { parts: [{ text: systemPrompt }] };
  }

  const geminiTools = toGeminiTools(tools);
  if (geminiTools) {
    body.tools = geminiTools;
  }

  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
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
      // keep raw text
    }
    throw new Error(`Gemini API error (${res.status}): ${detail}`);
  }

  const data = await res.json();
  return parseGeminiResponse(data);
}
