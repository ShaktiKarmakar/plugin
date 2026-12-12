import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  runSetup,
  readSavedConfig,
  resolveBridgeConfig,
  defaultConfigPath,
} from '../bridge/mcp-server.js';
import { buildMcpConfigSnippet } from '../src/utils/mcp-config.js';

test('buildMcpConfigSnippet builds 1-command setup and includes @latest + TABSOCKET_BROWSER', () => {
  const setupBasic = buildMcpConfigSnippet({ target: 'setup', token: 'tok_abc', port: 41937 });
  assert.equal(setupBasic, 'npx -y tabsocket-mcp@latest setup --token tok_abc');

  const setupCustom = buildMcpConfigSnippet({ target: 'setup', token: 'tok_abc', port: 42000, browser: 'Work Profile' });
  assert.equal(setupCustom, 'npx -y tabsocket-mcp@latest setup --token tok_abc --port 42000 --browser "Work Profile"');

  const std = JSON.parse(buildMcpConfigSnippet({ target: 'standard', token: 'tok_abc', port: 41937, browser: 'Work' }));
  assert.deepEqual(std.mcpServers.tabsocket.args, ['-y', 'tabsocket-mcp@latest']);
  assert.equal(std.mcpServers.tabsocket.env.TABSOCKET_BROWSER, 'Work');

  const toml = buildMcpConfigSnippet({ target: 'toml', token: 'tok_abc', port: 41937, browser: 'Work' });
  assert.match(toml, /\[mcp_servers\.tabsocket\]/);
  assert.match(toml, /tabsocket-mcp@latest/);
  assert.match(toml, /TABSOCKET_BROWSER = "Work"/);
});

test('tabsocket-mcp setup auto-detects clients, merges safely, preserves existing config, and saves 0600 config', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tabsocket-setup-'));
  try {
    // Seed existing configs for Antigravity, Cursor (malformed JSON), Codex TOML, and OpenCode.
    const agyPath = path.join(home, '.gemini', 'config', 'mcp_config.json');
    fs.mkdirSync(path.dirname(agyPath), { recursive: true });
    fs.writeFileSync(
      agyPath,
      JSON.stringify({ mcpServers: { existing: { command: 'echo', args: ['hi'] } } }, null, 2)
    );

    const cursorPath = path.join(home, '.cursor', 'mcp.json');
    fs.mkdirSync(path.dirname(cursorPath), { recursive: true });
    fs.writeFileSync(cursorPath, '{ broken json');

    const codexPath = path.join(home, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(codexPath), { recursive: true });
    fs.writeFileSync(
      codexPath,
      'model = "o3"\n\n[mcp_servers.tabsocket]\ncommand = "old"\n\n[mcp_servers.other]\ncommand = "keep"\n'
    );

    const opencodePath = path.join(home, '.config', 'opencode', 'opencode.json');
    fs.mkdirSync(path.dirname(opencodePath), { recursive: true });
    fs.writeFileSync(opencodePath, JSON.stringify({ theme: 'dark' }));

    const lines = [];
    const code = await runSetup(
      ['--token', 'secret-tok-123', '--port', '41999', '--browser', 'Work', '--skip-check'],
      (l) => lines.push(l),
      { home }
    );
    assert.equal(code, 0);

    // Saved config exists with mode 0600 and feeds resolveBridgeConfig when env is unset.
    const cfgPath = defaultConfigPath(home);
    assert.deepEqual(readSavedConfig(cfgPath), { token: 'secret-tok-123', port: 41999, browser: 'Work' });
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(cfgPath).mode & 0o777, 0o600);
    }
    assert.deepEqual(resolveBridgeConfig({}, cfgPath), { token: 'secret-tok-123', port: 41999, browser: 'Work' });
    assert.deepEqual(resolveBridgeConfig({ TABSOCKET_BRIDGE_TOKEN: 'override' }, cfgPath), {
      token: 'override',
      port: 41999,
      browser: 'Work',
    });

    // Antigravity merged cleanly while preserving existing server.
    const agy = JSON.parse(fs.readFileSync(agyPath, 'utf8'));
    assert.deepEqual(agy.mcpServers.existing, { command: 'echo', args: ['hi'] });
    assert.deepEqual(agy.mcpServers.tabsocket, {
      command: 'npx',
      args: ['-y', 'tabsocket-mcp@latest'],
      env: {
        TABSOCKET_BRIDGE_TOKEN: 'secret-tok-123',
        TABSOCKET_BRIDGE_PORT: '41999',
        TABSOCKET_BROWSER: 'Work',
      },
    });

    // Malformed Cursor JSON was skipped and left untouched.
    assert.equal(fs.readFileSync(cursorPath, 'utf8'), '{ broken json');
    assert.match(lines.join('\n'), /Skipped Cursor.*not valid JSON/);

    // Codex TOML replaced existing [mcp_servers.tabsocket] and preserved [mcp_servers.other].
    const codex = fs.readFileSync(codexPath, 'utf8');
    assert.match(codex, /model = "o3"/);
    assert.match(codex, /\[mcp_servers\.other\]\ncommand = "keep"/);
    assert.match(codex, /TABSOCKET_BRIDGE_TOKEN = "secret-tok-123"/);
    assert.equal((codex.match(/\[mcp_servers\.tabsocket\]/g) || []).length, 1);

    // OpenCode merged cleanly while keeping top-level settings.
    const oc = JSON.parse(fs.readFileSync(opencodePath, 'utf8'));
    assert.equal(oc.theme, 'dark');
    assert.equal(oc.mcp.tabsocket.environment.TABSOCKET_BRIDGE_TOKEN, 'secret-tok-123');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('tabsocket-mcp setup supports --dry-run and refuses missing token cleanly', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tabsocket-dry-'));
  try {
    const missingLines = [];
    const missingCode = await runSetup(['--skip-check'], (l) => missingLines.push(l), { home });
    assert.equal(missingCode, 1);
    assert.match(missingLines.join('\n'), /Missing pairing token/);

    const dryLines = [];
    const dryCode = await runSetup(
      ['--token', 'tok-dry', '--client', 'antigravity', '--dry-run'],
      (l) => dryLines.push(l),
      { home }
    );
    assert.equal(dryCode, 0);
    assert.equal(fs.existsSync(defaultConfigPath(home)), false);
    assert.equal(fs.existsSync(path.join(home, '.gemini', 'config', 'mcp_config.json')), false);
    assert.match(dryLines.join('\n'), /\[dry-run\] Would configure Antigravity/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('published npm package files and manifest contain no third-party competitor brand references', () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const published = ['package.json', 'README.md', 'manifest.json', 'bridge/mcp-server.js', 'src/tools/definitions.js'];
  for (const rel of published) {
    const content = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.doesNotMatch(content, /claude/i, `${rel} should not mention third-party brand names`);
  }
});
