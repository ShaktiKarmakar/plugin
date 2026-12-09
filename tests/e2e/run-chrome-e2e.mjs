import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
// End-to-end check: loads the unpacked extension into headless Chrome, starts the MCP
// bridge over stdio exactly like a CLI would, and drives a fixture page through it.
// Usage: npm run e2e   (CHROME_PATH=... to override the browser binary)
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const EXT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FIXTURE = path.join(EXT, 'tests/e2e/fixture.html');
const S = fs.mkdtempSync(path.join(os.tmpdir(), 'tabsocket-e2e-'));
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const site = http.createServer((req, res) => {
  if (req.url.startsWith('/api')) { res.writeHead(404); return res.end('nope'); }
  if (req.url.startsWith('/late-data')) {
    // Slow API: answers 1.5 s later, like a real backend.
    return setTimeout(() => {
      res.writeHead(200, {'Content-Type':'application/json'});
      res.end(JSON.stringify(Array.from({ length: 12 }, (_, i) => `Skill item ${i} rendered after load`)));
    }, 1500);
  }
  if (req.url.startsWith('/late')) {
    // Single-page-app style: the load event fires on an empty shell, which then fetches its content.
    res.writeHead(200, {'Content-Type':'text/html; charset=utf-8'});
    return res.end(`<!doctype html><title>Late</title><main id="m">Loading…</main><script>
      setTimeout(async () => {
        const items = await (await fetch('/late-data')).json();
        document.getElementById('m').innerHTML = '<h1>Skills</h1>' + items.map((t) => '<p>' + t + '</p>').join('') + '<p>LATE CONTENT READY</p>';
      }, 100);
    </script>`);
  }
  res.writeHead(200, {'Content-Type':'text/html; charset=utf-8'}); res.end(fs.readFileSync(FIXTURE));
}).listen(43111);
const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-pipe', '--enable-unsafe-extension-debugging',
  `--user-data-dir=${S}/profile`, '--no-first-run', '--window-size=1280,900', 'about:blank'],
  { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const toChrome = chrome.stdio[3], fromChrome = chrome.stdio[4];
let pbuf = '', pid = 0; const pw = new Map();
fromChrome.on('data', d => { pbuf += d.toString(); let i; while ((i = pbuf.indexOf('\0')) >= 0) { const m = JSON.parse(pbuf.slice(0, i)); pbuf = pbuf.slice(i + 1); if (m.id && pw.has(m.id)) pw.get(m.id)(m); } });
const cdp = (method, params = {}, sessionId) => new Promise(r => { const id = ++pid; pw.set(id, r); toChrome.write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0'); });
const loaded = await cdp('Extensions.loadUnpacked', { path: EXT });
if (!loaded.result) { console.log('LOAD FAILED', JSON.stringify(loaded)); chrome.kill(); site.close(); process.exit(1); }
const extId = loaded.result.id; console.log('extension', extId);
let sw;
for (let i = 0; i < 40 && !sw; i++) {
  await sleep(250);
  const { result } = await cdp('Target.getTargets');
  sw = result.targetInfos.find(t => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${extId}/`));
}
if (!sw) { console.log('NO SERVICE WORKER'); chrome.kill(); site.close(); process.exit(1); }
const { result: { sessionId } } = await cdp('Target.attachToTarget', { targetId: sw.targetId, flatten: true });
const setRes = await cdp('Runtime.evaluate', { awaitPromise: true, expression:
  `chrome.storage.local.set({tabsocket_settings_v1:{trustedInput:true,tunnel:{enabled:true,url:'http://127.0.0.1:41999',token:'e2e'}}}).then(()=>'ok')` }, sessionId);
console.log('settings', setRes.result?.result?.value);
const ws = { close() {} };
const swEval = async (expression) => (await cdp('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression }, sessionId)).result?.result?.value;
const setRules = (rules, mcpDefault = 'ask') => swEval(`chrome.storage.local.set({tabsocket_site_rules_v1:${JSON.stringify({ mcpDefault, rules })}}).then(()=>'ok')`);
const WORK = path.join(S, 'work');
fs.mkdirSync(WORK);
fs.writeFileSync(path.join(WORK, 'cv.txt'), 'Jane Doe, QA engineer');
const userWindowId = await swEval(`chrome.windows.getAll().then(w => w[0].id)`);
const mcp = spawn('node', [`${EXT}/bridge/mcp-server.js`], { cwd: WORK, env: { ...process.env, TABSOCKET_BRIDGE_PORT: '41999', TABSOCKET_BRIDGE_TOKEN: 'e2e' } });
mcp.stderr.on('data', d => process.stderr.write(d));
let buf = '', nextId = 1; const waiters = new Map();
mcp.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); waiters.get(m.id)?.(m); } });
const rpc = (method, params) => new Promise(r => { const id = nextId++; waiters.set(id, r); mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
const call = async (name, args = {}) => {
  const r = await rpc('tools/call', { name: `browser_${name}`, arguments: args });
  const isError = Boolean(r.result.isError);
  const text = r.result.content.filter(c => c.type === 'text').map(c => c.text).join('\n');
  const img = r.result.content.find(c => c.type === 'image');
  console.log(`\n### ${name} ${JSON.stringify(args)}${r.result.isError ? '  [isError]' : ''}${img ? `  [image ${img.data.length}b64]` : ''}\n${text.slice(0, 900)}`);
  return { text, img, isError };
};
/** Click a decision button in the approval card (in-page iframe, or the popup fallback) once it appears. */
const answerApproval = async (decision) => {
  for (let i = 0; i < 40; i++) {
    await sleep(250);
    const { result } = await cdp('Target.getTargets');
    const popup = result.targetInfos.find(t => (t.type === 'iframe' || t.type === 'page') && t.url.includes('/sidepanel/approve.html'));
    if (!popup) continue;
    const { result: { sessionId: ps } } = await cdp('Target.attachToTarget', { targetId: popup.targetId, flatten: true });
    for (let j = 0; j < 20; j++) {
      const r = await cdp('Runtime.evaluate', { returnByValue: true, expression:
        `(() => { const h = document.getElementById('host')?.textContent; const b = document.querySelector('[data-decision="${decision}"]'); if (!h || !b) return null; b.click(); return h; })()` }, ps);
      if (r.result?.result?.value) return r.result.result.value;
      await sleep(150);
    }
  }
  return null;
};
const popupCount = async () => (await cdp('Target.getTargets')).result.targetInfos.filter(t => t.url.includes('/sidepanel/approve.html')).length;
const init = await rpc('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'e2e-cli' } });
console.log('protocol', init.result.protocolVersion, '| tools', (await rpc('tools/list')).result.tools.length);
await sleep(1500);
await call('tabs_create', { url: 'http://127.0.0.1:43111/' });
await call('list_tabs');
const tree = (await call('read_page', { filter: 'interactive' })).text;
const found = (await call('find', { query: 'buy now button' })).text;
let buyRef = found.match(/"ref": "(ref_\d+)"/)[1];
await call('click_element', { ref: buyRef });
const afterClick = (await call('javascript_exec', { code: "document.getElementById('status').textContent" })).text;
const qRef = tree.match(/textbox \\"Search products\\" \[(ref_\d+)\]/)[1];
await call('type_text', { ref: qRef, text: 'red shoes', press_enter: true });
await call('javascript_exec', { code: "[document.getElementById('q').value, document.getElementById('keys').textContent]" });
const shot = await call('computer', { action: 'screenshot' });
const dims = JSON.parse(shot.text);
const cvText = (await call('javascript_exec', { code: "JSON.stringify(document.getElementById('cv').getBoundingClientRect())" })).text; const cv = JSON.stringify(JSON.parse(cvText.replace(/<\/?untrusted_webpage_content>/g, '')).result);
const r = JSON.parse(JSON.parse(cv)); const scale = dims.width / 1280;
await call('computer', { action: 'left_click', coordinate: [Math.round((r.x + 50) * scale), Math.round((r.y + 20) * scale)] });
// ---------------- agent cursor + live glow
const overlayState = async () => JSON.parse((await call('javascript_exec', { code:
  "const h = document.querySelector('omni-agent-overlay'); JSON.stringify(h ? { ...h.dataset, vis: h.style.visibility } : null)" })).text
  .replace(/<\/?untrusted_webpage_content>/g, '')).result;
const ov1 = JSON.parse(await overlayState());
const capturesBefore = Number(ov1?.captures || 0);
await call('computer', { action: 'screenshot' });
const ov2 = JSON.parse(await overlayState());
await call('computer', { action: 'key', text: 'ctrl+a Escape' });
const afterComputer = (await call('javascript_exec', { code: "document.getElementById('status').textContent + ' | ' + document.getElementById('keys').textContent" })).text;
const consoleOut = (await call('read_console', { only_errors: false })).text;
const networkOut = (await call('read_network', { url_pattern: 'api' })).text;
await call('get_page_text');
// ---------------- content rendered after the load event (LinkedIn-style SPA)
await call('navigate', { url: 'http://127.0.0.1:43111/late' });
const lateText = (await call('get_page_text')).text;
await call('navigate', { url: 'http://127.0.0.1:43111/' });
// The fixture page was reloaded: refs from before are gone, look the button up again.
buyRef = (await call('find', { query: 'buy now button' })).text.match(/"ref": "(ref_\d+)"/)[1];
await call('click_element', { ref: 'ref_9999' });
// ---------------- v0.3: background agent window
const agentTab = JSON.parse((await call('list_tabs')).text.replace(/<\/?untrusted_webpage_content>/g, '')).tabs[0];
const agentWindowId = await swEval(`chrome.tabs.get(${agentTab.tab_id}).then(t => t.windowId)`);
const agentGroupId = await swEval(`chrome.tabs.get(${agentTab.tab_id}).then(t => t.groupId)`);
const windowCount = async () => swEval(`chrome.windows.getAll().then(w => w.length)`);
const windowsBeforeApproval = await windowCount();

// ---------------- v0.3: user site rules + approval popup
await setRules([{ site: '127.0.0.1', mode: 'ask' }]);
const askClick = call('click_element', { ref: buyRef });
const approvedHost = await answerApproval('allow_session');
const noApprovalWindow = (await windowCount()) === windowsBeforeApproval;
const askClickRes = await askClick;
const before = await popupCount();
const secondAction = await call('scroll_page', { direction: 'down' }); // action category: approved for session already
const noSecondPrompt = (await popupCount()) === before && !secondAction.isError;

const denyRun = call('javascript_exec', { code: '1+1' }); // dangerous: asks every time
await answerApproval('denied');
const denied = await denyRun;

await setRules([{ site: '127.0.0.1', mode: 'read_only' }]);
const roClick = await call('click_element', { ref: buyRef });
const roRead = await call('read_page', { filter: 'interactive' });

await setRules([{ site: '127.0.0.1', mode: 'block' }]);
const blockedRead = await call('get_page_text');
await setRules([]);

// ---------------- v0.3: files
const shotSaved = await call('screenshot', { save_to: 'evidence/shot.png' });
const pngPath = path.join(WORK, 'evidence/shot.png');
const pngOk = fs.existsSync(pngPath) && fs.readFileSync(pngPath).subarray(1, 4).toString() === 'PNG';
await call('save_pdf', { save_to: 'page.pdf' });
const pdfPath = path.join(WORK, 'page.pdf');
const pdfOk = fs.existsSync(pdfPath) && fs.readFileSync(pdfPath).subarray(0, 5).toString() === '%PDF-';
const fileRef = (await call('find', { query: 'attach cv file' })).text.match(/"ref": "(ref_\d+)"/)[1];
await setRules([{ site: '127.0.0.1', mode: 'allow' }]); // file_upload is dangerous: allowed only by an allow rule or an approval
const upload = await call('file_upload', { ref: fileRef, paths: ['cv.txt'] });
const uploaded = (await call('javascript_exec', { code: "const f = document.getElementById('cv-file').files[0]; f ? f.name + ':' + f.size : 'none'" })).text;
const escape = await call('file_upload', { ref: fileRef, paths: ['../profile/Local State'] });

// ---------------- Stop on the page overlay (a real click) blocks further agent calls
const stopRect = JSON.parse(JSON.parse((await call('javascript_exec', { code:
  "JSON.stringify(document.querySelector('omni-agent-overlay').shadowRoot.querySelector('.stop').getBoundingClientRect())" })).text
  .replace(/<\/?untrusted_webpage_content>/g, '')).result);
// Press Stop like a person would: a trusted CDP click straight on the page, not through the agent.
const stopTab = await swEval(`chrome.tabs.query({}).then(ts => ts.find(t => t.url.startsWith('http://127.0.0.1:43111')).id)`);
await swEval(`(async () => {
  const t = { tabId: ${stopTab} };
  const x = ${stopRect.x + stopRect.width / 2}, y = ${stopRect.y + stopRect.height / 2};
  for (const type of ['mousePressed', 'mouseReleased']) {
    await chrome.debugger.sendCommand(t, 'Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
  }
  return 'ok';
})()`);
await sleep(300);
const stateAfterStop = await swEval(`chrome.scripting.executeScript({ target: { tabId: ${stopTab} }, func: () => document.querySelector('omni-agent-overlay')?.dataset.state }).then(r => r[0].result)`);
const afterStop = await call('get_page_text');

// ---------------- v0.3: session end tidies the tab group
const groupsBefore = await swEval(`chrome.tabGroups.query({}).then(g => g.length)`);
mcp.stdin.end();
await new Promise((r) => mcp.once('exit', r));
const groupsAfter = await swEval(`chrome.tabGroups.query({}).then(g => g.length)`);
const tabStillOpen = await swEval(`chrome.tabs.get(${agentTab.tab_id}).then(() => true, () => false)`);

const checks = {
  'trusted click by ref': afterClick.includes('clicked trusted=true'),
  'canvas click from screenshot coordinates': /canvas (4[6-9]|5[0-4]),(1[6-9]|2[0-4]) trusted=true/.test(afterComputer),
  'trusted keys': afterComputer.includes('Escape(true)'),
  'console capture': consoleOut.includes('buy clicked true'),
  'network capture': networkOut.includes('"status": 404'),
  "agent tabs open in the user's window, grouped": agentWindowId === userWindowId && agentGroupId !== -1,
  'approval shows in the page, not a new window': noApprovalWindow,
  'ask rule shows an approval popup and runs after approval': approvedHost === '127.0.0.1' && !askClickRes.isError,
  '"for this session" approval is not asked again': noSecondPrompt,
  'dangerous tool denied from the popup': denied.isError && denied.text.includes('denied'),
  'read-only rule refuses clicks': roClick.isError && roClick.text.includes('read_only'),
  'read-only rule still allows reading': !roRead.isError,
  'block rule refuses reading': blockedRead.isError && blockedRead.text.includes('blocked'),
  'screenshot saved as PNG in agent folder': pngOk && shotSaved.text.includes('Saved image/png'),
  'page saved as PDF': pdfOk,
  'file upload from agent folder': !upload.isError && uploaded.includes('cv.txt:21'),
  'upload outside agent folder refused': escape.isError,
  'session end removes the tab group': groupsBefore >= 1 && groupsAfter === 0,
  'session end keeps the tabs (ungroup)': tabStillOpen,
  'agent overlay is live while the agent works': ov1?.state === 'live',
  'agent cursor lands on the click point': Math.abs(Number(ov1?.x) - (r.x + 50)) <= 2 && Math.abs(Number(ov1?.y) - (r.y + 20)) <= 2,
  'overlay hidden for screenshots, shown again after': Number(ov2?.captures) > capturesBefore && ov2?.vis === 'visible',
  'Stop on the page turns the overlay off': stateAfterStop === 'idle',
  'get_page_text waits for content rendered after load': lateText.includes('LATE CONTENT READY'),
  'Stop on the page blocks the next agent call': afterStop.isError && afterStop.text.includes('pressed Stop'),
};
site.close(); ws.close();
await new Promise((r) => { chrome.once('exit', r); chrome.kill(); });
fs.rmSync(S, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
console.log('\n=== E2E checks ===');
for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'PASS' : 'FAIL'}  ${k}`);
process.exit(Object.values(checks).every(Boolean) ? 0 : 1);
