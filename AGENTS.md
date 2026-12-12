# TabSocket Workspace Rules

## MCP Package Release & Dogfooding Workflow

- **Always keep the user's normal Antigravity MCP config (`~/.gemini/config/mcp_config.json`) on the official published package (`npx -y tabsocket-mcp`)**, matching what end users run — never leave it pointing at a local developer path (`node .../bridge/mcp-server.js`) as the steady-state setup.
- **Whenever changes touch the npm-published MCP package** (`bridge/mcp-server.js`, `src/tools/definitions.js`, or `package.json`):
  1. **Test locally first** (automated unit/E2E tests and local verification that the changes work).
  2. **Once verified working locally, publish the new version to npm** (bump `package.json` version and run `npm publish`) so the official `npx -y tabsocket-mcp` picks up the changes, and reload the Chrome extension + MCP servers.
- **Proactively remind the user** of this local-test-then-npm-publish workflow whenever they hit an MCP mismatch/missing-tool issue or finish an MCP change and want to use it via the official setup.
