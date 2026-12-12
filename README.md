<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="icons/logo-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="icons/logo-light.svg" />
    <img src="icons/logo-dark.svg" width="88" height="88" alt="TabSocket logo" />
  </picture>
</p>

# TabSocket

An open, multi-model **AI browser agent** built on Chrome Manifest V3 — plus a built-in **MCP Browser Tunnel** so any MCP-compatible coding agent or CLI can control your real, logged-in browser with clear privacy indicators and user-owned site permissions.

## Features

- **Bring Any AI Model**: Native tool-calling + vision support for **Google Gemini**, **OpenAI**, **OpenRouter**, and **Anthropic** (plus custom model IDs & custom OpenAI-compatible base URLs like Ollama or your own SaaS proxy).
- **Full Browser Automation Side Panel**: Inspect DOM & interactive elements (`read_page`), capture visual screenshots (`screenshot`), click, type (React/Vue-compatible), select dropdowns, scroll, navigate, and open, switch, or close tabs.
- **Privacy & Active-AI Indicators**: Whenever an AI agent uses a tab, the page displays an animated cyan-to-indigo privacy border with the active agent label and a trusted **Stop** button, mirrored in the Chrome toolbar badge (`LIVE` / `CLI`) and the Side Panel privacy strip.
- **Safety & Guardrails**: Choose between `Safe Auto` (auto-reads pages, asks before clicking/typing/navigating), `Ask Every Time`, or `Autonomous`, with untrusted webpage delimiters against prompt injection.
- **1-Command CLI & MCP Tunnel (`tabsocket-mcp`)**: Token-authenticated localhost bridge exposing all browser tools over standard **Model Context Protocol (MCP)** so external CLIs can leverage your logged-in browser sessions.

---

## 3 Official Authentication & Connection Paths

1. **CLI / MCP Browser Tunnel (Use Any MCP-Compatible Agent or CLI)**:
   - Open the TabSocket Side Panel → click **Connect CLI** in the header → click **Copy Setup Command** (auto-enables and saves the tunnel).
   - Paste the command into your terminal (`npx -y tabsocket-mcp@latest setup --token <token>`). It auto-detects installed MCP clients, safely merges TabSocket, and verifies the live connection.
2. **1-Click OpenRouter OAuth PKCE (No Key Copy-Paste)**:
   - Click **1-Click OpenRouter** in the Side Panel banner (or inside Settings → OpenRouter).
   - Sign in once via `chrome.identity.launchWebAuthFlow` to automatically provision a scoped OpenRouter key unlocking 300+ models.
3. **BYOK API Keys or TabSocket Cloud (Managed Credits)**:
   - Paste your own Gemini, OpenAI, OpenRouter, or Anthropic API keys locally, **or** select **TabSocket Cloud** and sign in to your TabSocket account.
   - To test **TabSocket Cloud** locally with real model responses, run:
     ```bash
     TABSOCKET_UPSTREAM_API_KEY=your-openrouter-or-openai-key npm run auth-server
     ```

## Quick Start (Chrome / Brave / Edge / Arc)

1. *(Optional for testing Sign In & Pro license gating locally)* Start the local auth server in a terminal:
   ```bash
   npm run auth-server
   ```
2. Open `chrome://extensions` in your Chromium browser.
3. Enable **Developer mode** (top right).
4. Click **Load unpacked** and select this repository folder.
5. Click the **TabSocket** toolbar icon to open the Side Panel.
6. Click **Sign In** → create an account (and optionally activate the local demo Pro key `TABSOCKET-PRO-DEMO-2026` to unlock Autonomous mode and the CLI/MCP tunnel).
7. Click the gear icon, paste an API key for **Gemini**, **OpenAI**, **OpenRouter**, or **Anthropic**, and click **Save Settings**.

---

## Connecting External MCP Clients & CLIs

### Recommended: 1-Command Setup

1. Open the TabSocket Side Panel and click **Connect CLI** in the header.
2. Click **Copy Setup Command** (TabSocket automatically generates a pairing token, enables the tunnel, and saves your settings).
3. Run the command in your terminal:

```bash
npx -y tabsocket-mcp@latest setup --token <your-token>
```

`setup` detects installed MCP clients on your machine, safely merges `tabsocket` without overwriting existing servers, stores your local config in `~/.tabsocket/config.json` (mode `0600`), and runs a live connection check. Pass `--client <name>` to target specific clients or `--dry-run` to preview changes.

### Manual MCP Config

You can also expand **Manual config & advanced options** inside **Connect CLI** to copy standard MCP JSON, TOML, or OpenCode JSON:

```json
{
  "mcpServers": {
    "tabsocket": {
      "command": "npx",
      "args": ["-y", "tabsocket-mcp@latest"],
      "env": {
        "TABSOCKET_BRIDGE_TOKEN": "paste-your-generated-token-here",
        "TABSOCKET_BRIDGE_PORT": "41937"
      }
    }
  }
}
```

Several CLIs can run at once with the same token: the first MCP process owns the port and the others forward through it. Each CLI session gets its **own Chrome tab group** ("TabSocket · <client name>"), so agents never take over the tab you are using.

### Your site rules, not a hidden blocklist

Settings → **Site permissions** lists every rule, stored only in your browser:

- **Allow**: agents act without asking. **Ask** (default for CLI agents): reading is automatic; the first click/type/navigation on a site opens an approval popup ("Allow on this site for this session", "Allow once", "Always allow", "Make read-only", "Deny"); `javascript_exec` and `file_upload` ask every time. **Read-only**: reading works, actions are refused. **Block**: nothing runs and navigation is refused.
- `localhost`, `127.0.0.1`, `*.test` and `*.localhost` are allowed unless you add a rule (`.local` and `.internal` names are not: those are real machines on your network). A tab outside the agent's own tab group is yours: on an "ask" site the agent must ask before even reading it. Agents get a clear message naming the rule when something is refused.

### What an action caused

Results report side effects instead of leaving the agent to guess: `dialog_opened` when the page shows an alert / confirm / prompt (the page is frozen until the agent answers with `computer` action `dialog`), `opened_tabs` when a click opens a new tab (it joins the session's tab group), and `downloads` when a file starts downloading. If an action lands on a site you blocked, the tab is sent back and the agent is told.

### Several browsers or profiles

Give each profile a **Browser name** in Settings. One bridge serves them all; set `TABSOCKET_BROWSER=Work` in a CLI's MCP config to pick one, otherwise the most recently active browser is used and a session stays on the browser it started in.

### Works in the background

Agent tabs open in a separate unfocused window by default (or as background tabs in your window), so agents never pull focus or steal your keyboard. Pass `foreground: true` to `tabs_create` / `switch_tab` to watch. When a CLI exits, its tab group is ungrouped (or closed, or kept: your choice in Settings); sessions idle for 3 hours are tidied automatically.

### Files (MCP clients)

- `browser_screenshot` / `browser_computer` screenshot accept `save_to: "evidence/bug-12.png"` to keep a full-resolution copy.
- `browser_save_pdf` saves the page as a PDF with no print dialog (the side panel downloads it).
- `browser_file_upload` attaches local files to an `<input type="file">` with no size cap.
- Paths are relative to the CLI's working directory and must stay inside it (or `TABSOCKET_FILES_DIR`); hidden folders such as `.ssh` and `.git` are refused, so a malicious page cannot talk an agent into uploading your keys.

### Browser tools (same set for the side panel and every MCP client)

| Tool | What it does |
|---|---|
| `browser_list_tabs`, `browser_tabs_create`, `browser_switch_tab`, `browser_close_tab` | Session tabs (tab group) and closing one or more tabs (`tab_id` / `tab_ids`, asking before closing tabs outside the session); every other tool takes an optional `tab_id` |
| `browser_navigate`, `browser_resize_window` | URL / back / forward / reload (`force: true` to leave a page that asks "Leave site?"); window size for responsive testing |
| `browser_read_page` | Accessibility tree with refs tied to the page that issued them (`ref_kqz_12`); a ref from before a navigation is rejected, never re-matched; `filter: interactive`, `ref_id` subtree, `depth`, `max_chars` |
| `browser_find` | Plain-language element search (“search box”, “Sign in button”) returning refs |
| `browser_get_page_text`, `browser_get_selection` | Readable article/main text; user's highlighted text |
| `browser_click_element`, `browser_type_text`, `browser_form_input`, `browser_select_option`, `browser_scroll_page` | Ref-based actions; `form_input` handles checkbox, radio, select, date, range, contenteditable |
| `browser_screenshot`, `browser_computer` | Screenshot (`scale: 0.5` for a quarter of the tokens) + coordinate actions: click / double / triple / right click, hover, drag, type, key chords (`ctrl+a`, `cmd+shift+t`), wheel scroll, wait, zoom, and `dialog` to answer a JavaScript alert / confirm / prompt |
| `browser_javascript_exec`, `browser_read_console`, `browser_read_network` | Debugging web apps: evaluate JS, console + exceptions, request log |
| `browser_save_pdf`, `browser_file_upload` | Page to PDF; attach local files (MCP only) |
| `browser_batch` | Several tool calls in one round trip (MCP only): runs in order, stops at the first failure, each step still checked against your site rules |
| `browser_record_start`, `browser_record_stop`, `browser_run_flow` | Record a task once, replay it with no model calls (MCP only). Steps are saved as `tabsocket-flows/<name>.json` with role-and-name locators and `{{variables}}`; a replay stops at the first step it cannot match and returns the page so the agent can repair it |
| `browser_page_tools` | List and call the tools a page offers to agents itself (WebMCP, `document.modelContext`). Calling one counts as an action under your site rules |

**Less re-reading.** Every action result carries `page_changed`: which controls appeared, disappeared or changed, so the agent rarely needs a full `read_page` after a click. Results also report `opened_tabs`, `downloads` and an open `dialog`.

**Frames and shadow DOM.** `read_page` and `find` include cross-origin iframes (payment forms, embedded editors, consent boxes) and closed shadow roots. A ref inside a frame is clicked and typed into like any other. Limits: `page_changed` and `get_page_text` cover the top frame, and `file_upload` cannot target an input inside a frame.

Input is **trusted** (real mouse and keyboard events through `chrome.debugger`, `event.isTrusted === true`), so canvas apps, rich editors and anti-automation forms behave as they do for a person. Chrome shows its "started debugging this browser" bar while the agent is active; the debugger detaches after 5 idle minutes. Turn off **Trusted input** in Settings to fall back to synthetic DOM events.

MCP details: protocol `2025-06-18` (negotiates down to `2024-11-05`), server `instructions` describing how to use the tools, and per-tool `annotations` (`readOnlyHint`, `destructiveHint`).

---

## The side panel agent

- **Stays on one tab.** A run is pinned to the tab you were on when you sent the message; switching tabs yourself does not redirect it.
- **Streams** replies as they are written (Anthropic, OpenAI, OpenRouter) and **retries** rate limits, overload and network drops with backoff.
- **Prompt caching** on Anthropic: tools, system prompt and the conversation so far are cached, so each step re-reads them at a fraction of the price. Old tool results are cleared on Anthropic's side; for other providers old screenshots are dropped in batches.
- **Same site rules as MCP agents.** A site set to "ask" prompts in the panel even in Auto mode, with an "Always allow" choice; blocked and read-only sites are refused.
- **Stop is clean.** Stopping mid-turn answers the unfinished tool calls as cancelled, so the next message works.
- **Anthropic models:** latest Anthropic preset models supported with automatic migration for retired model IDs.

---

## When the connection does not work

```bash
npx -y tabsocket-mcp@latest doctor
```

If you ran `setup`, `doctor` reads your token automatically from `~/.tabsocket/config.json` (or pass `TABSOCKET_BRIDGE_TOKEN=<your token>` explicitly). It reports which link is broken — no token, no bridge on the port, a different token, or no browser connected — and lists connected browsers by name. There is no default token: each install of the extension generates its own, and the bridge will not listen without one.

## Running Tests

```bash
npm run icons
npm test        # unit + MCP protocol tests
npm run e2e     # loads the extension into headless Chrome and drives it over MCP stdio
```
