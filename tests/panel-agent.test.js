import test from 'node:test';
import assert from 'node:assert/strict';

import { runAgentLoop, pruneOldImages } from '../src/agent/loop.js';
import { callLLM } from '../src/providers/index.js';
import { callAnthropic, toAnthropicMessages, parseAnthropicResponse } from '../src/providers/anthropic.js';
import { callOpenAICompatible } from '../src/providers/openai.js';
import { DEFAULT_SETTINGS, PROVIDERS, migrateProviderModel } from '../src/providers/config.js';

const sse = (events, { split = 7 } = {}) => {
  const text = events.map((e) => (typeof e === 'string' ? `data: ${e}\n\n` : `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)).join('');
  const bytes = new TextEncoder().encode(text);
  // Deliver in small pieces so events straddle chunk boundaries.
  const body = new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += split) controller.enqueue(bytes.slice(i, i + split));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
};

const ANTHROPIC_EVENTS = [
  { type: 'message_start', message: { usage: { input_tokens: 10, cache_read_input_tokens: 90 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-abc' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Reading ' } },
  { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'the page.' } },
  { type: 'content_block_stop', index: 1 },
  { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_1', name: 'find', input: {} } },
  { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"query":"sea' } },
  { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: 'rch box"}' } },
  { type: 'content_block_stop', index: 2 },
  { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 25 } },
  { type: 'message_stop' },
];

const tools = [{ name: 'find', description: 'Find', parameters: { type: 'object', properties: { query: { type: 'string' } } } }];

test('Anthropic: streams text, rebuilds tool calls, and keeps the reply blocks for replay', async () => {
  const sent = [];
  const deltas = [];
  const res = await callAnthropic({
    apiKey: 'k',
    baseUrl: 'https://api.anthropic.com/v1',
    model: 'claude-opus-5-5',
    systemPrompt: 'sys',
    messages: [{ role: 'user', text: 'hi' }],
    tools,
    onTextDelta: (d) => deltas.push(d),
    fetchImpl: async (url, init) => {
      sent.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return sse(ANTHROPIC_EVENTS);
    },
  });
  assert.equal(deltas.join(''), 'Reading the page.');
  assert.equal(res.text, 'Reading the page.');
  assert.deepEqual(res.toolCalls, [{ id: 'toolu_1', name: 'find', arguments: { query: 'search box' } }]);
  assert.deepEqual(res.usage, { inputTokens: 100, outputTokens: 25, cacheReadTokens: 90 });
  assert.deepEqual(res.raw.anthropicContent[0], { type: 'thinking', thinking: '', signature: 'sig-abc' });

  const { body, headers } = sent[0];
  assert.equal(body.stream, true);
  assert.equal(body.max_tokens, 64000);
  assert.deepEqual(body.cache_control, { type: 'ephemeral' });
  assert.equal(body.fallbacks, 'default');
  assert.equal(body.tools[0].eager_input_streaming, true);
  assert.match(headers['anthropic-beta'], /context-management-2025-06-27/);
  assert.match(headers['anthropic-beta'], /server-side-fallback-2026-07-01/);

  // The next request sends the thinking block back untouched, and marks failed results.
  const replay = toAnthropicMessages([
    { role: 'user', text: 'hi' },
    { role: 'assistant', text: res.text, toolCalls: res.toolCalls, ...res.raw },
    { role: 'tool', toolCallId: 'toolu_1', name: 'find', content: '{"ok":false}', isError: true },
  ]);
  assert.deepEqual(replay[1].content, res.raw.anthropicContent);
  assert.equal(replay[2].content[0].is_error, true);
});

test('Anthropic: an endpoint that rejects the optional features gets the plain request from then on', async () => {
  const bodies = [];
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    bodies.push({ body, beta: init.headers['anthropic-beta'] });
    if (body.cache_control) return new Response(JSON.stringify({ error: { message: 'cache_control: Extra inputs are not permitted' } }), { status: 400 });
    return new Response(JSON.stringify({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }), { status: 200 });
  };
  const call = () => callAnthropic({ apiKey: 'k', baseUrl: 'https://proxy.example/v1', model: 'm', messages: [{ role: 'user', text: 'hi' }], fetchImpl });
  assert.equal((await call()).text, 'ok');
  assert.equal((await call()).text, 'ok');
  assert.equal(bodies.length, 3);
  assert.ok(bodies[0].body.cache_control && !bodies[1].body.cache_control && !bodies[2].body.cache_control);
  // A third-party endpoint never gets Anthropic beta features.
  assert.equal(bodies[0].beta, undefined);
  assert.equal(bodies[0].body.context_management, undefined);
});

test('Anthropic: a refusal and a truncated tool call are reported, not run', () => {
  const refused = parseAnthropicResponse({ content: [], stop_reason: 'refusal', stop_details: { category: 'cyber' } });
  assert.match(refused.text, /declined.*cyber/);
  assert.deepEqual(refused.toolCalls, []);
  const cut = parseAnthropicResponse({ content: [{ type: 'tool_use', id: 't', name: 'find', input: {} }], stop_reason: 'max_tokens' });
  assert.deepEqual(cut.toolCalls, []);
  assert.match(cut.text, /output limit/);
});

test('OpenAI-compatible: streams text and assembles tool calls from chunks', async () => {
  const deltas = [];
  const res = await callOpenAICompatible({
    apiKey: 'k',
    baseUrl: 'https://api.openai.com/v1',
    model: 'm',
    messages: [{ role: 'user', text: 'hi' }],
    tools,
    onTextDelta: (d) => deltas.push(d),
    fetchImpl: async () =>
      sse([
        JSON.stringify({ choices: [{ delta: { content: 'Look' } }] }),
        JSON.stringify({ choices: [{ delta: { content: 'ing.' } }] }),
        JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'find', arguments: '{"que' } }] } }] }),
        JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'ry":"x"}' } }] } }] }),
        JSON.stringify({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 7 } }),
        '[DONE]',
      ]),
  });
  assert.equal(deltas.join(''), 'Looking.');
  assert.deepEqual(res.toolCalls, [{ id: 'call_1', name: 'find', arguments: { query: 'x' } }]);
  assert.deepEqual(res.usage, { inputTokens: 5, outputTokens: 7 });
});

test('callLLM retries overload and network failures, and gives up on a bad request', async () => {
  const settings = { ...DEFAULT_SETTINGS, activeProvider: 'anthropic', providers: { ...DEFAULT_SETTINGS.providers, anthropic: { apiKey: 'k', model: 'claude-haiku-5-5', customModel: '', baseUrl: '' } } };
  let calls = 0;
  const retries = [];
  const res = await callLLM({
    settings,
    messages: [{ role: 'user', text: 'hi' }],
    retryDelayMs: 1,
    onRetry: (r) => retries.push(r.attempt),
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) return new Response('{"error":{"message":"Overloaded"}}', { status: 529 });
      if (calls === 2) throw new TypeError('Failed to fetch');
      return new Response(JSON.stringify({ content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn' }), { status: 200 });
    },
  });
  assert.equal(res.text, 'done');
  assert.deepEqual(retries, [1, 2]);

  let unauthorized = 0;
  await assert.rejects(
    callLLM({ settings, messages: [{ role: 'user', text: 'hi' }], retryDelayMs: 1, fetchImpl: async () => { unauthorized += 1; return new Response('{"error":{"message":"bad key"}}', { status: 401 }); } }),
    /401/
  );
  assert.equal(unauthorized, 1);
});

test('Anthropic model list is current and old saved ids migrate', () => {
  assert.equal(PROVIDERS.anthropic.defaultModel, 'claude-opus-5-5');
  assert.equal(migrateProviderModel('anthropic', 'claude-sonnet-4-20250514'), 'claude-sonnet-5-5');
  assert.ok(PROVIDERS.anthropic.models.every((m) => !/\d{8}|latest/.test(m.id)));
});

test('agent loop: Stop mid-turn leaves every tool call answered', async () => {
  const abort = new AbortController();
  const messages = [{ role: 'user', text: 'go' }];
  await assert.rejects(
    runAgentLoop({
      settings: { ...DEFAULT_SETTINGS, permissionMode: 'auto' },
      messages,
      signal: abort.signal,
      callLLMImpl: async () => ({ text: '', toolCalls: [{ id: 'a', name: 'read_page', arguments: {} }, { id: 'b', name: 'find', arguments: { query: 'x' } }, { id: 'c', name: 'read_page', arguments: {} }] }),
      executeTool: async () => {
        abort.abort();
        return { content: '{"ok":true}' };
      },
    }),
    { name: 'AbortError' }
  );
  const results = messages.filter((m) => m.role === 'tool');
  assert.deepEqual(results.map((m) => m.toolCallId), ['a', 'b', 'c']);
  assert.match(results[1].content, /cancelled/);
  assert.equal(results[2].isError, true);
});

test('agent loop: the run is pinned to one tab and follows the model when it switches', async () => {
  const seen = [];
  let turn = 0;
  await runAgentLoop({
    settings: { ...DEFAULT_SETTINGS, permissionMode: 'auto' },
    messages: [{ role: 'user', text: 'go' }],
    pinnedTabId: 11,
    callLLMImpl: async () => {
      turn += 1;
      if (turn === 1) return { text: '', toolCalls: [{ id: 'a', name: 'read_page', arguments: {} }, { id: 'b', name: 'switch_tab', arguments: { tab_id: 22 } }] };
      if (turn === 2) return { text: '', toolCalls: [{ id: 'c', name: 'read_page', arguments: {} }, { id: 'd', name: 'list_tabs', arguments: {} }] };
      return { text: 'done', toolCalls: [] };
    },
    executeTool: async (name, args) => {
      seen.push([name, args.tab_id]);
      return { content: name === 'switch_tab' ? '<untrusted_webpage_content>\n{"ok": true, "tab_id": 22}\n</untrusted_webpage_content>' : '{"ok":true}' };
    },
  });
  assert.deepEqual(seen, [['read_page', 11], ['switch_tab', 22], ['read_page', 22], ['list_tabs', undefined]]);
});

test('agent loop: an "ask" site prompts even in auto mode; "always allow" saves a rule', async () => {
  const prompts = [];
  const rules = [];
  let turn = 0;
  await runAgentLoop({
    settings: { ...DEFAULT_SETTINGS, permissionMode: 'auto' },
    messages: [{ role: 'user', text: 'go' }],
    callLLMImpl: async () => {
      turn += 1;
      if (turn <= 2) return { text: '', toolCalls: [{ id: `t${turn}`, name: 'click_element', arguments: { ref: 'ref_abc_1' } }] };
      if (turn === 3) return { text: '', toolCalls: [{ id: 't3', name: 'javascript_exec', arguments: { code: '1' } }] };
      return { text: 'done', toolCalls: [] };
    },
    checkPolicy: async (name) => ({ action: 'prompt', host: 'bank.example', every: name === 'javascript_exec' }),
    requestApproval: async (tc, info) => {
      prompts.push([tc.name, info.host, info.sitePrompt]);
      return tc.name === 'javascript_exec' ? 'allow_site' : 'allow';
    },
    allowSite: async (host) => rules.push(host),
    executeTool: async () => ({ content: '{"ok":true}' }),
  });
  // Asked once for the site, not again for the second click, and again for the high-risk tool.
  assert.deepEqual(prompts, [['click_element', 'bank.example', true], ['javascript_exec', 'bank.example', true]]);
  assert.deepEqual(rules, ['bank.example']);
});

test('agent loop: a tool call with unusable arguments is answered with an error, not run', async () => {
  let ran = 0;
  let turn = 0;
  const messages = [{ role: 'user', text: 'go' }];
  await runAgentLoop({
    settings: { ...DEFAULT_SETTINGS, permissionMode: 'auto' },
    messages,
    callLLMImpl: async () => (++turn === 1 ? { text: '', toolCalls: [{ id: 'a', name: 'find', arguments: {}, invalid: 'not valid JSON' }] } : { text: 'ok', toolCalls: [] }),
    executeTool: async () => { ran += 1; return { content: '{}' }; },
  });
  assert.equal(ran, 0);
  assert.match(messages[2].content, /not valid JSON/);
});

test('old screenshots are dropped in batches, keeping the latest', () => {
  const shots = (n) => Array.from({ length: n }, (_, i) => ({ role: 'tool', toolCallId: `s${i}`, content: '{}', image: { data: 'x' } }));
  const few = shots(7);
  assert.equal(pruneOldImages(few), 0);
  const many = shots(8);
  assert.equal(pruneOldImages(many), 5);
  assert.deepEqual(many.map((m) => Boolean(m.image)), [false, false, false, false, false, true, true, true]);
  assert.match(many[0].content, /screenshot from this step was removed/);
});

test('agent loop: close_tab with tab_ids does not inject pinned tab_id, and closing the pinned tab unpins it', async () => {
  const seen = [];
  let turn = 0;
  await runAgentLoop({
    settings: { ...DEFAULT_SETTINGS, permissionMode: 'auto' },
    messages: [{ role: 'user', text: 'close other tabs then close mine' }],
    pinnedTabId: 11,
    callLLMImpl: async () => {
      turn += 1;
      if (turn === 1) return { text: '', toolCalls: [{ id: 'a', name: 'close_tab', arguments: { tab_ids: [22, 33] } }] };
      if (turn === 2) return { text: '', toolCalls: [{ id: 'b', name: 'close_tab', arguments: {} }] };
      if (turn === 3) return { text: '', toolCalls: [{ id: 'c', name: 'read_page', arguments: {} }] };
      return { text: 'done', toolCalls: [] };
    },
    executeTool: async (name, args) => {
      seen.push([name, args.tab_id, args.tab_ids]);
      if (name === 'close_tab' && args.tab_ids) {
        return { content: '<untrusted_webpage_content>\n{"ok":true,"closed":[{"tab_id":22},{"tab_id":33}],"closed_count":2}\n</untrusted_webpage_content>' };
      }
      if (name === 'close_tab') {
        return { content: '<untrusted_webpage_content>\n{"ok":true,"closed":[{"tab_id":11}],"closed_count":1}\n</untrusted_webpage_content>' };
      }
      return { content: '{"ok":true}' };
    },
  });
  assert.deepEqual(seen, [
    ['close_tab', undefined, [22, 33]],
    ['close_tab', 11, undefined],
    ['read_page', undefined, undefined],
  ]);
});
