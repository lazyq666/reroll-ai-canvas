const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const PYTHON = path.join(ROOT, '.venv', 'bin', 'python');
const SYSTEM_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

let tempDir;
let upstreamServer;
let upstreamUrl;
let upstreamAuthHeaders = [];
let backendProc;
let backendUrl;
let adminCookie;
let browser;

function startMockUpstream() {
  return new Promise(resolve => {
    const server = http.createServer((req, res) => {
      upstreamAuthHeaders.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization || '',
      });
      if (req.url && req.url.startsWith('/v1/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          object: 'list',
          data: [
            { id: 'gpt-image-2', object: 'model' },
            { id: 'gpt-image-2.6-sunburst', object: 'model' },
            { id: 'gpt-5.5', object: 'model' },
          ],
        }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

async function startRealBackend(workDir) {
  const launcherCode = `
import json, os, socket, sys
from pathlib import Path

root = Path(${JSON.stringify(ROOT)})
work = Path(${JSON.stringify(workDir)})
sys.path.insert(0, str(root))
sys.path.insert(0, str(root / "backend"))

os.environ["INFINITE_CANVAS_FAST_TEST_KDF"] = "1"
os.environ["INFINITE_CANVAS_STATE_DIR"] = str(work / "state")
os.environ["INFINITE_CANVAS_CACHE_DIR"] = str(work / "cache")

from tests.runtime_env import configure_test_workspace
configure_test_workspace(work / "workspace", work / "state")

import uvicorn
import main
from infinite_canvas.auth_system import SESSION_COOKIE

admin = main.AUTH_SYSTEM.create_initial_admin(
    username="chrome-admin",
    display_name="Chrome Admin",
    password="Password123!",
)
session_token = main.AUTH_SYSTEM.create_session(admin["id"])

# Pre-seed an openai provider without keys so UI opens cleanly
main.save_api_providers([
    main.normalize_provider({
        "id": "openai",
        "name": "OpenAI",
        "base_url": ${JSON.stringify(upstreamUrl + '/v1')},
        "protocol": "openai",
        "enabled": True,
        "explicitly_added": True,
        "image_models": ["gpt-image-2.6-sunburst"],
    })
])

listener = socket.socket()
listener.bind(("127.0.0.1", 0))
port = listener.getsockname()[1]
print(json.dumps({"url": f"http://127.0.0.1:{port}", "cookie_name": SESSION_COOKIE, "cookie_value": session_token}), flush=True)

server = uvicorn.Server(uvicorn.Config(main.app, log_level="error", lifespan="off"))
server.run(sockets=[listener])
`;
  const proc = spawn(PYTHON, ['-c', launcherCode], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderrBuf = '';
  proc.stderr.on('data', chunk => { stderrBuf += String(chunk); });
  const readyLine = await new Promise((resolve, reject) => {
    let stdoutBuf = '';
    const onData = chunk => {
      stdoutBuf += String(chunk);
      const lines = stdoutBuf.split('\n');
      for (const line of lines) {
        if (line.trim().startsWith('{') && line.includes('"cookie_value"')) {
          proc.stdout.off('data', onData);
          resolve(line.trim());
          return;
        }
      }
    };
    proc.stdout.on('data', onData);
    proc.once('exit', code => reject(new Error(`Backend exited (${code}): ${stderrBuf}`)));
  });
  const info = JSON.parse(readyLine);
  // Wait briefly until HTTP endpoint accepts connections
  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch(`${info.url}/api/health`);
      if (res.ok) break;
    } catch {}
    await new Promise(r => setTimeout(r, 50));
  }
  return { proc, ...info };
}

before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reroll-laz263-chrome-'));
  const upstream = await startMockUpstream();
  upstreamServer = upstream.server;
  upstreamUrl = upstream.url;

  const backend = await startRealBackend(tempDir);
  backendProc = backend.proc;
  backendUrl = backend.url;
  adminCookie = { name: backend.cookie_name, value: backend.cookie_value };

  const executablePath = process.env.SMART_CANVAS_BROWSER
    || (fs.existsSync(SYSTEM_CHROME) ? SYSTEM_CHROME : undefined);
  browser = await chromium.launch({ headless: true, executablePath });
});

after(async () => {
  await browser?.close();
  if (backendProc && backendProc.exitCode === null) {
    backendProc.kill('SIGTERM');
    await once(backendProc, 'exit');
  }
  if (upstreamServer) {
    await new Promise(resolve => upstreamServer.close(resolve));
  }
  if (tempDir) {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('Chrome real-backend E2E: multi-key pool CRUD, round-robin/failover persistence, targeted key test, and EN/ZH layout', async t => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  t.after(() => context.close());

  const parsedUrl = new URL(backendUrl);
  await context.addCookies([{
    name: adminCookie.name,
    value: adminCookie.value,
    domain: parsedUrl.hostname,
    path: '/',
  }]);

  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', err => errors.push(`pageerror: ${err.message}`));
  page.on('console', msg => {
    if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
  });

  // 1. Open real /static/api-settings.html page in Chrome
  await page.goto(`${backendUrl}/static/api-settings.html`, { waitUntil: 'networkidle' });
  await page.locator('.provider-open').filter({ hasText: 'OpenAI' }).click();
  await page.locator('#providerEditor').waitFor({ state: 'visible' });

  // Initially no key -> multiKeyPanel is hidden
  assert.equal(await page.locator('#multiKeyPanel').isVisible(), false);

  // 2. Enter primary API key -> auto-saves to real api.env
  const keyInput = page.locator('#keyInput input');
  await keyInput.fill('sk-primary-chrome-1111');
  await keyInput.press('Enter');
  await page.locator('#multiKeyPanel').waitFor({ state: 'visible' });
  await page.locator('.saved-key-row').first().waitFor({ state: 'visible' });

  assert.equal(await page.locator('.saved-key-row').count(), 1);
  assert.match(await page.locator('#multiKeyCountText').textContent(), /1/);
  assert.match(await page.locator('.saved-key-preview').first().textContent(), /1111$/);
  // Strategy selector stays hidden with only 1 key
  assert.equal(await page.locator('#keyStrategyField').isVisible(), false);

  // 3. Add a backup API key in the Multi-Key Pool UI
  const backupInput = page.locator('#backupKeyInput input');
  await backupInput.fill('sk-backup-chrome-2222');
  await page.locator('#addBackupKeyBtn').click();

  await page.waitForFunction(() => document.querySelectorAll('.saved-key-row').length === 2);
  assert.equal(await page.locator('.saved-key-row').count(), 2);
  assert.match(await page.locator('.saved-key-preview').nth(1).textContent(), /2222$/);

  // Strategy selector is now visible and defaults to round_robin
  assert.equal(await page.locator('#keyStrategyField').isVisible(), true);
  const initialStrategy = await page.locator('#keyStrategyInput').evaluate(el => el.value);
  assert.equal(initialStrategy, 'round_robin');

  // 4. Switch key strategy to failover via real ic-select dropdown interaction and wait for real PUT /api/providers
  const savePromise = page.waitForResponse(res => res.url().endsWith('/api/providers') && res.request().method() === 'PUT' && res.ok());
  await page.locator('#keyStrategyInput').click();
  await page.getByRole('option', { name: '主备顺延', exact: true }).click();
  await savePromise;

  // 5. Reload Chrome page completely to verify real disk persistence in api.env + provider-connections.json
  await page.reload({ waitUntil: 'networkidle' });
  await page.locator('.provider-open').filter({ hasText: 'OpenAI' }).click();
  await page.locator('#providerEditor').waitFor({ state: 'visible' });
  await page.locator('#connectionDetails > summary').click();
  await page.locator('#multiKeyPanel').waitFor({ state: 'visible' });

  assert.equal(await page.locator('.saved-key-row').count(), 2);
  assert.equal(await page.locator('#keyStrategyInput').evaluate(el => el.value), 'failover');

  // 6. Click "Test" on Backup Key #1 -> verify real backend calls mock upstream with sk-backup-chrome-2222
  upstreamAuthHeaders = [];
  const testConnPromise = page.waitForResponse(res => res.url().endsWith('/api/providers/test-connection') && res.ok());
  await page.locator('.saved-key-row').nth(1).locator('ic-button').click();
  const testConnRes = await testConnPromise;
  const testConnBody = await testConnRes.json();
  assert.equal(testConnBody.ok, true);
  assert.ok(
    upstreamAuthHeaders.some(req => req.auth === 'Bearer sk-backup-chrome-2222'),
    `Expected mock upstream to receive Backup Key #1 Bearer token, got: ${JSON.stringify(upstreamAuthHeaders)}`
  );

  // 7. Switch to English UI and verify copy + zero horizontal overflow
  await page.evaluate(() => window.StudioI18n.set('en'));
  await page.waitForFunction(() => document.getElementById('multiKeyCountText')?.textContent?.includes('2 keys configured'));
  const enLayout = await page.evaluate(() => ({
    title: document.querySelector('[data-i18n="api.multiKeyTitle"]')?.textContent?.trim(),
    count: document.getElementById('multiKeyCountText')?.textContent?.trim(),
    overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
  }));
  assert.equal(enLayout.title, 'API key pool');
  assert.equal(enLayout.count, '2 keys configured');
  assert.equal(enLayout.overflow, false);

  // 8. Delete Primary Key -> Backup Key #1 promotes to Primary and strategy hides
  await page.locator('.saved-key-row').first().locator('ic-icon-button').click();
  await page.waitForFunction(() => document.querySelectorAll('.saved-key-row').length === 1);
  assert.match(await page.locator('.saved-key-preview').first().textContent(), /2222$/);
  assert.equal(await page.locator('#keyStrategyField').isVisible(), false);

  // 9. Verify real /api/providers response has key_count=1 and never leaks plaintext keys
  const apiProvidersResp = await page.evaluate(() => fetch('/api/providers').then(r => r.json()));
  const openai = apiProvidersResp.providers.find(p => p.id === 'openai');
  assert.equal(openai.key_count, 1);
  assert.equal(openai.has_key, true);
  assert.equal(JSON.stringify(apiProvidersResp).includes('sk-backup-chrome-2222'), false);
  assert.equal(JSON.stringify(apiProvidersResp).includes('sk-primary-chrome-1111'), false);

  // 10. Verify calibrated capability API on the live server returns supported + alpha + visible quality
  const cap = await page.evaluate(() =>
    fetch('/api/model-capabilities?provider_id=openai&model=gpt-image-2.6-sunburst&operation=image.generate')
      .then(r => r.json())
  );
  assert.equal(cap.support_state, 'supported');
  assert.equal(cap.output.transparent_alpha, true);
  assert.equal(cap.parameters.quality.visible, true);

  // 11. Verify protocol-scoped matching for custom-named OpenAI-compatible provider on the live server
  const customCap = await page.evaluate(() =>
    fetch('/api/model-capabilities?provider_id=my-custom-relay&model=gpt-image-2.6-sunburst&operation=image.generate&protocol=openai')
      .then(r => r.json())
  );
  assert.equal(customCap.support_state, 'supported');
  assert.equal(customCap.output.transparent_alpha, true);
  assert.equal(customCap.parameters.quality.visible, true);

  assert.deepEqual(errors, []);
});
