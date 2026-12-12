/**
 * Shared HTTP helpers for the provider adapters: typed API errors and a Server-Sent Events reader.
 */

export function apiError(providerName, res, bodyText) {
  let detail = bodyText;
  try {
    const parsed = JSON.parse(bodyText);
    detail = parsed?.error?.message || bodyText;
  } catch {
    // keep raw
  }
  const err = new Error(`${providerName} API error (${res.status}): ${detail}`);
  err.status = res.status;
  const retryAfter = Number(res.headers?.get?.('retry-after'));
  if (Number.isFinite(retryAfter) && retryAfter > 0) err.retryAfterMs = retryAfter * 1000;
  return err;
}

export function isEventStream(res) {
  return String(res.headers?.get?.('content-type') || '').includes('text/event-stream');
}

/** Yields the parsed JSON of each `data:` event; stops at the end of the body or at [DONE]. */
export async function* readSSE(res) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const events = function* (final) {
    buffer = buffer.replace(/\r\n/g, '\n');
    let cut;
    while ((cut = buffer.indexOf('\n\n')) !== -1 || (final && buffer.trim())) {
      const raw = cut === -1 ? buffer : buffer.slice(0, cut);
      buffer = cut === -1 ? '' : buffer.slice(cut + 2);
      const data = raw
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).replace(/^ /, ''))
        .join('\n');
      if (data) yield data;
    }
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (value) buffer += decoder.decode(value, { stream: true });
      for (const data of events(done)) {
        if (data === '[DONE]') return;
        let parsed;
        try {
          parsed = JSON.parse(data);
        } catch {
          continue;
        }
        yield parsed;
      }
      if (done) return;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}
