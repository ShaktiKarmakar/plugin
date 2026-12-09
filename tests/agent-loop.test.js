import test from 'node:test';
import assert from 'node:assert/strict';

import { runAgentLoop } from '../src/agent/loop.js';
import { DEFAULT_SETTINGS } from '../src/providers/config.js';

test('agent loop auto-executes read tools and requests approval for mutating actions in safe_auto mode', async () => {
  const settings = {
    ...DEFAULT_SETTINGS,
    permissionMode: 'safe_auto',
  };

  const messages = [{ role: 'user', text: 'Read page then click button 2' }];
  const approvalPrompts = [];
  const executed = [];
  let turn = 0;

  const outcome = await runAgentLoop({
    settings,
    messages,
    callLLMImpl: async () => {
      turn += 1;
      if (turn === 1) {
        return {
          text: 'Inspecting page first.',
          toolCalls: [{ id: 't1', name: 'read_page', arguments: {} }],
        };
      }
      if (turn === 2) {
        return {
          text: 'Now clicking element 2.',
          toolCalls: [{ id: 't2', name: 'click_element', arguments: { element_id: 2 } }],
        };
      }
      return { text: 'All done!', toolCalls: [] };
    },
    requestApproval: async (tc) => {
      approvalPrompts.push(tc.name);
      return 'allow';
    },
    executeTool: async (name, args) => {
      executed.push({ name, args });
      return { content: JSON.stringify({ ok: true, name }) };
    },
  });

  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.steps, 3);
  // read_page did NOT require approval; click_element DID require approval
  assert.deepEqual(approvalPrompts, ['click_element']);
  assert.deepEqual(
    executed.map((e) => e.name),
    ['read_page', 'click_element']
  );
});

test('agent loop feeds denied status back to LLM when user declines an action', async () => {
  const settings = {
    ...DEFAULT_SETTINGS,
    permissionMode: 'ask',
  };
  const messages = [{ role: 'user', text: 'Navigate away' }];
  let turn = 0;

  const outcome = await runAgentLoop({
    settings,
    messages,
    callLLMImpl: async ({ messages: msgs }) => {
      turn += 1;
      if (turn === 1) {
        return {
          text: '',
          toolCalls: [{ id: 't1', name: 'navigate', arguments: { url: 'https://example.com' } }],
        };
      }
      const lastToolMsg = msgs[msgs.length - 1];
      assert.equal(lastToolMsg.role, 'tool');
      assert.ok(lastToolMsg.content.includes('"denied":true'));
      return { text: 'Understood, I did not navigate.', toolCalls: [] };
    },
    requestApproval: async () => 'deny',
    executeTool: async () => {
      throw new Error('Should not execute denied tool');
    },
  });

  assert.equal(outcome.status, 'completed');
  assert.equal(messages[messages.length - 1].text, 'Understood, I did not navigate.');
});
