/**
 * Generates ready-to-use MCP setup commands and manual config snippets
 * for MCP-compatible coding agents and CLIs.
 */

function quoteShellArg(value) {
  const s = String(value ?? '');
  if (/^[A-Za-z0-9._:/@-]+$/.test(s)) return s;
  return JSON.stringify(s);
}

export function buildMcpConfigSnippet({
  target = 'standard', // 'setup' | 'standard' (JSON) | 'opencode' | 'toml' | 'codex'
  token = 'YOUR_PAIRING_TOKEN',
  port = 41937,
  browser = '',
  command = 'npx',
  args = ['-y', 'tabsocket-mcp@latest'],
} = {}) {
  const resolvedToken = token || 'YOUR_PAIRING_TOKEN';
  const resolvedPort = Number(port) || 41937;
  const resolvedBrowser = String(browser || '').trim();

  if (target === 'setup') {
    const parts = [command, ...args, 'setup', '--token', quoteShellArg(resolvedToken)];
    if (resolvedPort !== 41937) parts.push('--port', String(resolvedPort));
    if (resolvedBrowser) parts.push('--browser', quoteShellArg(resolvedBrowser));
    return parts.join(' ');
  }

  const env = {
    TABSOCKET_BRIDGE_TOKEN: resolvedToken,
    TABSOCKET_BRIDGE_PORT: String(resolvedPort),
    ...(resolvedBrowser ? { TABSOCKET_BROWSER: resolvedBrowser } : {}),
  };

  if (target === 'toml' || target === 'codex') {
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
