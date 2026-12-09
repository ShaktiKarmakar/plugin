/**
 * Generates ready-to-paste MCP config snippets for Antigravity, OpenCode,
 * Claude Code, Cursor, and other MCP-compatible CLIs.
 */

export function buildMcpConfigSnippet({
  target = 'standard', // 'standard' (Antigravity/Cursor/Gemini CLI JSON) | 'opencode' | 'claude' | 'codex'
  token = 'YOUR_PAIRING_TOKEN',
  port = 41937,
  command = 'npx',
  args = ['-y', 'tabsocket-mcp'],
} = {}) {
  const env = {
    TABSOCKET_BRIDGE_TOKEN: token || 'YOUR_PAIRING_TOKEN',
    TABSOCKET_BRIDGE_PORT: String(port || 41937),
  };

  if (target === 'claude') {
    // Claude Code: one shell command
    const envFlags = Object.entries(env).map(([k, v]) => `-e ${k}=${v}`).join(' ');
    return `claude mcp add tabsocket ${envFlags} -- ${[command, ...args].join(' ')}`;
  }

  if (target === 'codex') {
    // Codex CLI: ~/.codex/config.toml
    const tomlStr = (v) => JSON.stringify(String(v));
    return [
      '[mcp_servers.tabsocket]',
      `command = ${tomlStr(command)}`,
      `args = [${args.map(tomlStr).join(', ')}]`,
      `env = { ${Object.entries(env).map(([k, v]) => `${k} = ${tomlStr(v)}`).join(', ')} }`,
      '',
    ].join('\n');
  }

  if (target === 'opencode') {
    return JSON.stringify(
      {
        mcp: {
          tabsocket: {
            type: 'local',
            command: [command, ...args],
            environment: env,
            enabled: true,
          },
        },
      },
      null,
      2
    );
  }

  return JSON.stringify(
    {
      mcpServers: {
        tabsocket: {
          command,
          args,
          env,
        },
      },
    },
    null,
    2
  );
}
