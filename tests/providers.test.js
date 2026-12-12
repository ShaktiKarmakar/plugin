import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { toGeminiContents, parseGeminiResponse, callGemini } from '../src/providers/gemini.js';
import { toOpenAIMessages, parseOpenAIResponse, callOpenAICompatible } from '../src/providers/openai.js';
import { toAnthropicMessages, parseAnthropicResponse, callAnthropic } from '../src/providers/anthropic.js';
import { BROWSER_TOOLS } from '../src/tools/definitions.js';
import { renderMarkdown } from '../src/utils/markdown.js';
import { PROVIDERS, getEffectiveModel, migrateProviderModel } from '../src/providers/config.js';
import { deepMergeSettings } from '../src/utils/storage.js';
import { buildOpenRouterModelCatalog, fetchOpenRouterModelCatalog } from '../src/providers/openrouter-models.js';

test('manifest.json is valid Manifest V3 with required fields and icon files', () => {
  const manifestPath = path.resolve(process.cwd(), 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  assert.equal(manifest.manifest_version, 3);
  assert.ok(manifest.name.length <= 75, 'Chrome Web Store name must be <= 75 chars');
  assert.ok(manifest.short_name && manifest.short_name.length <= 12, 'short_name must be <= 12 chars');
  assert.ok(manifest.description.length <= 132, 'Chrome Web Store description must be <= 132 chars');
  assert.ok(manifest.permissions.includes('sidePanel'));
  assert.ok(manifest.permissions.includes('scripting'));
  assert.ok(manifest.permissions.includes('storage'));
  assert.equal(manifest.side_panel, undefined, 'side_panel must be omitted so Chrome keeps panels per-tab');
  assert.ok(fs.existsSync(path.resolve(process.cwd(), 'sidepanel/index.html')), 'Missing sidepanel/index.html');

  for (const iconPath of Object.values(manifest.icons)) {
    assert.ok(fs.existsSync(path.resolve(process.cwd(), iconPath)), `Missing icon: ${iconPath}`);
  }
  for (const extraIcon of [
    'icons/logo-dark.svg',
    'icons/logo-light.svg',
    'icons/icon16-light.png',
    'icons/icon32-light.png',
    'icons/icon48-light.png',
    'icons/icon128-light.png',
  ]) {
    assert.ok(fs.existsSync(path.resolve(process.cwd(), extraIcon)), `Missing theme icon: ${extraIcon}`);
  }
});

test('Gemini adapter preserves thoughtSignature and handles multimodal tool results', async () => {
  const messages = [
    { role: 'user', text: 'Inspect this page' },
    {
      role: 'assistant',
      text: '',
      toolCalls: [
        { id: 'c1', name: 'screenshot', arguments: {}, thoughtSignature: 'sig_abc' },
      ],
    },
    {
      role: 'tool',
      toolCallId: 'c1',
      name: 'screenshot',
      content: '{"ok":true}',
      image: { mimeType: 'image/jpeg', data: 'ZmFrZQ==' },
    },
  ];

  const contents = toGeminiContents(messages);
  assert.equal(contents.length, 3);
  assert.equal(contents[1].parts[0].thoughtSignature, 'sig_abc');
  assert.equal(contents[2].parts[0].functionResponse.name, 'screenshot');
  assert.equal(contents[2].parts[2].inlineData.data, 'ZmFrZQ==');

  const parsed = parseGeminiResponse({
    candidates: [
      {
        content: {
          parts: [
            { text: 'Looking at the page.' },
            { functionCall: { name: 'read_page', args: {} }, thoughtSignature: 'sig_xyz' },
          ],
        },
      },
    ],
  });
  assert.equal(parsed.text, 'Looking at the page.');
  assert.equal(parsed.toolCalls.length, 1);
  assert.equal(parsed.toolCalls[0].thoughtSignature, 'sig_xyz');

  // Verify callGemini uses x-goog-api-key header
  let capturedHeaders;
  await callGemini({
    apiKey: 'AIza-test',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    model: 'gemini-2.5-flash',
    systemPrompt: 'sys',
    messages: [{ role: 'user', text: 'hi' }],
    tools: BROWSER_TOOLS,
    fetchImpl: async (_url, opts) => {
      capturedHeaders = opts.headers;
      return {
        ok: true,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: 'hello' }] } }],
        }),
      };
    },
  });
  assert.equal(capturedHeaders['x-goog-api-key'], 'AIza-test');
});

test('OpenAI / OpenRouter adapter serializes tool calls and defers screenshot images to user turn', async () => {
  const out = toOpenAIMessages('You are helpful.', [
    { role: 'user', text: 'Snap the screen' },
    {
      role: 'assistant',
      text: '',
      toolCalls: [{ id: 'call_1', name: 'screenshot', arguments: {} }],
    },
    {
      role: 'tool',
      toolCallId: 'call_1',
      name: 'screenshot',
      content: '{"ok":true}',
      image: { mimeType: 'image/jpeg', data: 'ZmFrZQ==' },
    },
  ]);

  assert.equal(out[0].role, 'system');
  assert.equal(out[2].tool_calls[0].function.name, 'screenshot');
  assert.equal(out[3].role, 'tool');
  assert.equal(out[4].role, 'user');
  assert.equal(out[4].content[1].type, 'image_url');

  const parsed = parseOpenAIResponse({
    choices: [
      {
        message: {
          content: 'Clicking now',
          tool_calls: [
            {
              id: 'tc_9',
              type: 'function',
              function: { name: 'click_element', arguments: '{"element_id":3}' },
            },
          ],
        },
      },
    ],
  });
  assert.equal(parsed.toolCalls[0].arguments.element_id, 3);

  let sentHeaders;
  await callOpenAICompatible({
    providerName: 'OpenRouter',
    apiKey: 'sk-or-test',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'google/gemini-2.5-flash',
    systemPrompt: 'sys',
    messages: [{ role: 'user', text: 'hi' }],
    extraHeaders: { 'X-Title': 'TabSocket' },
    fetchImpl: async (_url, opts) => {
      sentHeaders = opts.headers;
      return {
        ok: true,
        json: async () => ({ choices: [{ message: { content: 'ok' } }] }),
      };
    },
  });
  assert.equal(sentHeaders.Authorization, 'Bearer sk-or-test');
  assert.equal(sentHeaders['X-Title'], 'TabSocket');
});

test('Anthropic adapter formats tool_use, multimodal tool_result, and direct browser header', async () => {
  const out = toAnthropicMessages([
    { role: 'user', text: 'Take a screenshot' },
    {
      role: 'assistant',
      text: 'Sure',
      toolCalls: [{ id: 'toolu_1', name: 'screenshot', arguments: {} }],
    },
    {
      role: 'tool',
      toolCallId: 'toolu_1',
      name: 'screenshot',
      content: '{"ok":true}',
      image: { mimeType: 'image/jpeg', data: 'ZmFrZQ==' },
    },
  ]);

  assert.equal(out[1].content[1].type, 'tool_use');
  assert.equal(out[2].content[0].type, 'tool_result');
  assert.equal(out[2].content[0].content[1].type, 'image');

  const parsed = parseAnthropicResponse({
    content: [
      { type: 'text', text: 'Done' },
      { type: 'tool_use', id: 'toolu_2', name: 'read_page', input: { max_text_chars: 2000 } },
    ],
  });
  assert.equal(parsed.text, 'Done');
  assert.equal(parsed.toolCalls[0].arguments.max_text_chars, 2000);

  let headers;
  await callAnthropic({
    apiKey: 'sk-ant-test',
    baseUrl: 'https://api.anthropic.com/v1',
    model: 'claude-sonnet-4-20250514',
    messages: [{ role: 'user', text: 'hi' }],
    fetchImpl: async (_url, opts) => {
      headers = opts.headers;
      return {
        ok: true,
        json: async () => ({ content: [{ type: 'text', text: 'hello' }] }),
      };
    },
  });
  assert.equal(headers['anthropic-dangerous-direct-browser-access'], 'true');
});

test('renderMarkdown escapes HTML to prevent XSS while rendering markdown safely', () => {
  const html = renderMarkdown('Hello **world** `<script>alert(1)</script>` [site](https://example.com)');
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('<strong>world</strong>'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('href="https://example.com"'));
});

test('OpenRouter deprecated model IDs migrate away from retired google/gemini-2.5-flash', () => {
  assert.notEqual(PROVIDERS.openrouter.defaultModel, 'google/gemini-2.5-flash');
  assert.equal(migrateProviderModel('openrouter', 'google/gemini-2.5-flash'), 'openrouter/auto');

  const merged = deepMergeSettings({
    activeProvider: 'openrouter',
    providers: {
      openrouter: {
        apiKey: 'sk-or-test',
        model: 'google/gemini-2.5-flash',
        customModel: '',
      },
    },
  });
  assert.equal(merged.providers.openrouter.model, 'openrouter/auto');
  assert.equal(getEffectiveModel(merged, 'openrouter'), 'openrouter/auto');

  // Direct Google Gemini API model stays untouched
  assert.equal(migrateProviderModel('gemini', 'gemini-2.5-flash'), 'gemini-2.5-flash');
});

test('OpenRouter live model catalog prioritizes tool-capable vision models and tracks all live IDs', async () => {
  const sampleData = [
    {
      id: 'some/text-only-no-tools',
      name: 'No Tools',
      created: 9999999999,
      supported_parameters: ['temperature'],
      architecture: { input_modalities: ['text'] },
    },
    {
      id: 'anthropic/claude-sonnet-5:batch',
      name: 'Claude Sonnet 5 Batch',
      created: 1790000000,
      supported_parameters: ['tools'],
      architecture: { input_modalities: ['text', 'image'] },
    },
    {
      id: 'anthropic/claude-sonnet-5',
      name: 'Anthropic: Claude Sonnet 5',
      created: 1785000000,
      supported_parameters: ['tools'],
      architecture: { input_modalities: ['text', 'image'] },
    },
    {
      id: 'google/gemini-4-hydrogen',
      name: 'Google: Gemini 4 Hydrogen',
      created: 1790000000,
      supported_parameters: ['tools'],
      architecture: { input_modalities: ['text', 'image'] },
    },
  ];

  const catalog = buildOpenRouterModelCatalog(sampleData);
  assert.equal(catalog.models[0].id, 'openrouter/auto');
  assert.equal(catalog.models[1].id, 'google/gemini-4-hydrogen');
  assert.equal(catalog.models[2].id, 'anthropic/claude-sonnet-5');
  assert.equal(catalog.models.length, 3);
  assert.equal(catalog.allLiveIds.has('some/text-only-no-tools'), true);
  assert.equal(catalog.allLiveIds.has('google/gemini-2.5-flash'), false);

  const fetched = await fetchOpenRouterModelCatalog({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ data: sampleData }),
    }),
  });
  assert.equal(fetched.models[0].id, 'openrouter/auto');
  assert.equal(fetched.models[1].id, 'google/gemini-4-hydrogen');
});
