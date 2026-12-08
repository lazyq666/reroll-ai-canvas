#!/usr/bin/env node
'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  ROOT,
  assert,
  launchBrowser,
  stopLiveApp,
  attachDiagnostics,
  captureEvidence,
  clickIcButton,
  fillIcInput,
  loginViaUi,
  waitForSmartCanvasReady,
  waitForCanvasSynced,
  makeTestPngBuffer,
} = require('./helpers.cjs');

const HARD_CEILING = 20;

const PREFERRED_FAST_IMAGE_MODELS = [
  'gemini-3.1-flash-image-preview',
  'gemini-nano-banana-2.1',
  'seedream-5-0-pro',
  'gpt-image-2',
  'gemini-3-pro-image-preview',
];

const PREFERRED_FAST_CHAT_MODELS = [
  'gemini-3.7-flash',
  'gemini-2.5-flash',
  'gpt-4o-mini',
  'gpt-5.5',
];

const PREFERRED_JIMENG_IMAGE_MODELS = ['3.0', '4.0', '5.0', '5.0Pro'];

function resolvePythonBin() {
  if (process.env.PYTHON) return process.env.PYTHON;
  const venvPython = path.join(ROOT, '.venv', 'bin', 'python');
  if (fs.existsSync(venvPython)) return venvPython;
  return 'python3';
}

function parseArgs(argv) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const options = {
    maxGenerations: HARD_CEILING,
    provider: '',
    imageModel: '',
    chatModel: '',
    dryRun: false,
    screenshots: false,
    skipCli: false,
    cases: null,
    artifactsDir: process.env.REROLL_E2E_LIVE_ARTIFACTS_DIR
      ? path.resolve(process.env.REROLL_E2E_LIVE_ARTIFACTS_DIR)
      : path.join(os.tmpdir(), 'reroll-e2e-live-artifacts', stamp),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (arg === '--screenshots') {
      options.screenshots = true;
    } else if (arg === '--skip-cli') {
      options.skipCli = true;
    } else if (arg.startsWith('--max-generations=')) {
      const n = Number(arg.slice('--max-generations='.length));
      if (Number.isFinite(n) && n >= 1) {
        options.maxGenerations = Math.min(HARD_CEILING, Math.floor(n));
      }
    } else if (arg.startsWith('--provider=')) {
      options.provider = arg.slice('--provider='.length).trim();
    } else if (arg.startsWith('--image-model=')) {
      options.imageModel = arg.slice('--image-model='.length).trim();
    } else if (arg.startsWith('--chat-model=')) {
      options.chatModel = arg.slice('--chat-model='.length).trim();
    } else if (arg.startsWith('--case=')) {
      const list = arg
        .slice('--case='.length)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (list.length) options.cases = new Set(list);
    } else if (arg.startsWith('--artifacts-dir=')) {
      options.artifactsDir = path.resolve(arg.slice('--artifacts-dir='.length));
    }
  }
  return options;
}

async function startLiveRealApp(maxBudget) {
  const pythonBin = resolvePythonBin();
  const child = spawn(pythonBin, ['tests/e2e/e2e_live_real_app.py'], {
    cwd: ROOT,
    env: {
      ...process.env,
      E2E_LIVE_MAX_GENERATIONS: String(Math.min(HARD_CEILING, maxBudget)),
      PYTHONUNBUFFERED: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const serverLogs = [];
  const pushLog = (stream, chunk) => {
    const lines = chunk.toString('utf8').split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      serverLogs.push(`[${stream}] ${line}`);
      if (serverLogs.length > 250) serverLogs.shift();
    }
  };

  let bootPayload = null;
  let stdoutBuffer = '';

  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(
        new Error(`Live E2E app timed out before boot JSON.\nLogs:\n${serverLogs.join('\n')}`)
      );
    }, 30000);

    const onStdout = (chunk) => {
      const text = chunk.toString('utf8');
      pushLog('stdout', chunk);
      stdoutBuffer += text;
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() || '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed && typeof parsed.port === 'number') {
            bootPayload = parsed;
            clearTimeout(timeout);
            child.stdout.off('data', onStdout);
            resolve();
            return;
          }
        } catch (_) {
          // Ignore non-JSON log lines.
        }
      }
    };

    child.stdout.on('data', onStdout);
    child.stderr.on('data', (chunk) => pushLog('stderr', chunk));
    child.once('exit', (code, signal) => {
      if (bootPayload) return;
      clearTimeout(timeout);
      reject(
        new Error(`Live E2E app exited early (code=${code}, signal=${signal}).\nLogs:\n${serverLogs.join('\n')}`)
      );
    });
  });

  const baseUrl = `http://127.0.0.1:${bootPayload.port}`;
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/setup/status`);
      if (res.ok) break;
    } catch (_) {
      // Retry until ready.
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return { ...bootPayload, child, baseUrl, serverLogs, getLogs: () => serverLogs.slice() };
}

function extractNumericCredits(obj) {
  const found = {};
  const visit = (value, prefix = '') => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      value.forEach((item, idx) => visit(item, `${prefix}[${idx}]`));
      return;
    }
    for (const [k, v] of Object.entries(value)) {
      const keyPath = prefix ? `${prefix}.${k}` : k;
      if (typeof v === 'number' && /credit|balance|quota|point|coin|total|gift|vip/i.test(k)) {
        found[keyPath] = v;
      } else if (typeof v === 'string' && /^\d+(\.\d+)?$/.test(v.trim()) && /credit|balance|quota|point|coin|total/i.test(k)) {
        found[keyPath] = Number(v.trim());
      } else if (v && typeof v === 'object') {
        visit(v, keyPath);
      }
    }
  };
  visit(obj);
  return found;
}

function pickBestProviderAndModels(providers, availableModels, options) {
  const catalog = Array.isArray(availableModels) ? availableModels : [];
  const enabledHttp = providers.filter(
    (p) =>
      p.enabled !== false &&
      !['jimeng', 'codex', 'gemini-cli'].includes(p.id) &&
      p.has_key &&
      (!options.provider || p.id === options.provider)
  );
  const primaryHttp =
    enabledHttp.find((p) => catalog.some((m) => m.provider_id === p.id && m.kind === 'image') && (p.chat_models || []).length > 0) ||
    enabledHttp.find((p) => catalog.some((m) => m.provider_id === p.id && m.kind === 'image')) ||
    enabledHttp.find((p) => (p.image_models || []).length > 0) ||
    enabledHttp[0] ||
    null;

  const httpCatalogImages = primaryHttp
    ? catalog.filter((m) => m.provider_id === primaryHttp.id && m.kind === 'image')
    : [];
  let imageCatalogEntry = null;
  if (options.imageModel) {
    imageCatalogEntry =
      httpCatalogImages.find((m) => m.model === options.imageModel || m.id === options.imageModel || m.name === options.imageModel) ||
      null;
  } else if (httpCatalogImages.length) {
    for (const pref of PREFERRED_FAST_IMAGE_MODELS) {
      const found = httpCatalogImages.find((m) => m.model === pref);
      if (found) {
        imageCatalogEntry = found;
        break;
      }
    }
    if (!imageCatalogEntry) imageCatalogEntry = httpCatalogImages[0];
  }
  const imageModel = imageCatalogEntry?.model || options.imageModel || primaryHttp?.image_models?.[0] || '';
  const imageCatalogId = imageCatalogEntry?.id || '';

  let chatModel = options.chatModel;
  if (!chatModel && primaryHttp) {
    const catalogChats = catalog
      .filter((m) => m.provider_id === primaryHttp.id && (m.kind === 'chat' || m.kind === 'text' || m.kind === 'llm'))
      .map((m) => m.model);
    const chats = catalogChats.length ? catalogChats : (primaryHttp.chat_models || []);
    chatModel = PREFERRED_FAST_CHAT_MODELS.find((m) => chats.includes(m)) || chats[0] || '';
  }

  const jimengProvider = providers.find((p) => p.id === 'jimeng' && p.enabled !== false) || null;
  const jimengCatalogImages = jimengProvider
    ? catalog.filter((m) => m.provider_id === 'jimeng' && m.kind === 'image')
    : [];
  const jimengPool = jimengCatalogImages.length
    ? jimengCatalogImages.map((m) => m.model)
    : (jimengProvider?.image_models || []);
  const jimengModel = jimengProvider
    ? PREFERRED_JIMENG_IMAGE_MODELS.find((m) => jimengPool.includes(m)) || jimengPool[0] || ''
    : '';

  return { primaryHttp, imageModel, imageCatalogId, imageCatalogName: imageCatalogEntry?.name || imageModel, chatModel, jimengProvider, jimengModel };
}

async function fetchLedger(baseUrl) {
  const res = await fetch(`${baseUrl}/api/__e2e_live__/ledger`);
  assert.equal(res.ok, true, `Failed to fetch live ledger: ${res.status}`);
  return res.json();
}

async function createCanvasViaSession(page, title) {
  return page.evaluate(async (canvasTitle) => {
    const res = await fetch('/api/canvases', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: canvasTitle, kind: 'smart', project: 'default' }),
    });
    if (!res.ok) throw new Error(`create canvas failed: ${res.status}`);
    const data = await res.json();
    return data.canvas?.id || data.id;
  }, title);
}

async function pollCanvasTask(page, kindPath, taskId, timeoutMs = 150000) {
  return page.evaluate(
    async ({ endpoint, id, maxWait }) => {
      const deadline = Date.now() + maxWait;
      let last = null;
      while (Date.now() < deadline) {
        const res = await fetch(`${endpoint}/${encodeURIComponent(id)}`, { credentials: 'same-origin' });
        last = await res.json().catch(() => ({ status: `http_${res.status}` }));
        if (['succeeded', 'failed', 'cancelled', 'discarded'].includes(last?.status)) return last;
        await new Promise((r) => setTimeout(r, 1000));
      }
      return last;
    },
    { endpoint: kindPath, id: taskId, maxWait: timeoutMs }
  );
}

async function selectSmartCanvasImageModel(page, providerId, modelId, catalogId = '') {
  return page.evaluate(
    ({ pid, mid, cid }) => {
      const select = document.querySelector('#dynamicParams ic-select[name="image-model"]');
      if (!select) return { ok: false, reason: 'image-model select not found' };
      const options = [...select.querySelectorAll('option')];
      const match =
        (cid ? options.find((opt) => String(opt.value || '') === cid) : null) ||
        options.find((opt) => {
          const val = String(opt.value || '');
          const text = String(opt.textContent || '');
          const dataProvider = opt.dataset?.provider || opt.getAttribute('data-provider') || '';
          const dataModel = opt.dataset?.model || opt.getAttribute('data-model') || '';
          return (
            (dataProvider === pid && dataModel === mid) ||
            (val.includes(pid) && val.includes(mid)) ||
            val === `${pid}:${mid}` ||
            val === mid ||
            (text.includes(mid) && (!pid || text.toLowerCase().includes(pid.toLowerCase()) || val.includes(pid)))
          );
        }) || options.find((opt) => String(opt.value || '').includes(mid) || String(opt.textContent || '').includes(mid));
      if (!match) {
        return {
          ok: false,
          reason: `model ${pid}:${mid} (catalogId=${cid}) not in options`,
          available: options.slice(0, 15).map((o) => ({ value: o.value, text: (o.textContent || '').trim() })),
        };
      }
      if (String(select.value || '') === String(match.value || '')) {
        return { ok: true, unchanged: true, selectedValue: match.value, selectedText: (match.textContent || '').trim() };
      }
      select.value = match.value;
      select.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      select.dispatchEvent(new CustomEvent('ic-change', { bubbles: true, composed: true, detail: { value: match.value } }));
      return { ok: true, selectedValue: match.value, selectedText: (match.textContent || '').trim() };
    },
    { pid: providerId, mid: modelId, cid: catalogId }
  );
}

function buildMarkdownReport(report) {
  const lines = [];
  lines.push('# Reroll AI Canvas — Live API E2E & Billing Reconciliation Report');
  lines.push('');
  lines.push(`- **Timestamp**: ${report.timestamp}`);
  lines.push(`- **Budget Cap**: ${report.ledger.used_units} / ${report.ledger.max_budget} units used (hard ceiling: ${report.ledger.hard_ceiling}, blocked over-cap requests: ${report.ledger.blocked_requests})`);
  lines.push(`- **Primary HTTP Provider**: \`${report.selection.primaryProvider || 'none'}\` (image: \`${report.selection.imageModel || 'none'}\`, chat: \`${report.selection.chatModel || 'none'}\`)`);
  lines.push(`- **Overall Result**: ${report.passed} / ${report.total} passed (${(report.totalMs / 1000).toFixed(1)}s)`);
  lines.push('');
  lines.push('## Balance & Credit Snapshots');
  lines.push('');
  if (report.balances.jimeng) {
    const b = report.balances.jimeng;
    lines.push(`- **Jimeng CLI credits**: before=\`${JSON.stringify(b.beforeNumeric)}\`, after=\`${JSON.stringify(b.afterNumeric)}\`, delta=\`${JSON.stringify(b.delta)}\``);
  } else {
    lines.push('- **Jimeng CLI credits**: not queried / not logged in');
  }
  lines.push('');
  lines.push('## Test Cases & Billing Evidence');
  lines.push('');
  lines.push('| Case | Status | Duration | Provider / Model | Upstream Task IDs | Usage / Billing Evidence | Attempts |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- |');
  for (const item of report.cases) {
    const pm = item.provider ? `\`${item.provider}/${item.model || ''}\`` : '-';
    const upstream = (item.upstreamTaskIds || []).length ? item.upstreamTaskIds.join(', ') : '-';
    let evidence = '-';
    if (item.billingEvidence && Object.keys(item.billingEvidence).length) {
      evidence = JSON.stringify(item.billingEvidence);
    } else if (item.rawUsage) {
      evidence = JSON.stringify(item.rawUsage);
    }
    const attempts = typeof item.attemptCount === 'number' ? String(item.attemptCount) : '-';
    lines.push(`| ${item.id} | ${item.status.toUpperCase()} | ${(item.durationMs / 1000).toFixed(1)}s | ${pm} | ${upstream} | \`${evidence}\` | ${attempts} |`);
  }
  lines.push('');
  lines.push('## Server Generation Ledger');
  lines.push('');
  lines.push('| # | Path | Provider | Model | Units | HTTP | Duration |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- |');
  for (const e of report.ledger.entries || []) {
    lines.push(`| ${e.seq} | \`${e.path}\` | \`${e.provider_id || '-'}\` | \`${e.model || '-'}\` | ${e.units} | ${e.status_code ?? '-'} | ${e.duration_ms ?? '-'}ms |`);
  }
  lines.push('');
  return lines.join('\n');
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  fs.mkdirSync(options.artifactsDir, { recursive: true });

  console.log(`[Live E2E] Starting disposable app with local machine providers (budget cap: ${options.maxGenerations} / ${HARD_CEILING})...`);
  const app = await startLiveRealApp(options.maxGenerations);
  const selection = pickBestProviderAndModels(app.providers || [], app.available_models || [], options);
  console.log(`[Live E2E] Copied local configs (read-only): ${(app.copied_configs || []).join(', ') || 'none'}`);
  console.log(`[Live E2E] Loaded API key names: ${(app.loaded_env_key_names || []).join(', ') || 'none'}`);
  console.log(
    `[Live E2E] Selected primary provider: ${selection.primaryHttp?.id || 'NONE'} | image=${selection.imageModel || 'NONE'} (id=${selection.imageCatalogId || 'none'}) | chat=${selection.chatModel || 'NONE'} | jimeng=${selection.jimengProvider ? selection.jimengModel : 'off'}`
  );

  const browser = await launchBrowser();
  const suiteStart = Date.now();
  const cases = [];
  const balances = { jimeng: null, providerConnections: {} };
  let jimengReady = false;
  let jimengCreditBefore = null;

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(30000);
  const diag = attachDiagnostics(page, 'live-e2e');
  const trackedPages = [{ page, label: 'live-e2e', diagnostics: diag }];

  const runCase = async (id, title, fn) => {
    const alwaysRun = id === 'preflight-and-balances' || id === 'budget-cap-guard' || id === 'postflight-billing-reconciliation';
    if (options.cases && !alwaysRun && !options.cases.has(id)) {
      return null;
    }
    const t0 = Date.now();
    process.stdout.write(`[Live E2E] Running ${id} — ${title} ...\n`);
    try {
      const meta = (await fn()) || {};
      const durationMs = Date.now() - t0;
      cases.push({ id, title, status: 'pass', durationMs, ...meta });
      process.stdout.write(`  PASS  ${id} (${(durationMs / 1000).toFixed(1)}s)\n`);
      if (options.screenshots) {
        await captureEvidence({
          artifactsDir: options.artifactsDir,
          flowName: id,
          stepName: 'pass',
          pages: trackedPages,
          app,
        });
      }
      return meta;
    } catch (error) {
      const durationMs = Date.now() - t0;
      const evidence = await captureEvidence({
        artifactsDir: options.artifactsDir,
        flowName: id,
        stepName: 'failure',
        pages: trackedPages,
        app,
        error,
      });
      cases.push({
        id,
        title,
        status: 'fail',
        durationMs,
        error: String(error?.message || error),
        evidence,
      });
      process.stderr.write(`  FAIL  ${id} (${(durationMs / 1000).toFixed(1)}s): ${error?.message || error}\n`);
      if (evidence.screenshots.length) {
        process.stderr.write(`        Screenshots: ${evidence.screenshots.join(', ')}\n`);
      }
      return null;
    }
  };

  try {
    await loginViaUi(page, app.baseUrl, app.admin_username, app.admin_password);

    // 1. Preflight health + connection check + initial balance snapshot (0 units)
    await runCase('preflight-and-balances', '平台连通性检查与初始余额/积分快照（0 消耗）', async () => {
      assert.ok(selection.primaryHttp, 'No enabled HTTP API provider with API key found on this machine');
      assert.ok(selection.imageModel, `No image model configured on ${selection.primaryHttp.id}`);

      const connResult = await page.evaluate(async (prov) => {
        const res = await fetch('/api/providers/test-connection', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            provider_id: prov.id,
            base_url: prov.base_url || '',
            protocol: prov.protocol || 'openai',
            image_request_mode: prov.image_request_mode || 'openai',
          }),
        });
        const data = await res.json().catch(() => ({}));
        return { status: res.status, data };
      }, selection.primaryHttp);
      balances.providerConnections[selection.primaryHttp.id] = connResult;

      if (!options.skipCli && selection.jimengProvider) {
        const jimengCheck = await page.evaluate(async () => {
          const statusRes = await fetch('/api/jimeng/status', { credentials: 'same-origin' });
          const statusData = await statusRes.json().catch(() => ({}));
          if (!statusRes.ok || !statusData.logged_in) {
            return { loggedIn: false, status: statusData };
          }
          const creditRes = await fetch('/api/jimeng/credit', { credentials: 'same-origin' });
          const creditData = await creditRes.json().catch(() => ({}));
          return { loggedIn: true, status: statusData, creditOk: creditRes.ok, credit: creditData };
        });
        if (jimengCheck.loggedIn && jimengCheck.creditOk) {
          jimengReady = true;
          jimengCreditBefore = jimengCheck.credit;
          balances.jimeng = {
            beforeRaw: jimengCreditBefore,
            beforeNumeric: extractNumericCredits(jimengCreditBefore),
            afterRaw: null,
            afterNumeric: null,
            delta: null,
          };
        }
      }

      if (selection.chatModel) {
        await page.evaluate(
          async ({ pid, model }) => {
            const currentRes = await fetch('/api/prompt-optimization-settings', { credentials: 'same-origin' });
            const current = await currentRes.json();
            current.image = { ...(current.image || {}), provider: pid, model };
            current.video = { ...(current.video || {}), provider: pid, model };
            await fetch('/api/prompt-optimization-settings', {
              method: 'PUT',
              credentials: 'same-origin',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(current),
            });
          },
          { pid: selection.primaryHttp.id, model: selection.chatModel }
        );
      }

      return {
        provider: selection.primaryHttp.id,
        model: selection.imageModel,
        billingEvidence: {
          test_connection_http: connResult.status,
          jimeng_ready: jimengReady,
          jimeng_credits_before: balances.jimeng?.beforeNumeric || null,
        },
      };
    });

    // 2. Hard 20-call budget gate proof (0 real paid calls)
    await runCase('budget-cap-guard', `验证 ${options.maxGenerations} 次硬上限熔断拦截（0 消耗）`, async () => {
      const probe = await page.evaluate(
        async ({ overLimit, pid, mid }) => {
          const res = await fetch('/api/canvas-image-tasks', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              prompt: 'budget guard probe (must be blocked before upstream)',
              provider_id: pid,
              model: mid,
              n: overLimit,
            }),
          });
          return { status: res.status, body: await res.json().catch(() => ({})) };
        },
        {
          overLimit: options.maxGenerations + 1,
          pid: selection.primaryHttp.id,
          mid: selection.imageModel,
        }
      );
      assert.equal(probe.status, 429, `Expected 429 budget guard, got ${probe.status}: ${JSON.stringify(probe.body)}`);
      assert.equal(probe.body?.detail, 'live_e2e_budget_exceeded');
      const ledger = await fetchLedger(app.baseUrl);
      assert.equal(ledger.used_units, 0, 'Blocked probe must consume 0 budget units');
      assert.ok(ledger.blocked_requests >= 1, 'Ledger must record blocked request');
      return { billingEvidence: { blocked_http: 429, used_units_after_probe: ledger.used_units } };
    });

    if (options.dryRun) {
      console.log('[Live E2E] Dry-run enabled: skipping paid generation calls.');
    } else {
      const canvasId = await createCanvasViaSession(page, 'Live API E2E Canvas');

      await page.goto(`${app.baseUrl}/static/smart-canvas.html?id=${encodeURIComponent(canvasId)}`, {
        waitUntil: 'domcontentloaded',
      });
      await waitForSmartCanvasReady(page);

      // 3. Live Text-to-Image in Smart Canvas UI (1 unit)
      await runCase('live-text-to-image-ui', `画布真实文生图（${selection.primaryHttp.id} / ${selection.imageModel}，1 次）`, async () => {
        const shellBox = await page.locator('#shell').boundingBox();
        await page.mouse.click(shellBox.x + shellBox.width * 0.45, shellBox.y + shellBox.height * 0.42, {
          button: 'right',
        });
        await page.locator('#createMenu').waitFor({ state: 'visible', timeout: 10000 });
        await page.locator('#createMenu ic-menu-item[value="generate"]').click();

        await page.locator('#promptInput').waitFor({ state: 'visible', timeout: 15000 });
        await page.locator('#dynamicParams ic-select[name="image-model"]').waitFor({ state: 'visible', timeout: 15000 });
        const pick = await selectSmartCanvasImageModel(page, selection.primaryHttp.id, selection.imageModel, selection.imageCatalogId);
        assert.equal(pick.ok, true, `Failed to pick model in Smart Canvas: ${JSON.stringify(pick)}`);

        await page.locator('#promptInput').click();
        await page.keyboard.type('Minimalist red ceramic apple on a white studio table, soft shadow');

        const taskResPromise = page.waitForResponse(
          (res) => res.url().includes('/api/canvas-image-tasks') && res.request().method() === 'POST',
          { timeout: 30000 }
        );
        await clickIcButton(page, '#runBtn');
        const taskRes = await taskResPromise;
        assert.equal(taskRes.status(), 200, `POST /api/canvas-image-tasks failed: ${taskRes.status()}`);
        const taskPayload = await taskRes.json();
        assert.ok(taskPayload.task_id, 'Missing task_id');

        const terminal = await pollCanvasTask(page, '/api/canvas-image-tasks', taskPayload.task_id, 240000);
        assert.equal(terminal?.status, 'succeeded', `Live text-to-image failed: ${JSON.stringify(terminal)}`);

        await page.waitForFunction(
          () => {
            const imgs = [...document.querySelectorAll('#world .image-node img')];
            return imgs.some((img) => img.complete && img.naturalWidth > 0);
          },
          null,
          { timeout: 30000 }
        );
        await waitForCanvasSynced(page);

        await page.reload({ waitUntil: 'domcontentloaded' });
        await waitForSmartCanvasReady(page);
        await page.waitForFunction(
          () => [...document.querySelectorAll('#world .image-node img')].some((img) => img.complete && img.naturalWidth > 0),
          null,
          { timeout: 25000 }
        );

        const logsData = await page.evaluate(async (cid) => {
          const r = await fetch(`/api/canvases/${encodeURIComponent(cid)}/logs`, { credentials: 'same-origin' });
          return r.json();
        }, canvasId);
        assert.ok(Array.isArray(logsData.logs) && logsData.logs.length >= 1, 'Expected canvas generation log entry');

        const d = terminal.diagnostics || {};
        assert.ok((d.tasks || []).length <= 1, `Unexpected duplicate upstream attempts: ${(d.tasks || []).length}`);
        return {
          provider: terminal.provider_id || selection.primaryHttp.id,
          model: terminal.model || selection.imageModel,
          upstreamTaskIds: d.upstream_task_ids || [],
          billingEvidence: d.billing_evidence || {},
          attemptCount: (d.tasks || []).length,
        };
      });

      // 4. Live Image-to-Image with Reference in Smart Canvas UI (1 unit)
      await runCase('live-image-to-image-ui', `画布真实参考图生图（${selection.primaryHttp.id} / ${selection.imageModel}，1 次）`, async () => {
        const img2imgCanvasId = await createCanvasViaSession(page, 'Live API E2E Img2Img Canvas');
        await page.goto(`${app.baseUrl}/static/smart-canvas.html?id=${encodeURIComponent(img2imgCanvasId)}`, {
          waitUntil: 'domcontentloaded',
        });
        await waitForSmartCanvasReady(page);

        const pngBytes = makeTestPngBuffer(256, 256, [72, 136, 214]);
        const beforeImgs = await page.locator('#world .image-node img').count();
        await page.locator('#fileInput input[type="file"]').setInputFiles({
          name: 'live-ref-block.png',
          mimeType: 'image/png',
          buffer: pngBytes,
        });
        await page.waitForFunction(
          (prev) => document.querySelectorAll('#world .image-node img').length > prev,
          beforeImgs,
          { timeout: 20000 }
        );
        await waitForCanvasSynced(page);

        const uploadedNode = page.locator('#world .image-node:has(img)').last();
        const uploadedId = await uploadedNode.getAttribute('data-id');
        await clickIcButton(page, '#smartResetView');
        await page.waitForTimeout(250);
        await uploadedNode.click();

        const genRefBtn = page
          .locator(`#smartNodeFloatingPortal [data-smart-node-action="generate-image"][data-node-id="${uploadedId}"]`)
          .first();
        await genRefBtn.waitFor({ state: 'visible', timeout: 10000 });
        await genRefBtn.evaluate((el) => (el.querySelector('button') || el).click());

        await page.locator('#promptInput').waitFor({ state: 'visible', timeout: 15000 });
        await page.locator('#dynamicParams ic-select[name="image-model"]').waitFor({ state: 'visible', timeout: 15000 });
        const pick = await selectSmartCanvasImageModel(page, selection.primaryHttp.id, selection.imageModel, selection.imageCatalogId);
        assert.equal(pick.ok, true, `Failed to pick model for img2img: ${JSON.stringify(pick)}`);
        await page.locator('#promptInput').click();
        await page.keyboard.type('Keep the same blue square composition, turn it into a glossy glass cube');
        await page.evaluate(() => window.scrollTo(0, 0));
        await page.waitForFunction(
          () => {
            const btn = document.getElementById('runBtn');
            return Boolean(btn && !btn.disabled && !btn.loading);
          },
          null,
          { timeout: 10000 }
        );

        const imgBeforeRun = await page.locator('#world .image-node img').count();
        const taskResPromise = page.waitForResponse(
          (res) => res.url().includes('/api/canvas-image-tasks') && res.request().method() === 'POST',
          { timeout: 15000 }
        );
        await clickIcButton(page, '#runBtn');
        let taskRes;
        try {
          taskRes = await taskResPromise;
        } catch (waitErr) {
          const uiState = await page.evaluate(() => {
            const btn = document.getElementById('runBtn');
            const promptEl = document.getElementById('promptInput');
            const toasts = [...document.querySelectorAll('.toast, ic-toast, [role="alert"], [role="status"]')]
              .map((el) => (el.textContent || '').trim())
              .filter(Boolean);
            return {
              runBtnDisabled: Boolean(btn?.disabled),
              runBtnLoading: Boolean(btn?.loading),
              promptText: (promptEl?.textContent || '').trim(),
              toasts,
            };
          });
          throw new Error(`${waitErr.message} | UI state: ${JSON.stringify(uiState)}`);
        }
        assert.equal(taskRes.status(), 200, `POST /api/canvas-image-tasks (img2img) failed: ${taskRes.status()}`);
        const taskPayload = await taskRes.json();

        const terminal = await pollCanvasTask(page, '/api/canvas-image-tasks', taskPayload.task_id, 240000);
        assert.equal(terminal?.status, 'succeeded', `Live img2img failed: ${JSON.stringify(terminal)}`);

        await page.waitForFunction(
          (prev) => {
            const imgs = [...document.querySelectorAll('#world .image-node img')];
            return imgs.length > prev && imgs.every((img) => img.complete && img.naturalWidth > 0);
          },
          imgBeforeRun,
          { timeout: 30000 }
        );
        await waitForCanvasSynced(page);

        const d = terminal.diagnostics || {};
        assert.ok((d.references || []).length >= 1, 'Expected reference image recorded in diagnostics');
        assert.ok((d.tasks || []).length <= 1, `Unexpected duplicate upstream attempts: ${(d.tasks || []).length}`);
        return {
          provider: terminal.provider_id || selection.primaryHttp.id,
          model: terminal.model || selection.imageModel,
          upstreamTaskIds: d.upstream_task_ids || [],
          billingEvidence: d.billing_evidence || {},
          attemptCount: (d.tasks || []).length,
        };
      });

      // 5. Live LLM Prompt Optimize & Vision Reverse Prompt (2 units)
      if (selection.chatModel) {
        await runCase('live-llm-optimize', `真实提示词优化（${selection.primaryHttp.id} / ${selection.chatModel}，1 次）`, async () => {
          const llmRes = await page.evaluate(
            async ({ pid, model, cid, rev }) => {
              const res = await fetch('/api/canvas-llm', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  provider: pid,
                  model,
                  canvas_id: cid,
                  catalog_revision: rev,
                  system_prompt: 'Rewrite this image prompt in one vivid English sentence (under 25 words).',
                  message: 'a cat sleeping by a window',
                }),
              });
              return { status: res.status, data: await res.json().catch(() => ({})) };
            },
            { pid: selection.primaryHttp.id, model: selection.chatModel, cid: canvasId, rev: app.catalog_revision || '' }
          );
          assert.equal(llmRes.status, 200, `Live /api/canvas-llm failed: ${llmRes.status}: ${JSON.stringify(llmRes.data)}`);
          assert.ok(String(llmRes.data?.text || '').trim().length > 5, 'LLM output text must be non-empty');
          return {
            provider: selection.primaryHttp.id,
            model: llmRes.data?.model || selection.chatModel,
            rawUsage: llmRes.data?.raw_usage || null,
            attemptCount: 1,
          };
        });

        await runCase('live-reverse-prompt-vision', `真实视觉反推提示词（${selection.primaryHttp.id} / ${selection.chatModel}，1 次）`, async () => {
          const existingImgCount = await page.locator('#world .image-node img').count();
          if (existingImgCount === 0) {
            const pngBytes = makeTestPngBuffer(256, 256, [72, 136, 214]);
            await page.locator('#fileInput input[type="file"]').setInputFiles({
              name: 'live-vision-probe.png',
              mimeType: 'image/png',
              buffer: pngBytes,
            });
            await page.waitForFunction(
              () => document.querySelectorAll('#world .image-node img').length > 0,
              null,
              { timeout: 20000 }
            );
            await waitForCanvasSynced(page);
          }
          const uploadedSrc = await page.evaluate(() => {
            const imgs = [...document.querySelectorAll('#world .image-node img')];
            for (const img of imgs) {
              const raw = img.dataset?.originalSrc || img.dataset?.url || img.getAttribute('src') || '';
              if (raw.startsWith('/assets/')) return raw;
              if (raw.startsWith('/api/media-preview')) {
                try {
                  const u = new URL(raw, window.location.origin).searchParams.get('url') || '';
                  if (u) return u;
                } catch (_) {}
              }
              if (raw) return raw;
            }
            return '';
          });
          assert.ok(uploadedSrc, 'Need an uploaded image URL for reverse prompt');
          const submit = await page.evaluate(
            async ({ pid, model, cid, imgUrl, rev }) => {
              const res = await fetch('/api/canvas-llm-tasks', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  provider: pid,
                  model,
                  canvas_id: cid,
                  catalog_revision: rev,
                  message: 'Describe this image briefly in one sentence.',
                  images: [imgUrl],
                }),
              });
              return { status: res.status, data: await res.json().catch(() => ({})) };
            },
            { pid: selection.primaryHttp.id, model: selection.chatModel, cid: canvasId, imgUrl: uploadedSrc, rev: app.catalog_revision || '' }
          );
          assert.equal(submit.status, 200, `Live /api/canvas-llm-tasks failed: ${submit.status}: ${JSON.stringify(submit.data)}`);
          const terminal = await pollCanvasTask(page, '/api/canvas-llm-tasks', submit.data.task_id, 90000);
          assert.equal(terminal?.status, 'succeeded', `Live reverse prompt failed: ${JSON.stringify(terminal)}`);
          const outputText = String(terminal?.result?.text || '').trim();
          assert.ok(outputText.length > 5, `Expected non-empty reverse prompt text, got: ${JSON.stringify(terminal)}`);
          const d = terminal.diagnostics || {};
          return {
            provider: selection.primaryHttp.id,
            model: terminal.model || selection.chatModel,
            rawUsage: terminal?.result?.raw_usage || null,
            billingEvidence: d.billing_evidence || {},
            attemptCount: (d.tasks || []).length || 1,
          };
        });
      }

      // 6. Live Batch Generation UI (2 units)
      const ledgerBeforeBatch = await fetchLedger(app.baseUrl);
      if (ledgerBeforeBatch.remaining_units >= 2) {
        await runCase('live-batch-generation-ui', `真实批量生成 2 张图（${selection.primaryHttp.id} / ${selection.imageModel}，2 次）`, async () => {
          await page.goto(`${app.baseUrl}/static/online.html`, { waitUntil: 'domcontentloaded' });
          await page.locator('#batchSetupStep').waitFor({ state: 'visible', timeout: 15000 });

          const promptRows = page.locator('#batchPromptModules .batch-module');
          if ((await promptRows.count()) === 0) {
            await clickIcButton(page, '#addPromptModule');
          }
          const promptTextarea = page.locator('#batchPromptModules .batch-module-options textarea').first();
          await promptTextarea.waitFor({ state: 'visible', timeout: 15000 });
          await promptTextarea.click();
          await promptTextarea.fill('Minimal white origami crane on pastel sky\nMinimal orange paper boat on calm water');
          await promptTextarea.dispatchEvent('input');
          await promptTextarea.dispatchEvent('change');

          const pickedBatchModel = await page.evaluate(
            ({ pid, mid, cid }) => {
              const boxes = [...document.querySelectorAll('#batchModelChoices ic-checkbox')];
              let target = null;
              for (const box of boxes) {
                const batchId = String(box.dataset?.batchModelId || box.getAttribute('data-batch-model-id') || '');
                const label = `${batchId} ${box.getAttribute('label') || ''} ${box.textContent || ''} ${box.dataset?.provider || ''} ${box.dataset?.model || ''}`;
                const isMatch =
                  (cid && batchId === cid) ||
                  (batchId.includes(pid) && batchId.includes(mid)) ||
                  (label.includes(mid) && (!pid || label.toLowerCase().includes(pid.toLowerCase()) || label.includes(mid)));
                if (!target && isMatch) target = box;
                if (box.checked) {
                  box.checked = false;
                  box.dispatchEvent(new Event('change', { bubbles: true }));
                }
              }
              if (!target) {
                return {
                  ok: false,
                  count: boxes.length,
                  wanted: { pid, mid, cid },
                  available: boxes.slice(0, 15).map((b) => ({
                    id: b.dataset?.batchModelId || '',
                    label: (b.getAttribute('label') || b.textContent || '').trim(),
                  })),
                };
              }
              target.checked = true;
              target.dispatchEvent(new Event('change', { bubbles: true }));
              document.getElementById('batchModelChoices')?.dispatchEvent(new Event('change', { bubbles: true }));
              return {
                ok: true,
                id: target.dataset?.batchModelId || '',
                label: (target.getAttribute('label') || target.textContent || '').trim(),
              };
            },
            { pid: selection.primaryHttp.id, mid: selection.imageModel, cid: selection.imageCatalogId }
          );
          assert.equal(pickedBatchModel.ok, true, `Could not select model in batch generation UI: ${JSON.stringify(pickedBatchModel)}`);

          await page.waitForFunction(
            () => Number(document.querySelector('#batchOutputCount')?.textContent || '0') === 2,
            null,
            { timeout: 10000 }
          );
          await fillIcInput(page, '#batchName', 'Live E2E Batch 2x');
          await clickIcButton(page, '#previewBatch');
          await page.locator('#batchPreviewStep').waitFor({ state: 'visible', timeout: 15000 });
          await page.waitForFunction(
            () => document.querySelectorAll('#batchTaskRows tr').length === 2,
            null,
            { timeout: 15000 }
          );

          const batchStartResPromise = page.waitForResponse(
            (res) => res.url().includes('/api/batch-generation/batches') && res.request().method() === 'POST',
            { timeout: 30000 }
          );
          await clickIcButton(page, '#startBatch');
          const batchStartRes = await batchStartResPromise;
          assert.equal(batchStartRes.status(), 200, `POST /api/batch-generation/batches failed: ${batchStartRes.status()}`);
          const batchStartData = await batchStartRes.json();
          const batchId = batchStartData.batch?.id || batchStartData.id || '';
          await page.locator('#batchDetailStep').waitFor({ state: 'visible', timeout: 25000 });
          if (batchId) {
            const terminalBatch = await page.evaluate(
              async (bid) => {
                const deadline = Date.now() + 180000;
                let last = null;
                while (Date.now() < deadline) {
                  const res = await fetch(`/api/batch-generation/batches/${encodeURIComponent(bid)}`, {
                    credentials: 'same-origin',
                  });
                  last = await res.json().catch(() => null);
                  const st = last?.batch?.status || last?.status || '';
                  if (['completed', 'failed', 'partial', 'cancelled'].includes(st)) return last;
                  await new Promise((r) => setTimeout(r, 1500));
                }
                return last;
              },
              batchId
            );
            const batchObj = terminalBatch?.batch || terminalBatch || {};
            const tasks = terminalBatch?.tasks || batchObj.tasks || [];
            const failedTasks = tasks.filter((t) => t.status === 'failed');
            assert.equal(
              failedTasks.length,
              0,
              `Batch failed (${batchObj.status}): ${JSON.stringify(failedTasks.map((t) => ({ id: t.id, error: t.error || t.error_message })))}`
            );
          }
          await page.waitForFunction(
            () => {
              const imgs = [...document.querySelectorAll('#batchResultGallery img')];
              return imgs.length >= 2 && imgs.every((img) => img.complete && img.naturalWidth > 0);
            },
            null,
            { timeout: 45000 }
          );
          return {
            provider: selection.primaryHttp.id,
            model: selection.imageModel,
            attemptCount: 2,
            billingEvidence: { batch_selected_label: pickedBatchModel.label, rendered_images: 2 },
          };
        });
      }

      // 7. Live Jimeng CLI image + real credit delta check (1 unit, if Jimeng logged in)
      const ledgerBeforeJimeng = await fetchLedger(app.baseUrl);
      if (jimengReady && selection.jimengModel && ledgerBeforeJimeng.remaining_units >= 1) {
        await runCase('live-jimeng-cli-credit-delta', `即梦 CLI 真实生图与积分扣减核对（jimeng / ${selection.jimengModel}，1 次）`, async () => {
          const submit = await page.evaluate(
            async ({ model, cid, rev, tier }) => {
              const res = await fetch('/api/canvas-image-tasks', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  prompt: '一只坐在白色书桌上的橘猫插画，干净背景',
                  provider_id: 'jimeng',
                  model,
                  size: '1024x1024',
                  target_aspect_ratio: '1:1',
                  resolution_tier: tier,
                  n: 1,
                  canvas_id: cid,
                  catalog_revision: rev,
                }),
              });
              return { status: res.status, data: await res.json().catch(() => ({})) };
            },
            {
              model: selection.jimengModel,
              cid: canvasId,
              rev: app.catalog_revision || '',
              tier: ['3.0', '3.1'].includes(selection.jimengModel) ? '1K' : '2K',
            }
          );
          assert.equal(submit.status, 200, `Jimeng submit failed: ${submit.status}: ${JSON.stringify(submit.data)}`);
          const terminal = await pollCanvasTask(page, '/api/canvas-image-tasks', submit.data.task_id, 180000);
          assert.equal(terminal?.status, 'succeeded', `Jimeng image failed: ${JSON.stringify(terminal)}`);
          const d = terminal.diagnostics || {};
          assert.ok((d.tasks || []).length <= 1, `Unexpected duplicate Jimeng attempts: ${(d.tasks || []).length}`);
          return {
            provider: 'jimeng',
            model: selection.jimengModel,
            upstreamTaskIds: d.upstream_task_ids || [],
            billingEvidence: d.billing_evidence || {},
            attemptCount: (d.tasks || []).length || 1,
          };
        });
      }

      // 8. Billing Safety: invalid model must fail cleanly with <= 1 upstream attempt (no runaway retry)
      const ledgerBeforeErr = await fetchLedger(app.baseUrl);
      if (ledgerBeforeErr.remaining_units >= 1) {
        await runCase('live-invalid-model-no-retry', '异常模型报错校验（不重复重试、不异常多扣）', async () => {
          const submit = await page.evaluate(
            async ({ pid, cid, rev }) => {
              const res = await fetch('/api/canvas-image-tasks', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  prompt: 'invalid model safety check',
                  provider_id: pid,
                  model: 'nonexistent-e2e-invalid-model-9999',
                  size: '1024x1024',
                  n: 1,
                  canvas_id: cid,
                  catalog_revision: rev,
                }),
              });
              return { status: res.status, data: await res.json().catch(() => ({})) };
            },
            { pid: selection.primaryHttp.id, cid: canvasId, rev: app.catalog_revision || '' }
          );
          if (submit.status >= 400) {
            return {
              provider: selection.primaryHttp.id,
              model: 'nonexistent-e2e-invalid-model-9999',
              attemptCount: 0,
              billingEvidence: { rejected_sync_http: submit.status },
            };
          }
          const terminal = await pollCanvasTask(page, '/api/canvas-image-tasks', submit.data.task_id, 60000);
          assert.equal(terminal?.status, 'failed', `Expected invalid model to fail, got ${terminal?.status}`);
          const d = terminal.diagnostics || {};
          assert.ok((d.tasks || []).length <= 1, `Invalid model must not retry multiple times, got ${(d.tasks || []).length}`);
          return {
            provider: selection.primaryHttp.id,
            model: 'nonexistent-e2e-invalid-model-9999',
            attemptCount: (d.tasks || []).length,
            billingEvidence: {
              status: terminal.status,
              http_status: d.http_status || terminal.status_code,
              recoverable: terminal.recoverable,
            },
          };
        });
      }
    }

    // 9. Post-run balance snapshot & billing reconciliation
    await runCase('postflight-billing-reconciliation', '跑后余额/积分复查与账单台账核对（0 消耗）', async () => {
      const finalLedger = await fetchLedger(app.baseUrl);
      assert.ok(
        finalLedger.used_units <= finalLedger.max_budget && finalLedger.used_units <= HARD_CEILING,
        `Budget cap violated: ${finalLedger.used_units} > ${finalLedger.max_budget}`
      );
      if (jimengReady) {
        const creditAfter = await page.evaluate(async () => {
          const res = await fetch('/api/jimeng/credit', { credentials: 'same-origin' });
          return res.ok ? res.json() : null;
        });
        if (creditAfter && balances.jimeng) {
          balances.jimeng.afterRaw = creditAfter;
          balances.jimeng.afterNumeric = extractNumericCredits(creditAfter);
          const delta = {};
          for (const [k, beforeVal] of Object.entries(balances.jimeng.beforeNumeric)) {
            if (typeof balances.jimeng.afterNumeric[k] === 'number') {
              delta[k] = Number((beforeVal - balances.jimeng.afterNumeric[k]).toFixed(4));
            }
          }
          balances.jimeng.delta = delta;
        }
      }
      return {
        billingEvidence: {
          used_units: finalLedger.used_units,
          max_budget: finalLedger.max_budget,
          jimeng_delta: balances.jimeng?.delta || null,
        },
      };
    });

    const finalLedger = await fetchLedger(app.baseUrl);
    const totalMs = Date.now() - suiteStart;
    const failed = cases.filter((c) => c.status === 'fail');
    const report = {
      timestamp: new Date().toISOString(),
      dryRun: options.dryRun,
      totalMs,
      total: cases.length,
      passed: cases.length - failed.length,
      failed: failed.length,
      selection: {
        primaryProvider: selection.primaryHttp?.id || null,
        imageModel: selection.imageModel || null,
        chatModel: selection.chatModel || null,
        jimengModel: jimengReady ? selection.jimengModel : null,
      },
      balances,
      ledger: finalLedger,
      cases,
    };

    const jsonPath = path.join(options.artifactsDir, 'billing-reconciliation.json');
    const mdPath = path.join(options.artifactsDir, 'billing-reconciliation.md');
    fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2), 'utf8');
    fs.writeFileSync(mdPath, buildMarkdownReport(report), 'utf8');

    console.log('\nLive E2E & Billing Reconciliation Summary:');
    console.log(`  Passed: ${report.passed} / ${report.total} (${(totalMs / 1000).toFixed(1)}s)`);
    console.log(`  Budget Used: ${finalLedger.used_units} / ${finalLedger.max_budget} units (blocked over-cap: ${finalLedger.blocked_requests})`);
    if (balances.jimeng) {
      console.log(`  Jimeng Credits Before: ${JSON.stringify(balances.jimeng.beforeNumeric)}`);
      console.log(`  Jimeng Credits After:  ${JSON.stringify(balances.jimeng.afterNumeric)}`);
      console.log(`  Jimeng Credits Delta:  ${JSON.stringify(balances.jimeng.delta)}`);
    }
    console.log(`  Billing JSON: ${jsonPath}`);
    console.log(`  Billing MD:   ${mdPath}`);

    return failed.length === 0 ? 0 : 1;
  } finally {
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
    await stopLiveApp(app);
  }
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
