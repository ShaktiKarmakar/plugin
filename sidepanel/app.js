import { PROVIDERS, getEffectiveModel } from '../src/providers/config.js';
import { fetchOpenRouterModelCatalog } from '../src/providers/openrouter-models.js';
import { runAgentLoop } from '../src/agent/loop.js';
import { loadSettings, saveSettings } from '../src/utils/storage.js';
import { renderMarkdown } from '../src/utils/markdown.js';
import {
  DEFAULT_AUTH_URL,
  signUp,
  logIn,
  fetchSession,
  activateLicense,
  topUpCredits,
} from '../src/auth/client.js';
import { getEntitlements, isLocalBridgeUrl } from '../src/auth/entitlements.js';
import { connectWithOpenRouter } from '../src/auth/openrouter-oauth.js';
import { buildMcpConfigSnippet } from '../src/utils/mcp-config.js';
import {
  SITE_RULES_KEY,
  DEFAULT_SITE_RULES,
  SITE_MODES,
  normaliseSite,
  upsertRule,
  removeRule,
} from '../src/background/site-policy.js';

const MODE_LABELS = {
  safe_auto: 'Safe Auto',
  ask: 'Ask All',
  auto: 'Autonomous',
};

const MODE_ORDER = ['safe_auto', 'ask', 'auto'];

let settings = null;
let messages = [];
let pendingScreenshot = null;
let abortController = null;
let settingsTabProvider = 'gemini';
let draftProviders = null;
let authModalMode = 'login'; // 'login' | 'signup'
let openRouterCatalog = null;
let openRouterOAuthRunning = false;

// DOM refs
const cliStatusBtn = document.getElementById('cliStatusBtn');
const cliStatusLabel = document.getElementById('cliStatusLabel');
const accountBtn = document.getElementById('accountBtn');
const providerSelect = document.getElementById('providerSelect');
const modelSelect = document.getElementById('modelSelect');
const tabTitle = document.getElementById('tabTitle');
const tabStatusDot = document.getElementById('tabStatusDot');
const privacyStrip = document.getElementById('privacyStrip');
const privacyStripText = document.getElementById('privacyStripText');
const privacyStopBtn = document.getElementById('privacyStopBtn');
const privacyManageBtn = document.getElementById('privacyManageBtn');
const modeBadge = document.getElementById('modeBadge');
const screenshotBtn = document.getElementById('screenshotBtn');
const apiKeyBanner = document.getElementById('apiKeyBanner');
const bannerMessage = document.getElementById('bannerMessage');
const bannerProviderName = document.getElementById('bannerProviderName');
const bannerOpenRouterOAuthBtn = document.getElementById('bannerOpenRouterOAuthBtn');
const bannerSetupBtn = document.getElementById('bannerSetupBtn');
const chatFeed = document.getElementById('chatFeed');
const emptyState = document.getElementById('emptyState');
const composerForm = document.getElementById('composerForm');
const promptInput = document.getElementById('promptInput');
const sendBtn = document.getElementById('sendBtn');
const stopBtn = document.getElementById('stopBtn');
const newChatBtn = document.getElementById('newChatBtn');
const settingsBtn = document.getElementById('settingsBtn');
const attachmentPreview = document.getElementById('attachmentPreview');
const attachmentThumb = document.getElementById('attachmentThumb');
const removeAttachmentBtn = document.getElementById('removeAttachmentBtn');

// Settings modal refs
const settingsModal = document.getElementById('settingsModal');
const closeSettingsBtn = document.getElementById('closeSettingsBtn');
const providerTabs = document.getElementById('providerTabs');
const openRouterOAuthBox = document.getElementById('openRouterOAuthBox');
const openRouterOAuthBtn = document.getElementById('openRouterOAuthBtn');
const tabSocketCloudBox = document.getElementById('tabSocketCloudBox');
const tabSocketCloudStatusText = document.getElementById('tabSocketCloudStatusText');
const tabSocketCloudAccountBtn = document.getElementById('tabSocketCloudAccountBtn');
const cfgApiKeyField = document.getElementById('cfgApiKeyField');
const cfgApiKey = document.getElementById('cfgApiKey');
const cfgKeyHelpLink = document.getElementById('cfgKeyHelpLink');
const toggleKeyVisBtn = document.getElementById('toggleKeyVisBtn');
const cfgModel = document.getElementById('cfgModel');
const cfgCustomModel = document.getElementById('cfgCustomModel');
const cfgBaseUrl = document.getElementById('cfgBaseUrl');
const cfgPermissionMode = document.getElementById('cfgPermissionMode');
const cfgTrustedInput = document.getElementById('cfgTrustedInput');
const cfgShowAgentCursor = document.getElementById('cfgShowAgentCursor');
const cfgMaxSteps = document.getElementById('cfgMaxSteps');
const cfgSystemPrompt = document.getElementById('cfgSystemPrompt');
const tunnelStatusBadge = document.getElementById('tunnelStatusBadge');
const openCliFromSettingsBtn = document.getElementById('openCliFromSettingsBtn');
const saveSettingsBtn = document.getElementById('saveSettingsBtn');
const saveStatus = document.getElementById('saveStatus');

// Connect CLI modal refs
const cliModal = document.getElementById('cliModal');
const closeCliBtn = document.getElementById('closeCliBtn');
const cliModalBadge = document.getElementById('cliModalBadge');
const cliEnabledToggle = document.getElementById('cliEnabledToggle');
const cliLiveSessionsText = document.getElementById('cliLiveSessionsText');
const cliStopAllBtn = document.getElementById('cliStopAllBtn');
const cliSetupPreview = document.getElementById('cliSetupPreview');
const copySetupCmdBtn = document.getElementById('copySetupCmdBtn');
const cliCopyStatus = document.getElementById('cliCopyStatus');
const cfgTunnelUrl = document.getElementById('cfgTunnelUrl');
const cfgTunnelToken = document.getElementById('cfgTunnelToken');
const cfgBrowserName = document.getElementById('cfgBrowserName');
const genTunnelTokenBtn = document.getElementById('genTunnelTokenBtn');
const copyStdMcpBtn = document.getElementById('copyStdMcpBtn');
const copyTomlMcpBtn = document.getElementById('copyTomlMcpBtn');
const copyOpenCodeMcpBtn = document.getElementById('copyOpenCodeMcpBtn');

let latestLiveStatus = null;

// Account & Auth modal refs
const authModal = document.getElementById('authModal');
const closeAuthBtn = document.getElementById('closeAuthBtn');
const authSignedOutView = document.getElementById('authSignedOutView');
const authSignedInView = document.getElementById('authSignedInView');
const authTabLogin = document.getElementById('authTabLogin');
const authTabSignup = document.getElementById('authTabSignup');
const authForm = document.getElementById('authForm');
const authNameField = document.getElementById('authNameField');
const authName = document.getElementById('authName');
const authEmail = document.getElementById('authEmail');
const authPassword = document.getElementById('authPassword');
const authServerUrl = document.getElementById('authServerUrl');
const authError = document.getElementById('authError');
const authSubmitBtn = document.getElementById('authSubmitBtn');
const acctName = document.getElementById('acctName');
const acctEmail = document.getElementById('acctEmail');
const acctPlanBadge = document.getElementById('acctPlanBadge');
const acctCredits = document.getElementById('acctCredits');
const topUpCreditsBtn = document.getElementById('topUpCreditsBtn');
const entitlementsList = document.getElementById('entitlementsList');
const licenseBox = document.getElementById('licenseBox');
const licenseKeyInput = document.getElementById('licenseKeyInput');
const activateLicenseBtn = document.getElementById('activateLicenseBtn');
const acctFeedback = document.getElementById('acctFeedback');
const signOutBtn = document.getElementById('signOutBtn');

function sendBgMessage(type, extra = {}) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ target: 'TABSOCKET_BG', type, ...extra }, (res) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      resolve(res);
    });
  });
}

function scrollChatToBottom() {
  chatFeed.scrollTop = chatFeed.scrollHeight;
}

function setRunningState(running) {
  sendBtn.classList.toggle('hidden', running);
  stopBtn.classList.toggle('hidden', !running);
  promptInput.disabled = running;
}

function renderProviderDropdowns() {
  providerSelect.innerHTML = '';
  for (const p of Object.values(PROVIDERS)) {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = p.name;
    providerSelect.appendChild(opt);
  }
  providerSelect.value = settings.activeProvider;
  renderModelDropdown();
  updateApiKeyBanner();
  updateModeBadge();
}

function getModelsForProvider(providerId) {
  if (providerId === 'openrouter' && openRouterCatalog?.models?.length) {
    return openRouterCatalog.models;
  }
  return PROVIDERS[providerId]?.models || [];
}

async function refreshOpenRouterModels() {
  try {
    const catalog = await fetchOpenRouterModelCatalog();
    openRouterCatalog = catalog;

    const orCfg = settings?.providers?.openrouter;
    if (
      orCfg &&
      !orCfg.customModel?.trim() &&
      orCfg.model &&
      catalog.allLiveIds?.size > 0 &&
      !catalog.allLiveIds.has(orCfg.model)
    ) {
      const fallbackId = catalog.models[0]?.id || PROVIDERS.openrouter.defaultModel;
      orCfg.model = fallbackId;
      settings = await saveSettings(settings);
      if (draftProviders?.openrouter && !draftProviders.openrouter.customModel?.trim()) {
        draftProviders.openrouter.model = fallbackId;
      }
    }

    if (settings?.activeProvider === 'openrouter') {
      renderModelDropdown();
    }
    if (!settingsModal.classList.contains('hidden') && settingsTabProvider === 'openrouter') {
      const currentVal = cfgModel.value || draftProviders?.openrouter?.model || PROVIDERS.openrouter.defaultModel;
      const models = getModelsForProvider('openrouter');
      cfgModel.innerHTML = '';
      for (const m of models) {
        const opt = document.createElement('option');
        opt.value = m.id;
        opt.textContent = m.label;
        cfgModel.appendChild(opt);
      }
      const nextVal = models.some((m) => m.id === currentVal)
        ? currentVal
        : models[0]?.id || PROVIDERS.openrouter.defaultModel;
      cfgModel.value = nextVal;
      if (draftProviders?.openrouter) {
        draftProviders.openrouter.model = nextVal;
      }
    }
  } catch {
    // Offline or OpenRouter models endpoint unavailable; keep static fallback presets.
  }
}

function renderModelDropdown() {
  const providerId = settings.activeProvider;
  const provider = PROVIDERS[providerId];
  const cfg = settings.providers[providerId];
  const models = getModelsForProvider(providerId);
  modelSelect.innerHTML = '';

  if (cfg.customModel?.trim()) {
    const customOpt = document.createElement('option');
    customOpt.value = `__custom__:${cfg.customModel.trim()}`;
    customOpt.textContent = `Custom: ${cfg.customModel.trim()}`;
    modelSelect.appendChild(customOpt);
  }

  for (const m of models) {
    const opt = document.createElement('option');
    opt.value = m.id;
    opt.textContent = m.label;
    modelSelect.appendChild(opt);
  }

  const desired = cfg.customModel?.trim()
    ? `__custom__:${cfg.customModel.trim()}`
    : cfg.model || provider.defaultModel;

  const hasDesired = Array.from(modelSelect.options).some((o) => o.value === desired);
  if (!hasDesired && desired && !desired.startsWith('__custom__:')) {
    const extraOpt = document.createElement('option');
    extraOpt.value = desired;
    extraOpt.textContent = desired;
    modelSelect.appendChild(extraOpt);
  }

  modelSelect.value = desired || models[0]?.id || provider.defaultModel;
}

function updateApiKeyBanner() {
  const providerId = settings.activeProvider;
  const provider = PROVIDERS[providerId];
  const isReady = provider?.usesAccountAuth
    ? Boolean(settings.auth?.token)
    : Boolean(settings.providers[providerId]?.apiKey?.trim());

  bannerProviderName.textContent = provider?.name || providerId;
  if (provider?.usesAccountAuth) {
    bannerMessage.innerHTML = 'Sign in to <strong>TabSocket Cloud</strong> to use managed credits.';
    bannerSetupBtn.textContent = 'Sign In';
  } else {
    bannerMessage.innerHTML = `Add your <strong>${provider?.name || providerId}</strong> key or connect OpenRouter in 1 click.`;
    bannerSetupBtn.textContent = 'Configure';
  }
  apiKeyBanner.classList.toggle('hidden', isReady);
}

function updateModeBadge() {
  modeBadge.textContent = MODE_LABELS[settings.permissionMode] || 'Safe Auto';
}

function renderAccountUI() {
  const ent = getEntitlements(settings.auth);
  if (ent.signedIn) {
    const user = settings.auth.user;
    const shortName = user.name || user.email.split('@')[0];
    accountBtn.textContent = ent.plan === 'pro' ? `PRO · ${shortName}` : shortName;
    accountBtn.classList.toggle('pro', ent.plan === 'pro');
  } else {
    accountBtn.textContent = 'Sign In';
    accountBtn.classList.remove('pro');
  }
}

function renderAuthModalContent() {
  const ent = getEntitlements(settings.auth);
  authError.classList.add('hidden');
  acctFeedback.classList.add('hidden');

  if (ent.signedIn) {
    const user = settings.auth.user;
    authSignedOutView.classList.add('hidden');
    authSignedInView.classList.remove('hidden');

    acctName.textContent = user.name || user.email;
    acctEmail.textContent = user.email;
    acctPlanBadge.textContent = ent.plan.toUpperCase();
    acctPlanBadge.className = `plan-badge ${ent.plan}`;
    acctCredits.textContent = `${typeof user.credits === 'number' ? user.credits : 0} credits`;

    entitlementsList.innerHTML = [
      `<div class="entitlement-item unlocked">&#10003; Multi-model BYOK &amp; 1-Click OpenRouter OAuth</div>`,
      `<div class="entitlement-item unlocked">&#10003; Managed TabSocket Cloud Credits</div>`,
      `<div class="entitlement-item ${ent.canUseAutonomousMode ? 'unlocked' : ''}">${ent.canUseAutonomousMode ? '&#10003;' : '&#128274;'} Autonomous Mode (up to ${ent.maxSteps} steps/turn)</div>`,
      `<div class="entitlement-item ${ent.canUseCliTunnel ? 'unlocked' : ''}">${ent.canUseCliTunnel ? '&#10003;' : '&#128274;'} CLI / MCP Browser Tunnel (any MCP-compatible CLI)</div>`,
    ].join('');

    licenseBox.classList.toggle('hidden', ent.plan === 'pro');
  } else {
    authSignedInView.classList.add('hidden');
    authSignedOutView.classList.remove('hidden');
    authServerUrl.value = settings.auth?.serverUrl || DEFAULT_AUTH_URL;
    setAuthModalMode(authModalMode);
  }
}

function setAuthModalMode(mode) {
  authModalMode = mode;
  authTabLogin.classList.toggle('active', mode === 'login');
  authTabSignup.classList.toggle('active', mode === 'signup');
  authNameField.classList.toggle('hidden', mode !== 'signup');
  authSubmitBtn.textContent = mode === 'signup' ? 'Create Account' : 'Sign In';
  authError.classList.add('hidden');
}

function openAuthModal(defaultMode = 'login') {
  authModalMode = defaultMode;
  renderAuthModalContent();
  authModal.classList.remove('hidden');
}

function closeAuthModal() {
  authModal.classList.add('hidden');
}

async function refreshActiveTab() {
  try {
    const res = await sendBgMessage('GET_ACTIVE_TAB');
    if (res?.ok && res.tab) {
      bindPanelToTab(res.tab);
      const host = (() => {
        try {
          return new URL(res.tab.url).hostname;
        } catch {
          return res.tab.url;
        }
      })();
      tabTitle.textContent = res.tab.title ? `${res.tab.title}` : host || 'New Tab';
      tabTitle.title = res.tab.url;
      tabStatusDot.classList.toggle('restricted', Boolean(res.tab.restricted));
    } else {
      tabTitle.textContent = 'No active tab';
      tabStatusDot.classList.add('restricted');
    }
  } catch {
    tabTitle.textContent = 'Tab unavailable';
    tabStatusDot.classList.add('restricted');
  }
}

function appendUserBubble(text, image) {
  emptyState.classList.add('hidden');
  const wrap = document.createElement('div');
  wrap.className = 'msg msg-user';

  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  bubble.textContent = text;
  wrap.appendChild(bubble);

  if (image?.data) {
    const img = document.createElement('img');
    img.className = 'msg-thumb';
    img.src = `data:${image.mimeType};base64,${image.data}`;
    img.alt = 'Attached screenshot';
    wrap.appendChild(img);
  }

  chatFeed.appendChild(wrap);
  scrollChatToBottom();
}

function appendAssistantBubble(text) {
  if (!text) return;
  emptyState.classList.add('hidden');
  const wrap = document.createElement('div');
  wrap.className = 'msg msg-assistant';

  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  bubble.innerHTML = renderMarkdown(text);
  wrap.appendChild(bubble);

  chatFeed.appendChild(wrap);
  scrollChatToBottom();
}

function appendErrorBubble(text) {
  emptyState.classList.add('hidden');
  const lastEl = chatFeed.lastElementChild;
  if (lastEl?.classList.contains('msg-error') && lastEl.textContent === text) {
    scrollChatToBottom();
    return;
  }
  const wrap = document.createElement('div');
  wrap.className = 'msg msg-error';

  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  bubble.textContent = text;
  wrap.appendChild(bubble);

  chatFeed.appendChild(wrap);
  scrollChatToBottom();
}

function createToolCard(toolCall, initialStatus = 'running') {
  emptyState.classList.add('hidden');
  const card = document.createElement('div');
  card.className = `tool-card ${initialStatus === 'approval' ? 'pending' : ''}`;

  const header = document.createElement('div');
  header.className = 'tool-header';

  const nameEl = document.createElement('span');
  nameEl.className = 'tool-name';
  nameEl.textContent = toolCall.name;

  const statusEl = document.createElement('span');
  statusEl.className = `tool-status ${initialStatus}`;
  statusEl.textContent =
    initialStatus === 'approval' ? 'Needs Approval' : initialStatus === 'running' ? 'Running…' : initialStatus;

  header.append(nameEl, statusEl);
  card.appendChild(header);

  const argKeys = Object.keys(toolCall.arguments || {});
  if (argKeys.length > 0) {
    const argsEl = document.createElement('div');
    argsEl.className = 'tool-args';
    argsEl.textContent = JSON.stringify(toolCall.arguments);
    card.appendChild(argsEl);
  }

  chatFeed.appendChild(card);
  scrollChatToBottom();
  return { card, statusEl };
}

function updateToolCardDone(cardRef, outcome) {
  const { card, statusEl } = cardRef;
  card.classList.remove('pending');

  if (outcome.denied) {
    statusEl.className = 'tool-status denied';
    statusEl.textContent = 'Denied';
  } else if (!outcome.ok) {
    statusEl.className = 'tool-status error';
    statusEl.textContent = 'Error';
  } else {
    statusEl.className = 'tool-status done';
    statusEl.textContent = 'Done';
  }

  if (outcome.image?.data) {
    const img = document.createElement('img');
    img.className = 'tool-screenshot';
    img.src = `data:${outcome.image.mimeType};base64,${outcome.image.data}`;
    img.alt = 'Captured tab screenshot';
    card.appendChild(img);
  }

  if (outcome.content) {
    const details = document.createElement('details');
    details.className = 'tool-result-details';
    const summary = document.createElement('summary');
    summary.textContent = 'View output';
    const pre = document.createElement('pre');
    pre.textContent =
      outcome.content.length > 2000
        ? `${outcome.content.slice(0, 2000)}\n…[truncated in UI]`
        : outcome.content;
    details.append(summary, pre);
    card.appendChild(details);
  }

  scrollChatToBottom();
}

function createThinkingIndicator(label) {
  const el = document.createElement('div');
  el.className = 'thinking-indicator';
  const spinner = document.createElement('span');
  spinner.className = 'spinner';
  const text = document.createElement('span');
  text.textContent = label;
  el.append(spinner, text);
  chatFeed.appendChild(el);
  scrollChatToBottom();
  return el;
}

async function handleSendPrompt(rawText) {
  const text = rawText.trim();
  if (!text && !pendingScreenshot) return;
  if (abortController) return;

  const activeProvider = settings.activeProvider;
  const providerMeta = PROVIDERS[activeProvider];
  if (providerMeta?.usesAccountAuth) {
    if (!settings.auth?.token) {
      openAuthModal('login');
      return;
    }
  } else if (!settings.providers[activeProvider]?.apiKey?.trim()) {
    openSettingsModal(activeProvider);
    return;
  }

  const attachedImage = pendingScreenshot;
  pendingScreenshot = null;
  attachmentPreview.classList.add('hidden');
  promptInput.value = '';
  promptInput.style.height = 'auto';

  const userMessage = {
    role: 'user',
    text: text || 'Inspect the attached screenshot.',
    ...(attachedImage ? { image: attachedImage } : {}),
  };

  messages.push(userMessage);
  appendUserBubble(userMessage.text, attachedImage);

  abortController = new AbortController();
  setRunningState(true);
  chrome.runtime.sendMessage({ target: 'TABSOCKET_BG', type: 'AGENT_RUN_START' }).catch(() => {});

  const modelLabel = getEffectiveModel(settings);
  // The run stays on the tab the user was looking at when they sent the message.
  const startTab = await sendBgMessage('GET_ACTIVE_TAB').catch(() => null);
  const pinnedTabId = typeof startTab?.tab?.id === 'number' ? startTab.tab.id : null;
  // Text arrives as it is written; one bubble per model reply.
  let liveBubble = null;
  let liveText = '';
  let liveFrame = 0;
  const paintLive = () => {
    liveFrame = 0;
    if (liveBubble) {
      liveBubble.innerHTML = renderMarkdown(liveText);
      scrollChatToBottom();
    }
  };
  const dropLive = () => {
    liveBubble?.parentElement?.remove();
    liveBubble = null;
    liveText = '';
  };
  let thinkingEl = createThinkingIndicator(`Thinking with ${modelLabel}…`);
  const activeCards = new Map();

  const removeThinking = () => {
    if (thinkingEl) {
      thinkingEl.remove();
      thinkingEl = null;
    }
  };

  try {
    const outcome = await runAgentLoop({
      settings,
      messages,
      signal: abortController.signal,
      pinnedTabId,
      checkPolicy: async (name, args) => (await sendBgMessage('POLICY_CHECK', { name, args }))?.verdict,
      allowSite: (host) => sendBgMessage('POLICY_ALLOW_SITE', { host }),
      onTextDelta: (delta) => {
        removeThinking();
        if (!liveBubble) {
          emptyState.classList.add('hidden');
          const wrap = document.createElement('div');
          wrap.className = 'msg msg-assistant';
          liveBubble = document.createElement('div');
          liveBubble.className = 'bubble';
          wrap.appendChild(liveBubble);
          chatFeed.appendChild(wrap);
        }
        liveText += delta;
        if (!liveFrame) liveFrame = requestAnimationFrame(paintLive);
      },
      onStreamReset: dropLive,
      onRetry: ({ attempt, waitMs }) => {
        removeThinking();
        thinkingEl = createThinkingIndicator(`The model is busy. Retry ${attempt} in ${Math.ceil(waitMs / 1000)} s…`);
      },
      executeTool: async (name, args) => {
        const res = await sendBgMessage('EXECUTE_TOOL', { name, args });
        if (!res?.ok) {
          throw new Error(res?.error || 'Tool execution failed.');
        }
        return res.result;
      },
      requestApproval: (toolCall, info = {}) =>
        new Promise((resolve) => {
          removeThinking();
          const cardRef = createToolCard(toolCall, 'approval');
          activeCards.set(toolCall.id, cardRef);

          const bar = document.createElement('div');
          bar.className = 'tool-approval-bar';

          const allowBtn = document.createElement('button');
          allowBtn.className = 'tool-btn allow';
          allowBtn.textContent = 'Allow';

          const allowAllBtn = document.createElement('button');
          allowAllBtn.className = 'tool-btn allow-all';
          allowAllBtn.textContent = 'Allow All';

          const denyBtn = document.createElement('button');
          denyBtn.className = 'tool-btn deny';
          denyBtn.textContent = 'Deny';

          // Shown when the user's site rules say "ask" for this site.
          const allowSiteBtn = document.createElement('button');
          allowSiteBtn.className = 'tool-btn allow-all';
          allowSiteBtn.textContent = `Always allow ${info.host || 'this site'}`;

          const finish = (decision) => {
            bar.remove();
            if (decision === 'allow' || decision === 'allow_all' || decision === 'allow_site') {
              cardRef.card.classList.remove('pending');
              cardRef.statusEl.className = 'tool-status running';
              cardRef.statusEl.textContent = 'Running…';
            }
            resolve(decision);
          };

          allowBtn.addEventListener('click', () => finish('allow'));
          allowAllBtn.addEventListener('click', () => finish('allow_all'));
          denyBtn.addEventListener('click', () => finish('deny'));
          allowSiteBtn.addEventListener('click', () => finish('allow_site'));

          abortController?.signal.addEventListener(
            'abort',
            () => finish('deny'),
            { once: true }
          );

          if (info.sitePrompt && info.host) bar.append(allowBtn, allowSiteBtn, denyBtn);
          else bar.append(allowBtn, allowAllBtn, denyBtn);
          cardRef.card.appendChild(bar);
          scrollChatToBottom();
        }),
      onAssistantMessage: (assistantMsg) => {
        removeThinking();
        if (liveBubble) {
          // The streamed bubble becomes the final one.
          if (liveFrame) cancelAnimationFrame(liveFrame);
          liveFrame = 0;
          if (assistantMsg.text) liveBubble.innerHTML = renderMarkdown(assistantMsg.text);
          else liveBubble.parentElement?.remove();
          liveBubble = null;
          liveText = '';
        } else if (assistantMsg.text) {
          appendAssistantBubble(assistantMsg.text);
        }
      },
      onToolStart: (toolCall) => {
        removeThinking();
        if (!activeCards.has(toolCall.id)) {
          activeCards.set(toolCall.id, createToolCard(toolCall, 'running'));
        }
      },
      onToolEnd: (toolCall, result) => {
        const cardRef = activeCards.get(toolCall.id);
        if (cardRef) {
          updateToolCardDone(cardRef, result);
        }
        if (!abortController?.signal.aborted) {
          removeThinking();
          thinkingEl = createThinkingIndicator(`Continuing with ${modelLabel}…`);
        }
      },
    });

    removeThinking();
    if (outcome.status === 'max_steps_reached') {
      appendErrorBubble(
        `Reached max step limit (${settings.maxSteps}). Send another message to continue.`
      );
    }
  } catch (err) {
    removeThinking();
    if (err?.name === 'AbortError') {
      appendErrorBubble('Stopped.');
    } else {
      appendErrorBubble(err?.message || String(err));
    }
  } finally {
    abortController = null;
    setRunningState(false);
    // Turn off the page glow and cursor now rather than waiting for their timeout.
    chrome.runtime.sendMessage({ target: 'TABSOCKET_BG', type: 'AGENT_RUN_END' }).catch(() => {});
    refreshActiveTab();
    // Refresh credits count after managed cloud turn
    if (settings.activeProvider === 'tabsocket' && settings.auth?.token) {
      fetchSession({
        baseUrl: settings.auth.serverUrl || DEFAULT_AUTH_URL,
        token: settings.auth.token,
      })
        .then(async (res) => {
          settings = await saveSettings({
            ...settings,
            auth: { ...settings.auth, user: res.user },
          });
          renderAccountUI();
        })
        .catch(() => {});
    }
  }
}

// Settings modal logic
function syncCurrentProviderDraft() {
  if (!draftProviders) return;
  draftProviders[settingsTabProvider] = {
    ...draftProviders[settingsTabProvider],
    apiKey: cfgApiKey.value.trim(),
    model: cfgModel.value,
    customModel: cfgCustomModel.value.trim(),
    baseUrl: cfgBaseUrl.value.trim(),
  };
}

function renderSettingsProviderTabs() {
  providerTabs.innerHTML = '';
  const shortLabels = {
    tabsocket: 'TabSocket Cloud',
    gemini: 'Gemini',
    openai: 'OpenAI',
    openrouter: 'OpenRouter',
    anthropic: 'Anthropic',
  };
  for (const p of Object.values(PROVIDERS)) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `provider-tab ${p.id === settingsTabProvider ? 'active' : ''}`;
    btn.textContent = shortLabels[p.id] || p.name;
    const isConfigured = p.usesAccountAuth
      ? Boolean(settings.auth?.token)
      : Boolean(draftProviders[p.id]?.apiKey?.trim());
    if (isConfigured) {
      const dot = document.createElement('span');
      dot.className = 'configured-dot';
      btn.appendChild(dot);
    }
    btn.addEventListener('click', () => {
      syncCurrentProviderDraft();
      settingsTabProvider = p.id;
      renderSettingsProviderTabs();
      renderProviderFields();
      if (p.id === 'openrouter') {
        void refreshOpenRouterModels();
      }
    });
    providerTabs.appendChild(btn);
  }
}

function renderProviderFields() {
  const provider = PROVIDERS[settingsTabProvider];
  const cfg = draftProviders[settingsTabProvider];

  openRouterOAuthBox.classList.toggle('hidden', settingsTabProvider !== 'openrouter');
  tabSocketCloudBox.classList.toggle('hidden', settingsTabProvider !== 'tabsocket');
  cfgApiKeyField.classList.toggle('hidden', Boolean(provider.usesAccountAuth));

  if (settingsTabProvider === 'tabsocket') {
    const user = settings.auth?.user;
    tabSocketCloudStatusText.textContent = user
      ? `Signed in as ${user.email} (${typeof user.credits === 'number' ? user.credits : 0} credits remaining).`
      : 'Sign in to your TabSocket account to use managed credits with zero API keys.';
  }

  cfgApiKey.type = 'password';
  toggleKeyVisBtn.textContent = 'Show';
  cfgApiKey.value = cfg.apiKey || '';
  cfgApiKey.placeholder = provider.apiKeyPlaceholder;
  cfgKeyHelpLink.href = provider.keyHelpUrl || '#';
  cfgKeyHelpLink.classList.toggle('hidden', !provider.keyHelpUrl);

  cfgModel.innerHTML = '';
  const models = getModelsForProvider(settingsTabProvider);
  for (const m of models) {
    const opt = document.createElement('option');
    opt.value = m.id;
    opt.textContent = m.label;
    cfgModel.appendChild(opt);
  }
  const selectedModel = cfg.model || provider.defaultModel;
  if (selectedModel && !Array.from(cfgModel.options).some((o) => o.value === selectedModel)) {
    const extraOpt = document.createElement('option');
    extraOpt.value = selectedModel;
    extraOpt.textContent = selectedModel;
    cfgModel.appendChild(extraOpt);
  }
  cfgModel.value = selectedModel || models[0]?.id || provider.defaultModel;

  cfgCustomModel.value = cfg.customModel || '';
  cfgBaseUrl.value = cfg.baseUrl || '';
  cfgBaseUrl.placeholder = provider.defaultBaseUrl;
}

function generatePairingToken() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function parseTunnelPort(urlText) {
  try {
    const parsed = new URL(urlText || 'http://127.0.0.1:41937');
    if (parsed.port) return Number(parsed.port);
  } catch {
    // keep default
  }
  return 41937;
}

function updateCliSetupPreview() {
  if (!cliSetupPreview) return;
  const token = cfgTunnelToken.value.trim();
  const masked = token ? `${token.slice(0, 6)}…${token.slice(-4)}` : '<auto-generated>';
  const port = parseTunnelPort(cfgTunnelUrl.value.trim());
  const browser = cfgBrowserName.value.trim();
  cliSetupPreview.textContent = buildMcpConfigSnippet({
    target: 'setup',
    token: masked,
    port,
    browser,
  });
}

function applyLiveStatusUI(status) {
  latestLiveStatus = status || null;
  const tunnel = status?.tunnel || { active: false, connected: false };
  const liveTabs = Array.isArray(status?.liveTabs) ? status.liveTabs : [];
  const sessions = Array.isArray(status?.sessions) ? status.sessions : [];
  const activeTab = status?.activeTab || null;
  const anyLive = liveTabs.length > 0 || (status?.activeToolCount || 0) > 0;

  // Header CLI pill
  if (cliStatusBtn && cliStatusLabel) {
    if (anyLive) {
      cliStatusBtn.className = 'cli-pill live';
      cliStatusLabel.textContent = 'AI Live';
    } else if (tunnel.connected && activeTab?.isAttached) {
      cliStatusBtn.className = 'cli-pill live';
      cliStatusLabel.textContent = 'CLI Ready';
    } else if (tunnel.connected) {
      cliStatusBtn.className = 'cli-pill connected';
      cliStatusLabel.textContent = 'CLI On';
    } else if (tunnel.active) {
      cliStatusBtn.className = 'cli-pill waiting';
      cliStatusLabel.textContent = 'CLI Wait';
    } else {
      cliStatusBtn.className = 'cli-pill off';
      cliStatusLabel.textContent = 'Connect CLI';
    }
  }

  // Badges inside Settings & Connect CLI modal
  const badgeText = tunnel.connected ? 'Connected' : tunnel.active ? 'Waiting for CLI' : 'Off';
  const badgeClass = tunnel.connected ? 'tunnel-pill connected' : tunnel.active ? 'tunnel-pill waiting' : 'tunnel-pill off';
  if (tunnelStatusBadge) {
    tunnelStatusBadge.textContent = badgeText;
    tunnelStatusBadge.className = badgeClass;
  }
  if (cliModalBadge) {
    cliModalBadge.textContent = badgeText;
    cliModalBadge.className = badgeClass;
  }
  if (cliStopAllBtn) {
    cliStopAllBtn.classList.toggle('hidden', liveTabs.length === 0);
  }
  if (cliLiveSessionsText) {
    if (anyLive) {
      const labels = [...new Set(liveTabs.map((t) => t.label))].join(', ') || 'AI agent';
      cliLiveSessionsText.textContent = `Active now on ${liveTabs.length || 1} tab(s): ${labels}`;
    } else if (tunnel.connected) {
      cliLiveSessionsText.textContent = sessions.length
        ? `Connected · ${sessions.map((s) => `${s.label}${s.tabCount ? ` (${s.tabCount} tab${s.tabCount > 1 ? 's' : ''})` : ''}`).join(', ')}`
        : 'Connected to local MCP bridge and ready for agent calls.';
    } else if (tunnel.active) {
      cliLiveSessionsText.textContent = 'Tunnel enabled — run the setup command in your terminal, then reload MCP servers.';
    } else {
      cliLiveSessionsText.textContent = 'Allow MCP agents on this machine to control tabs via TabSocket.';
    }
  }

  // Live Privacy & Activity Strip below the active tab bar
  if (!privacyStrip) return;
  if (activeTab?.isLive) {
    privacyStrip.className = 'privacy-strip live';
    privacyStripText.textContent = `In use · ${activeTab.inUseBy || 'AI active on this tab'}`;
    privacyStopBtn.textContent = 'Stop';
    privacyStopBtn.dataset.mode = 'tab';
    privacyStopBtn.classList.remove('hidden');
    privacyManageBtn.classList.add('hidden');
  } else if (liveTabs.length > 0) {
    privacyStrip.className = 'privacy-strip live';
    privacyStripText.textContent = `AI active on ${liveTabs.length} other tab${liveTabs.length > 1 ? 's' : ''}`;
    privacyStopBtn.textContent = 'Stop all';
    privacyStopBtn.dataset.mode = 'all';
    privacyStopBtn.classList.remove('hidden');
    privacyManageBtn.classList.add('hidden');
  } else if (activeTab?.isAttached) {
    privacyStrip.className = 'privacy-strip live';
    privacyStripText.textContent = tunnel.connected
      ? 'This tab is shared with CLI · Ready'
      : 'This tab is ready · Waiting for CLI';
    privacyStopBtn.classList.add('hidden');
    privacyManageBtn.textContent = 'Detach';
    privacyManageBtn.dataset.action = 'detach';
    privacyManageBtn.classList.remove('hidden');
  } else if (tunnel.connected) {
    const mode = activeTab?.siteMode || 'ask';
    const otherAttached = status?.attachedTab && status.attachedTab.id !== activeTab?.id ? status.attachedTab : null;
    if (activeTab?.restricted) {
      privacyStrip.className = 'privacy-strip connected';
      privacyStripText.textContent = otherAttached
        ? `Shared: ${otherAttached.title.slice(0, 28)} · Private tab`
        : 'CLI connected · Browser internal page';
      privacyManageBtn.textContent = 'CLI';
      privacyManageBtn.dataset.action = 'cli';
    } else if (mode === 'block') {
      privacyStrip.className = 'privacy-strip blocked';
      privacyStripText.textContent = 'CLI connected · Blocked on this site';
      privacyManageBtn.textContent = 'CLI';
      privacyManageBtn.dataset.action = 'cli';
    } else if (mode === 'read_only') {
      privacyStrip.className = 'privacy-strip connected';
      privacyStripText.textContent = 'CLI connected · Read-only on this site';
      privacyManageBtn.textContent = 'CLI';
      privacyManageBtn.dataset.action = 'cli';
    } else if (otherAttached) {
      privacyStrip.className = 'privacy-strip connected';
      privacyStripText.textContent = `Shared: ${otherAttached.title.slice(0, 26)} · This tab is private`;
      privacyManageBtn.textContent = 'Switch here';
      privacyManageBtn.dataset.action = 'attach';
    } else if (activeTab?.ownedBySession) {
      privacyStrip.className = 'privacy-strip connected';
      privacyStripText.textContent = `AI tab · Managed by ${activeTab.ownedBySession}`;
      privacyManageBtn.textContent = 'CLI';
      privacyManageBtn.dataset.action = 'cli';
    } else {
      privacyStrip.className = 'privacy-strip connected';
      privacyStripText.textContent = 'CLI connected · This tab is private';
      privacyManageBtn.textContent = 'Share tab';
      privacyManageBtn.dataset.action = 'attach';
    }
    privacyStopBtn.classList.add('hidden');
    privacyManageBtn.classList.remove('hidden');
  } else if (activeTab && !activeTab.restricted && (activeTab.siteMode === 'block' || activeTab.siteMode === 'read_only')) {
    privacyStrip.className = activeTab.siteMode === 'block' ? 'privacy-strip blocked' : 'privacy-strip';
    privacyStripText.textContent =
      activeTab.siteMode === 'block' ? 'Site rule: Blocked for AI agents' : 'Site rule: Read-only for AI agents';
    privacyStopBtn.classList.add('hidden');
    privacyManageBtn.classList.add('hidden');
  } else {
    privacyStrip.className = 'privacy-strip hidden';
  }
}

async function refreshLiveStatus() {
  try {
    const res = await sendBgMessage('GET_LIVE_STATUS');
    if (res?.ok && res.status) {
      applyLiveStatusUI(res.status);
      return;
    }
  } catch {
    // fall through
  }
  applyLiveStatusUI(null);
}

async function refreshTunnelStatusBadge() {
  await refreshLiveStatus();
}

function openCliModal() {
  cliEnabledToggle.checked = Boolean(settings.tunnel?.enabled);
  cfgTunnelUrl.value = settings.tunnel?.url || 'http://127.0.0.1:41937';
  cfgTunnelToken.value = settings.tunnel?.token || '';
  cfgBrowserName.value = settings.tunnel?.browserName || '';
  document.getElementById('cfgAgentWindow').value = settings.agentTabPlacement === 'separate' ? 'separate' : 'current';
  document.getElementById('cfgOnSessionEnd').value = settings.onSessionEnd || 'ungroup';
  cliCopyStatus.textContent = '';
  updateCliSetupPreview();
  refreshLiveStatus();
  cliModal.classList.remove('hidden');
}

function closeCliModal() {
  cliModal.classList.add('hidden');
}

async function persistCliSettings({ forceEnable = false } = {}) {
  const targetTunnelUrl = cfgTunnelUrl.value.trim() || 'http://127.0.0.1:41937';
  const localDev = isLocalBridgeUrl(targetTunnelUrl);
  const ent = getEntitlements(settings.auth, { localDev });
  const wantEnabled = forceEnable ? true : cliEnabledToggle.checked;

  if (wantEnabled && !ent.canUseCliTunnel) {
    cliEnabledToggle.checked = false;
    cliCopyStatus.textContent = 'Sign in & activate Pro for remote CLI Tunnel URLs.';
    openAuthModal('login');
    return false;
  }

  let token = cfgTunnelToken.value.trim();
  if (wantEnabled && !token) {
    token = generatePairingToken();
    cfgTunnelToken.value = token;
  }
  cliEnabledToggle.checked = wantEnabled;

  settings = await saveSettings({
    ...settings,
    agentTabPlacement: document.getElementById('cfgAgentWindow').value,
    onSessionEnd: document.getElementById('cfgOnSessionEnd').value,
    tunnel: {
      enabled: wantEnabled,
      url: targetTunnelUrl,
      token,
      browserName: cfgBrowserName.value.trim().slice(0, 48),
    },
  });
  updateCliSetupPreview();
  if (wantEnabled) {
    void autoAttachCurrentTab();
  } else {
    void sendBgMessage('DETACH_ACTIVE_TAB', { rememberManual: false }).catch(() => {});
  }
  setTimeout(() => refreshLiveStatus(), 250);
  return true;
}

function openSettingsModal(providerId = settings.activeProvider) {
  settingsTabProvider = providerId;
  draftProviders = structuredClone(settings.providers);
  cfgPermissionMode.value = settings.permissionMode;
  cfgTrustedInput.checked = settings.trustedInput !== false;
  cfgShowAgentCursor.checked = settings.showAgentCursor !== false;
  renderSiteRules();
  cfgMaxSteps.value = String(settings.maxSteps || 15);
  cfgSystemPrompt.value = settings.systemPrompt || '';
  saveStatus.textContent = 'Keys stay local in Chrome storage.';

  renderSettingsProviderTabs();
  renderProviderFields();
  refreshLiveStatus();
  settingsModal.classList.remove('hidden');
  if (settingsTabProvider === 'openrouter') {
    void refreshOpenRouterModels();
  }
}

function closeSettingsModal() {
  settingsModal.classList.add('hidden');
}

// Event listeners
providerSelect.addEventListener('change', async () => {
  settings.activeProvider = providerSelect.value;
  settings = await saveSettings(settings);
  renderModelDropdown();
  updateApiKeyBanner();
  if (settings.activeProvider === 'openrouter') {
    void refreshOpenRouterModels();
  }
});

modelSelect.addEventListener('change', async () => {
  const val = modelSelect.value;
  const cfg = settings.providers[settings.activeProvider];
  if (val.startsWith('__custom__:')) {
    cfg.customModel = val.slice('__custom__:'.length);
  } else {
    cfg.model = val;
    cfg.customModel = '';
  }
  settings = await saveSettings(settings);
});

modeBadge.addEventListener('click', async () => {
  const idx = MODE_ORDER.indexOf(settings.permissionMode);
  const nextMode = MODE_ORDER[(idx + 1) % MODE_ORDER.length];
  const localDev = isLocalBridgeUrl(settings.tunnel?.url || 'http://127.0.0.1:41937');
  const ent = getEntitlements(settings.auth, { localDev });
  if (nextMode === 'auto' && !ent.canUseAutonomousMode) {
    openAuthModal('login');
    return;
  }
  settings.permissionMode = nextMode;
  settings = await saveSettings(settings);
  updateModeBadge();
});

screenshotBtn.addEventListener('click', async () => {
  try {
    const res = await sendBgMessage('CAPTURE_SCREENSHOT');
    if (!res?.ok) {
      appendErrorBubble(res?.error || 'Could not capture screenshot.');
      return;
    }
    pendingScreenshot = res.image;
    attachmentThumb.src = `data:${res.image.mimeType};base64,${res.image.data}`;
    attachmentPreview.classList.remove('hidden');
  } catch (err) {
    appendErrorBubble(err?.message || 'Screenshot capture failed.');
  }
});

removeAttachmentBtn.addEventListener('click', () => {
  pendingScreenshot = null;
  attachmentPreview.classList.add('hidden');
});

newChatBtn.addEventListener('click', () => {
  if (abortController) abortController.abort();
  messages = [];
  pendingScreenshot = null;
  attachmentPreview.classList.add('hidden');
  chatFeed.innerHTML = '';
  chatFeed.appendChild(emptyState);
  emptyState.classList.remove('hidden');
});

async function handleOpenRouterOAuth() {
  if (openRouterOAuthRunning) return;
  openRouterOAuthRunning = true;

  const prevBannerLabel = bannerOpenRouterOAuthBtn.textContent;
  const prevSettingsLabel = openRouterOAuthBtn.textContent;
  bannerOpenRouterOAuthBtn.disabled = true;
  openRouterOAuthBtn.disabled = true;
  bannerOpenRouterOAuthBtn.textContent = 'Connecting…';
  openRouterOAuthBtn.textContent = 'Connecting…';

  try {
    saveStatus.textContent = 'Opening OpenRouter sign-in…';
    const key = await connectWithOpenRouter();
    settings = await saveSettings({
      ...settings,
      activeProvider: 'openrouter',
      providers: {
        ...settings.providers,
        openrouter: {
          ...settings.providers.openrouter,
          apiKey: key,
        },
      },
    });
    if (draftProviders?.openrouter) {
      draftProviders.openrouter.apiKey = key;
    }
    renderProviderDropdowns();
    if (!settingsModal.classList.contains('hidden')) {
      renderSettingsProviderTabs();
      renderProviderFields();
    }
    saveStatus.textContent = 'Connected with OpenRouter!';
    void refreshOpenRouterModels();
  } catch (err) {
    const msg = err?.message || 'OpenRouter OAuth failed.';
    saveStatus.textContent = msg;
    if (settingsModal.classList.contains('hidden')) {
      appendErrorBubble(msg);
    }
  } finally {
    openRouterOAuthRunning = false;
    bannerOpenRouterOAuthBtn.disabled = false;
    openRouterOAuthBtn.disabled = false;
    bannerOpenRouterOAuthBtn.textContent = prevBannerLabel;
    openRouterOAuthBtn.textContent = prevSettingsLabel;
  }
}

settingsBtn.addEventListener('click', () => openSettingsModal());
bannerSetupBtn.addEventListener('click', () => {
  if (PROVIDERS[settings.activeProvider]?.usesAccountAuth) {
    openAuthModal('login');
  } else {
    openSettingsModal(settings.activeProvider);
  }
});
bannerOpenRouterOAuthBtn.addEventListener('click', handleOpenRouterOAuth);
openRouterOAuthBtn.addEventListener('click', handleOpenRouterOAuth);
tabSocketCloudAccountBtn.addEventListener('click', () => {
  closeSettingsModal();
  openAuthModal('login');
});

async function copyMcpConfig(target) {
  const savedOk = await persistCliSettings({ forceEnable: true });
  if (!savedOk) return;
  const token = settings.tunnel?.token || cfgTunnelToken.value.trim();
  const port = parseTunnelPort(settings.tunnel?.url || cfgTunnelUrl.value.trim());
  const browser = settings.tunnel?.browserName || cfgBrowserName.value.trim();
  const snippet = buildMcpConfigSnippet({ target, token, port, browser });
  try {
    await navigator.clipboard.writeText(snippet);
    const labels = {
      setup: 'Tunnel enabled & saved! Paste this command in your terminal, then reload MCP servers.',
      opencode: 'Tunnel enabled & saved! Copied OpenCode MCP JSON.',
      toml: 'Tunnel enabled & saved! Copied TOML MCP config.',
      standard: 'Tunnel enabled & saved! Copied standard MCP JSON.',
    };
    cliCopyStatus.textContent = labels[target] || labels.standard;
  } catch {
    cliCopyStatus.textContent = 'Clipboard unavailable — copy manually from the preview above.';
  }
}

async function autoAttachCurrentTab(tabId = null) {
  if (!settings?.tunnel?.enabled) return;
  await sendBgMessage('ATTACH_ACTIVE_TAB', { ...(typeof tabId === 'number' ? { tabId } : {}), manual: false }).catch(() => {});
}

cliStatusBtn?.addEventListener('click', () => openCliModal());
privacyManageBtn?.addEventListener('click', async () => {
  const action = privacyManageBtn.dataset.action || 'cli';
  const activeId = latestLiveStatus?.activeTab?.id;
  if (action === 'detach') {
    await sendBgMessage('DETACH_ACTIVE_TAB', { tabId: activeId, rememberManual: true }).catch(() => {});
    refreshLiveStatus();
  } else if (action === 'attach') {
    await sendBgMessage('ATTACH_ACTIVE_TAB', { tabId: activeId, manual: true }).catch(() => {});
    refreshLiveStatus();
  } else {
    openCliModal();
  }
});
openCliFromSettingsBtn?.addEventListener('click', () => {
  closeSettingsModal();
  openCliModal();
});
closeCliBtn?.addEventListener('click', closeCliModal);
cliModal?.addEventListener('click', (e) => {
  if (e.target === cliModal) closeCliModal();
});
cliEnabledToggle?.addEventListener('change', () => {
  void persistCliSettings();
});
cliStopAllBtn?.addEventListener('click', async () => {
  await sendBgMessage('STOP_ALL_AGENTS').catch(() => {});
  refreshLiveStatus();
});
privacyStopBtn?.addEventListener('click', async () => {
  if (privacyStopBtn.dataset.mode === 'tab' && typeof latestLiveStatus?.activeTab?.id === 'number') {
    await sendBgMessage('AGENT_STOP', { tabId: latestLiveStatus.activeTab.id }).catch(() => {});
  } else {
    await sendBgMessage('STOP_ALL_AGENTS').catch(() => {});
  }
  abortController?.abort();
  refreshLiveStatus();
});
copySetupCmdBtn?.addEventListener('click', () => copyMcpConfig('setup'));
copyStdMcpBtn?.addEventListener('click', () => copyMcpConfig('standard'));
copyTomlMcpBtn?.addEventListener('click', () => copyMcpConfig('toml'));
copyOpenCodeMcpBtn?.addEventListener('click', () => copyMcpConfig('opencode'));

cfgTunnelUrl?.addEventListener('change', () => void persistCliSettings());
cfgTunnelToken?.addEventListener('change', () => void persistCliSettings());
cfgBrowserName?.addEventListener('change', () => void persistCliSettings());
document.getElementById('cfgAgentWindow')?.addEventListener('change', () => void persistCliSettings());
document.getElementById('cfgOnSessionEnd')?.addEventListener('change', () => void persistCliSettings());

closeSettingsBtn.addEventListener('click', closeSettingsModal);
settingsModal.addEventListener('click', (e) => {
  if (e.target === settingsModal) closeSettingsModal();
});

toggleKeyVisBtn.addEventListener('click', () => {
  const isHidden = cfgApiKey.type === 'password';
  cfgApiKey.type = isHidden ? 'text' : 'password';
  toggleKeyVisBtn.textContent = isHidden ? 'Hide' : 'Show';
});

genTunnelTokenBtn?.addEventListener('click', async () => {
  cfgTunnelToken.value = generatePairingToken();
  await persistCliSettings();
  cliCopyStatus.textContent = 'Generated and saved a new pairing token. Re-run setup in your CLI to sync it.';
});

saveSettingsBtn.addEventListener('click', async () => {
  syncCurrentProviderDraft();
  const targetTunnelUrl = settings.tunnel?.url || 'http://127.0.0.1:41937';
  const localDev = isLocalBridgeUrl(targetTunnelUrl);
  const ent = getEntitlements(settings.auth, { localDev });
  const requestedMode = cfgPermissionMode.value;

  if (requestedMode === 'auto' && !ent.canUseAutonomousMode) {
    saveStatus.textContent = 'Sign in & activate Pro for Autonomous mode.';
    openAuthModal('login');
    return;
  }

  settings = await saveSettings({
    ...settings,
    providers: draftProviders,
    permissionMode: requestedMode,
    trustedInput: cfgTrustedInput.checked,
    showAgentCursor: cfgShowAgentCursor.checked,
    maxSteps: Math.max(1, Math.min(ent.maxSteps, Number(cfgMaxSteps.value) || 15)),
    systemPrompt: cfgSystemPrompt.value.trim(),
  });
  renderProviderDropdowns();
  saveStatus.textContent = 'Saved!';
  setTimeout(() => {
    refreshLiveStatus();
    closeSettingsModal();
  }, 300);
});

// Auth modal events
accountBtn.addEventListener('click', () => openAuthModal('login'));
closeAuthBtn.addEventListener('click', closeAuthModal);
authModal.addEventListener('click', (e) => {
  if (e.target === authModal) closeAuthModal();
});
authTabLogin.addEventListener('click', () => setAuthModalMode('login'));
authTabSignup.addEventListener('click', () => setAuthModalMode('signup'));

authForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  authError.classList.add('hidden');
  authSubmitBtn.disabled = true;

  const baseUrl = authServerUrl.value.trim() || DEFAULT_AUTH_URL;
  const email = authEmail.value.trim();
  const password = authPassword.value;
  const name = authName.value.trim();

  try {
    const res =
      authModalMode === 'signup'
        ? await signUp({ baseUrl, email, password, name })
        : await logIn({ baseUrl, email, password });

    settings = await saveSettings({
      ...settings,
      auth: {
        serverUrl: baseUrl,
        token: res.token,
        user: res.user,
      },
    });
    authPassword.value = '';
    renderAccountUI();
    renderAuthModalContent();
  } catch (err) {
    authError.textContent = err?.message || 'Authentication failed.';
    authError.classList.remove('hidden');
  } finally {
    authSubmitBtn.disabled = false;
  }
});

activateLicenseBtn.addEventListener('click', async () => {
  const licenseKey = licenseKeyInput.value.trim();
  if (!licenseKey) return;

  activateLicenseBtn.disabled = true;
  acctFeedback.classList.add('hidden');
  try {
    const res = await activateLicense({
      baseUrl: settings.auth.serverUrl || DEFAULT_AUTH_URL,
      token: settings.auth.token,
      licenseKey,
    });
    settings = await saveSettings({
      ...settings,
      auth: {
        ...settings.auth,
        token: res.token,
        user: res.user,
      },
    });
    licenseKeyInput.value = '';
    renderAccountUI();
    renderAuthModalContent();
    acctFeedback.textContent = 'Pro license activated!';
    acctFeedback.className = 'auth-msg success';
    acctFeedback.classList.remove('hidden');
  } catch (err) {
    acctFeedback.textContent = err?.message || 'License activation failed.';
    acctFeedback.className = 'auth-msg error';
    acctFeedback.classList.remove('hidden');
  } finally {
    activateLicenseBtn.disabled = false;
  }
});

topUpCreditsBtn.addEventListener('click', async () => {
  topUpCreditsBtn.disabled = true;
  acctFeedback.classList.add('hidden');
  try {
    const res = await topUpCredits({
      baseUrl: settings.auth.serverUrl || DEFAULT_AUTH_URL,
      token: settings.auth.token,
      amount: 500,
    });
    settings = await saveSettings({
      ...settings,
      auth: { ...settings.auth, user: res.user },
    });
    renderAccountUI();
    renderAuthModalContent();
    acctFeedback.textContent = 'Added +500 demo credits!';
    acctFeedback.className = 'auth-msg success';
    acctFeedback.classList.remove('hidden');
  } catch (err) {
    acctFeedback.textContent = err?.message || 'Credit top-up failed.';
    acctFeedback.className = 'auth-msg error';
    acctFeedback.classList.remove('hidden');
  } finally {
    topUpCreditsBtn.disabled = false;
  }
});

signOutBtn.addEventListener('click', async () => {
  settings = await saveSettings({
    ...settings,
    permissionMode: settings.permissionMode === 'auto' ? 'safe_auto' : settings.permissionMode,
    tunnel: { ...settings.tunnel, enabled: false },
    auth: {
      serverUrl: settings.auth?.serverUrl || DEFAULT_AUTH_URL,
      token: '',
      user: null,
    },
  });
  renderAccountUI();
  updateModeBadge();
  renderAuthModalContent();
});

composerForm.addEventListener('submit', (e) => {
  e.preventDefault();
  handleSendPrompt(promptInput.value);
});

// Stop pressed on the page overlay ends the side-panel run too; live status updates repaint immediately.
chrome.runtime.onMessage.addListener((message) => {
  if (message?.target === 'TABSOCKET_PANEL' && message.type === 'AGENT_STOPPED') {
    abortController?.abort();
    refreshLiveStatus();
  } else if (message?.target === 'TABSOCKET_PANEL' && message.type === 'LIVE_STATUS_CHANGED') {
    applyLiveStatusUI(message.status);
  }
  return false;
});

stopBtn.addEventListener('click', () => {
  abortController?.abort();
});

promptInput.addEventListener('input', () => {
  promptInput.style.height = 'auto';
  promptInput.style.height = `${Math.min(promptInput.scrollHeight, 130)}px`;
});

promptInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    handleSendPrompt(promptInput.value);
  }
});

document.querySelectorAll('.starter-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const prompt = btn.getAttribute('data-prompt') || '';
    handleSendPrompt(prompt);
  });
});

// Keep active tab label & live privacy status fresh as the user switches/navigates tabs.
// Never auto-attach or glow new tabs you switch to — only the single tab you opened TabSocket on
// (or explicitly clicked "Share tab" / "Switch here" on) is attached.
if (typeof chrome !== 'undefined' && chrome.tabs) {
  chrome.tabs.onActivated?.addListener(() => {
    refreshActiveTab();
    refreshLiveStatus();
  });
  chrome.tabs.onUpdated?.addListener((_tabId, info) => {
    if (info.status === 'complete' || info.title || info.url) {
      refreshActiveTab();
      refreshLiveStatus();
    }
  });
}

// Persistent runtime port so the service worker knows which tab owns this per-tab Side Panel
let panelPort = null;
let boundPanelTab = null;
let panelUnloading = false;

function sendPanelBind() {
  if (!panelPort || !boundPanelTab) return;
  try {
    panelPort.postMessage({
      type: 'PANEL_BIND',
      tabId: boundPanelTab.tabId,
      windowId: boundPanelTab.windowId,
    });
  } catch {
    // ignore
  }
}

function connectPanelPort() {
  if (panelUnloading || typeof chrome === 'undefined' || !chrome.runtime?.connect) return;
  try {
    panelPort = chrome.runtime.connect({ name: 'tabsocket-panel' });
    sendPanelBind();
    panelPort.onDisconnect?.addListener(() => {
      panelPort = null;
      // Reconnect if the MV3 service worker went idle and restarted while this panel stayed open.
      if (!panelUnloading) {
        setTimeout(connectPanelPort, 250);
      }
    });
  } catch {
    panelPort = null;
  }
}

window.addEventListener?.('pagehide', () => {
  panelUnloading = true;
});

connectPanelPort();

function bindPanelToTab(tab) {
  if (boundPanelTab || typeof tab?.id !== 'number') return;
  boundPanelTab = { tabId: tab.id, windowId: tab.windowId };
  sendPanelBind();
}

// Sync browser light/dark theme to the toolbar action icon
if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage && typeof window.matchMedia === 'function') {
  const mq = window.matchMedia('(prefers-color-scheme: dark)');
  const syncActionIconTheme = () => {
    chrome.runtime
      .sendMessage({
        target: 'TABSOCKET_BG',
        type: 'SET_COLOR_SCHEME',
        scheme: mq.matches ? 'dark' : 'light',
      })
      .catch(() => {});
  };
  syncActionIconTheme();
  mq.addEventListener?.('change', syncActionIconTheme);
}

// Init
async function init() {
  settings = await loadSettings();
  renderProviderDropdowns();
  renderAccountUI();
  await refreshActiveTab();
  await autoAttachCurrentTab();
  await refreshLiveStatus();
  if (settings.activeProvider === 'openrouter') {
    void refreshOpenRouterModels();
  }

  // Silently refresh signed-in session if auth server is reachable
  if (settings.auth?.token) {
    try {
      const res = await fetchSession({
        baseUrl: settings.auth.serverUrl || DEFAULT_AUTH_URL,
        token: settings.auth.token,
      });
      settings = await saveSettings({
        ...settings,
        auth: { ...settings.auth, user: res.user },
      });
      renderAccountUI();
    } catch {
      // Keep cached session offline; user can re-authenticate if needed
    }
  }
}

init();

// ---------------------------------------------------------------- site permissions

const MODE_NAMES = { allow: 'Allow', ask: 'Ask', read_only: 'Read-only', block: 'Block' };

async function loadSitePolicy() {
  const stored = await chrome.storage.local.get(SITE_RULES_KEY);
  return { ...DEFAULT_SITE_RULES, ...(stored?.[SITE_RULES_KEY] || {}) };
}

async function storeSitePolicy(policy) {
  await chrome.storage.local.set({ [SITE_RULES_KEY]: policy });
  renderSiteRules();
}

async function renderSiteRules() {
  const policy = await loadSitePolicy();
  const list = document.getElementById('siteRuleList');
  const defaultSelect = document.getElementById('cfgMcpDefault');
  if (!list || !defaultSelect) return;
  defaultSelect.value = policy.mcpDefault || 'ask';
  list.replaceChildren();
  if (!policy.rules.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'No rules yet. Approvals you choose as "Always" appear here.';
    list.appendChild(li);
    return;
  }
  for (const rule of policy.rules) {
    const li = document.createElement('li');
    const site = document.createElement('span');
    site.className = 'site';
    site.textContent = rule.site;
    site.title = rule.updated ? `Updated ${new Date(rule.updated).toLocaleString()}` : rule.site;
    const select = document.createElement('select');
    for (const mode of SITE_MODES) {
      const opt = document.createElement('option');
      opt.value = mode;
      opt.textContent = MODE_NAMES[mode];
      select.appendChild(opt);
    }
    select.value = rule.mode;
    select.addEventListener('change', async () => storeSitePolicy(upsertRule(await loadSitePolicy(), rule.site, select.value)));
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'text-btn';
    remove.textContent = 'Remove';
    remove.addEventListener('click', async () => storeSitePolicy(removeRule(await loadSitePolicy(), rule.site)));
    li.append(site, select, remove);
    list.appendChild(li);
  }
}

document.getElementById('siteRuleAddBtn')?.addEventListener('click', async () => {
  const input = document.getElementById('siteRuleInput');
  const site = normaliseSite(input.value);
  if (!site) {
    saveStatus.textContent = 'Enter a site like example.com or *.example.com.';
    return;
  }
  await storeSitePolicy(upsertRule(await loadSitePolicy(), site, document.getElementById('siteRuleMode').value));
  input.value = '';
  saveStatus.textContent = `Rule saved for ${site}.`;
});

document.getElementById('cfgMcpDefault')?.addEventListener('change', async (e) => {
  await storeSitePolicy({ ...(await loadSitePolicy()), mcpDefault: e.target.value });
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[SITE_RULES_KEY]) {
    renderSiteRules();
    refreshLiveStatus();
  }
});
