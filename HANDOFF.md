# TabSocket — Project Handoff

## 1. Product Vision & Current Status

**TabSocket** is an open, multi-model **Claude in Chrome** alternative built on Chrome Manifest V3, designed to be packaged and sold both on the **Chrome Web Store** and as a companion **CLI / MCP browser plugin** for coding agents (**Antigravity**, **OpenCode**, **Claude Code**, **Codex CLI**, **Cursor**).

- **Status**: Zero-dependency MVP plus Claude-in-Chrome tool parity (v0.2.0). **26/26 unit tests** (`npm test`) and an **18-check real-Chrome E2E** (`npm run e2e`) pass.
- **v0.3.0 (answers the top Claude in Chrome complaints on GitHub)**: user-owned site rules (allow / ask / read-only / block) that also gate MCP calls, with an approval popup (`sidepanel/approve.html`) and "for this session" approvals; agent tabs in a separate unfocused window (`foreground` param to opt in); tab-group cleanup on CLI exit plus a 3-hour stale sweep; `save_to` for screenshots, `save_pdf`, `file_upload` with path sandboxing in the bridge. New: `src/background/site-policy.js`, `tests/site-policy.test.js`; `npm run e2e` now runs 18 checks.
- **Agent cursor & live glow**: while the agent drives a tab, the page shows a visible cursor that glides to each click, type, hover, drag or scroll target (with a click ripple), a glowing cyan-to-indigo border, and a "TabSocket is working…" pill with **Stop**. The colours are our own, not Claude's orange. All of it is hidden during screenshots, and the idle timeout lives in the content script so a suspended service worker can't leave the glow on. A real click on Stop aborts a side-panel run and makes MCP calls on that tab fail for 60 s. Setting: **Show agent cursor & live glow** (`showAgentCursor`). Code: overlay section in `src/content/content.js`; `markLive`, `toolTab`, `cursorMove` and `withOverlayHidden` in `src/background/service_worker.js`. `npm run e2e` now runs 23 checks.
- **v0.2.0 parity work**: accessibility-tree `read_page` with stable refs, `find`, `form_input`, `get_page_text`, `computer` (trusted CDP mouse/keyboard, screenshot-coordinate space, zoom), `javascript_exec`, `read_console`, `read_network`, `tabs_create`, `resize_window`; optional `tab_id` on every tool; one Chrome tab group per MCP session; several CLIs share one bridge port; MCP `instructions` + tool annotations + protocol negotiation; Claude Code / Codex copy buttons. New files: `src/background/cdp.js`, `tests/parity.test.js`, `tests/e2e/`.
- **Live Dev Process**: Local MCP tunnel bridge may be started with `TABSOCKET_BRIDGE_PORT=41937 TABSOCKET_BRIDGE_TOKEN=tabsocket-dev-token node bridge/mcp-server.js` (already pre-filled in extension defaults for instant local testing).

---

## 2. Repository Structure

```text
/Users/shakti/startup/plugin
├── manifest.json                   # Chrome Manifest V3 (sidePanel, scripting, storage, identity)
├── package.json                    # Scripts + bin ("tabsocket-mcp": "./bridge/mcp-server.js")
├── README.md                       # Quick-start & MCP connection guide
├── HANDOFF.md                      # This handoff document
├── icons/                          # Generated PNG icons (16, 32, 48, 128px)
├── scripts/
│   └── generate-icons.mjs          # Zero-dependency PNG icon generator
├── sidepanel/
│   ├── index.html                  # Side Panel chat, Settings modal, Account & License modal
│   ├── styles.css                  # Dark-theme UI styling
│   └── app.js                      # Side Panel controller, agent UI, OAuth, MCP copy buttons
├── src/
│   ├── agent/
│   │   └── loop.js                 # Multi-step agent loop with Allow / Allow All / Deny approvals
│   ├── auth/
│   │   ├── client.js               # Signup, login, session check, license activation, credit top-up
│   │   ├── entitlements.js         # Free vs Pro gating (unlocked for 127.0.0.1/localhost dev)
│   │   └── openrouter-oauth.js     # Official OpenRouter OAuth PKCE (S256 + chrome.identity)
│   ├── background/
│   │   └── service_worker.js       # Side panel behavior, tab control, on-demand content injection, MCP tunnel client
│   ├── content/
│   │   └── content.js              # DOM/Shadow DOM indexing, visual highlight overlay, click/type/select/scroll
│   ├── providers/
│   │   ├── config.js               # Provider catalog, models, default settings
│   │   ├── gemini.js               # Gemini API adapter (tool calling, vision, thoughtSignature)
│   │   ├── openai.js               # OpenAI & OpenRouter Chat Completions adapter
│   │   ├── anthropic.js            # Anthropic Messages API adapter (direct-browser header + vision)
│   │   └── index.js                # Unified callLLM() router (including TabSocket Cloud)
│   ├── tools/
│   │   └── definitions.js          # Canonical JSON Schemas for 10 browser tools + safety system prompt
│   └── utils/
│       ├── markdown.js             # XSS-safe Markdown renderer
│       ├── mcp-config.js           # Generates MCP config JSON for Antigravity/Cursor & OpenCode
│       └── storage.js              # chrome.storage.local wrapper with deep merge
├── bridge/
│   └── mcp-server.js               # Zero-dependency MCP stdio server + localhost HTTP long-poll tunnel
├── server/
│   └── auth-server.js              # Zero-dependency Auth, License, Credits & Managed AI Proxy server
└── tests/
    ├── providers.test.js           # Manifest V3 + Gemini/OpenAI/OpenRouter/Anthropic + Markdown XSS tests
    ├── agent-loop.test.js          # Safe Auto approvals, Allow/Deny flow
    ├── auth.test.js                # Signup, login, HMAC JWT, Pro license activation, entitlements
    ├── mcp-bridge.test.js          # MCP JSON-RPC + token-authenticated tunnel round-trip
    └── all-three-paths.test.js     # OpenRouter OAuth PKCE, Managed Cloud credits proxy, MCP config snippets
```

---

## 3. Core Architecture & Capabilities

### A. Browser Automation & Guardrails
- **10 Canonical Tools** (`src/tools/definitions.js`): `read_page`, `screenshot`, `click_element`, `type_text`, `select_option`, `scroll_page`, `navigate`, `list_tabs`, `switch_tab`, `get_selection`.
- **Reliable DOM Interaction** (`src/content/content.js`): Injects on demand, traverses open Shadow DOM, assigns temporary `data-tabsocket-ref` indices to visible interactive elements, flashes an indigo highlight ring on each action, and uses native property setters so React/Vue controlled inputs register typed text.
- **Safety Guardrails**:
  - Three modes: `Safe Auto` (default — auto-reads pages, prompts before clicking/typing/navigating), `Ask All`, and `Autonomous`.
  - Webpage output wrapped in `<untrusted_webpage_content>` tags with prompt-injection resistance instructions.
  - Restricted URLs (`chrome://`, `chrome-extension://`, Chrome Web Store, `about:`) blocked cleanly.

### B. Three Official, Store-Safe Auth & Connection Paths
1. **CLI / MCP Browser Tunnel** (`bridge/mcp-server.js`):
   - Lets users leverage their existing **Antigravity**, **Claude Code**, **OpenAI Codex CLI**, or **OpenCode** subscriptions without breaking provider ToS.
   - Exposes `browser_*` tools over MCP stdio and bridges calls to Chrome via a token-authenticated localhost HTTP long-poll tunnel (`X-TabSocket-Token`).
   - Settings UI includes a live connection badge (`Off` / `Waiting for CLI` / `Connected`) and one-click **Copy Antigravity / Cursor MCP** and **Copy OpenCode MCP** buttons.
2. **1-Click OpenRouter OAuth PKCE** (`src/auth/openrouter-oauth.js`):
   - Uses `chrome.identity.launchWebAuthFlow` + SHA-256 `S256` PKCE against `https://openrouter.ai/auth` → `POST https://openrouter.ai/api/v1/auth/keys`.
   - Automatically provisions a scoped `sk-or-v1-...` key unlocking Gemini, OpenAI, Claude, and 300+ models in one click.
3. **BYOK API Keys + Managed TabSocket Cloud Credits** (`server/auth-server.js`, `src/providers/index.js`):
   - Users can paste their own Gemini / OpenAI / OpenRouter / Anthropic keys locally (`chrome.storage.local`), **or** sign into **TabSocket Cloud** to spend managed credits (`50` starter credits on signup, `+1000` on Pro license key activation, `POST /api/v1/chat/completions` forwarding via `TABSOCKET_UPSTREAM_API_KEY`).

---

### C. Added in the Claude-in-Chrome gap work

- **Refs** carry a per-document tag (`ref_kqz_12`); stale refs are rejected. Content script runs in all frames; the service worker routes a call to the frame that owns the ref (`frameIdForRef`) and adds the frame offset for trusted clicks.
- **Results** carry `page_changed`, `opened_tabs`, `downloads`, `dialog_open`; page-derived text is inside `<untrusted_webpage_content>` with forged tags escaped (`src/utils/untrusted.js`).
- **MCP-only tools:** `batch`, `record_start` / `record_stop` / `run_flow` (flow files written by the bridge under `tabsocket-flows/`), `page_tools` (WebMCP). `tabsocket-mcp doctor` diagnoses the connection.
- **Bridge:** no default token, one poller per browser (`TABSOCKET_BROWSER`), `POST /progress` keeps a call alive during an approval. The extension still works with the published 0.3.3 bridge; the new bridge features need an npm publish.
- **Side panel:** `src/agent/loop.js` pins the run to a tab, asks the service worker for the site-rule verdict (`POLICY_CHECK`), and answers every tool call on Stop. `src/providers/http.js` holds the SSE reader and typed API errors; `callLLM` retries. The Anthropic adapter streams, caches, replays reply blocks unchanged (thinking blocks must not be edited), and falls back to a plain request if an endpoint rejects the optional features.
- **Not verified live:** the Anthropic request features (streaming, caching, server-side clearing, refusal fallback) are covered by unit tests with a fake server only; no real API call was made. WebMCP was tested against a stand-in with the documented API shape, not a Chrome build that ships it.

## 4. How to Run & Test Live in Chrome

### Run Automated Tests
```bash
npm test
```
Expected: all passing (zero external npm dependencies required).

### Load Unpacked in Chrome (Brave / Edge / Arc)
1. Go to `chrome://extensions` → enable **Developer mode** → click **Load unpacked** → select `/Users/shakti/startup/plugin`.
2. Click the **TabSocket** icon to open the Side Panel.

### Test Path 1: Live CLI / MCP Tunnel (Local Dev Unlocked)
1. Start the bridge (if not already running):
   ```bash
   TABSOCKET_BRIDGE_PORT=41937 TABSOCKET_BRIDGE_TOKEN=tabsocket-dev-token node bridge/mcp-server.js
   ```
2. In the Side Panel → **Settings** → enable **CLI / MCP Tunnel** (the URL is pre-filled; paste `tabsocket-dev-token` as the token for this local test, or use the token generated at install in both places) → click **Save Settings**.
3. Register in Antigravity (`~/.gemini/config/mcp_config.json`):
   ```json
   {
     "mcpServers": {
       "tabsocket": {
         "command": "node",
         "args": ["/Users/shakti/startup/plugin/bridge/mcp-server.js"],
         "env": {
           "TABSOCKET_BRIDGE_TOKEN": "tabsocket-dev-token",
           "TABSOCKET_BRIDGE_PORT": "41937"
         }
       }
     }
   }
   ```
   Then reload MCP servers in Antigravity (**Additional Options `...` → MCP Servers**).

### Test Path 2: 1-Click OpenRouter OAuth
- Click **1-Click OpenRouter** in the Side Panel banner (or Settings → OpenRouter → **Connect OpenRouter**).

### Test Path 3: Local Auth, Pro License & Managed Cloud Credits
1. Start the local auth + proxy server:
   ```bash
   TABSOCKET_UPSTREAM_API_KEY=<your-openrouter-or-openai-key> npm run auth-server
   ```
2. In the Side Panel header, click **Sign In** → **Create Account**.
3. Activate Pro using demo key `TABSOCKET-PRO-DEMO-2026` (unlocks Pro badge + `+1000` credits; also has a **+500 Demo Credits** button).
4. Select **TabSocket Cloud** from the provider dropdown and chat!

---

## 5. Known Caveats & Next Steps Before Commercial Launch

0. **Remaining parity gaps (from the v0.2.0 plan)**:
   - Next from the research (Tier 2): WebMCP (`navigator.modelContext`) tool discovery, Bedrock / Vertex / Azure providers, named browsers/profiles for multi-browser targeting, a `tabsocket doctor` command, detection of Edge / Brave / Arc / Vivaldi.
   - No plan-approval step (`update_plan`) in the side panel; no file upload, GIF recording or cross-origin iframe support.
   - `npx -y tabsocket-mcp` in the copied configs only works once the package is published to npm; until then use `node /abs/path/bridge/mcp-server.js`.
   - Fixed in v0.4: there is no default pairing token. Each install generates its own; the bridge refuses to listen without `TABSOCKET_BRIDGE_TOKEN`.

1. **Live Chrome Smoke Test** *(Immediate Next Step)*:
   - Load unpacked in Chrome and test clicking/typing on real sites (React apps, forms, multi-tab workflows), OpenRouter OAuth redirect flow, and Antigravity MCP round-trip.
2. **Seamless Zero-Copy-Paste CLI Pairing**:
   - Add a `npx tabsocket-mcp install` CLI command that registers a **Chrome Native Messaging Host** (`chrome.runtime.connectNative`) bound to the published Extension ID and auto-writes MCP config into Antigravity, OpenCode, Claude Code, and Cursor.
   - Optionally build a **Hosted Cloud Streamable-HTTP MCP Relay** (`https://mcp.yourdomain.com/mcp`) so CLI users don't need Node installed locally (Chrome connects outbound to your relay).
3. **Production Backend & Payments**:
   - Move `server/auth-server.js` storage from `.data/auth-db.json` to Postgres/SQLite/Supabase, set a real `TABSOCKET_AUTH_SECRET`, and deploy behind HTTPS.
   - Connect **Stripe** or **Lemon Squeezy** webhooks to `/api/license/activate` and `/api/credits/topup`.
   - Remove the `localDev` bypass in `sidepanel/app.js` if you want localhost tunnel Pro-gated in production.
4. **Chrome Web Store Submission**:
   - Add a Privacy Policy URL, store listing screenshots/promo tiles, and consider scoping `<all_urls>` or documenting permission justifications cleanly for Chrome Web Store review.
