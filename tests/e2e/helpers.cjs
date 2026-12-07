'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..', '..');

function resolvePythonBin() {
  if (process.env.PYTHON) return process.env.PYTHON;
  const venvPython = path.join(ROOT, '.venv', 'bin', 'python');
  if (fs.existsSync(venvPython)) return venvPython;
  return 'python3';
}

function resolveBrowserExecutable() {
  if (process.env.SMART_CANVAS_BROWSER) return process.env.SMART_CANVAS_BROWSER;
  if (process.env.IC_BROWSER_BIN) return process.env.IC_BROWSER_BIN;
  return undefined;
}

async function launchBrowser() {
  const executablePath = resolveBrowserExecutable();
  return chromium.launch({
    headless: process.env.REROLL_E2E_HEADED !== '1',
    ...(executablePath ? { executablePath } : {}),
    args: [
      ...(process.platform === 'darwin'
        ? ['--use-mock-keychain', '--password-store=basic']
        : []),
      ...(process.env.IC_BROWSER_NO_SANDBOX === '1' ? ['--no-sandbox'] : []),
    ],
  });
}

async function startLiveApp({ mode = 'seeded', extraEnv = {} } = {}) {
  const pythonBin = resolvePythonBin();
  const child = spawn(pythonBin, ['tests/e2e/e2e_live_app.py'], {
    cwd: ROOT,
    env: {
      ...process.env,
      E2E_BOOT_MODE: mode,
      PYTHONUNBUFFERED: '1',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const serverLogs = [];
  const pushLog = (stream, chunk) => {
    const lines = chunk.toString('utf8').split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      serverLogs.push(`[${stream}] ${line}`);
      if (serverLogs.length > 200) serverLogs.shift();
    }
  };

  let bootPayload = null;
  let stdoutBuffer = '';

  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(
        new Error(
          `E2E live app (${mode}) timed out before printing boot JSON.\nLogs:\n${serverLogs.join('\n')}`
        )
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
        new Error(
          `E2E live app exited early (code=${code}, signal=${signal}).\nLogs:\n${serverLogs.join('\n')}`
        )
      );
    });
  });

  const baseUrl = `http://127.0.0.1:${bootPayload.port}`;
  const stubUrl = `http://127.0.0.1:${bootPayload.stub_port}`;

  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/setup/status`);
      if (res.ok) break;
    } catch (_) {
      // Retry until ready.
    }
    if (child.exitCode !== null) {
      throw new Error(`E2E live app exited during readiness probe.\nLogs:\n${serverLogs.join('\n')}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  return {
    child,
    ...bootPayload,
    baseUrl,
    stubUrl,
    getLogs: () => [...serverLogs],
  };
}

async function stopLiveApp(app) {
  if (!app || !app.child || app.child.exitCode !== null) return;
  app.child.kill('SIGTERM');
  await Promise.race([
    new Promise((resolve) => app.child.once('exit', resolve)),
    new Promise((resolve) => setTimeout(resolve, 4000)),
  ]);
  if (app.child.exitCode === null) {
    app.child.kill('SIGKILL');
  }
}

function attachDiagnostics(page, label = 'page') {
  const diagnostics = {
    label,
    pageErrors: [],
    consoleErrors: [],
    failedResponses: [],
  };
  page.on('pageerror', (error) => {
    diagnostics.pageErrors.push(String(error?.stack || error?.message || error));
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      diagnostics.consoleErrors.push(msg.text());
    }
  });
  page.on('response', (res) => {
    if (res.status() >= 400) {
      diagnostics.failedResponses.push({
        status: res.status(),
        method: res.request().method(),
        url: res.url(),
      });
    }
  });
  return diagnostics;
}

async function captureEvidence({
  artifactsDir,
  flowName,
  stepName,
  pages = [],
  app = null,
  error = null,
}) {
  const safeStep = String(stepName || 'state').replace(/[^a-zA-Z0-9_-]+/g, '-');
  const dir = path.join(artifactsDir, flowName);
  fs.mkdirSync(dir, { recursive: true });
  const savedScreenshots = [];

  for (let i = 0; i < pages.length; i += 1) {
    const entry = pages[i];
    const page = entry.page || entry;
    const label = entry.label || `page-${i + 1}`;
    const shotPath = path.join(dir, `${safeStep}-${label}.png`);
    try {
      if (!page.isClosed()) {
        await page.screenshot({ path: shotPath, fullPage: true });
        savedScreenshots.push(shotPath);
      }
    } catch (_) {
      // Ignore screenshot errors if page already crashed.
    }
  }

  const report = {
    flow: flowName,
    step: stepName,
    timestamp: new Date().toISOString(),
    error: error ? String(error.stack || error.message || error) : null,
    screenshots: savedScreenshots,
    pages: pages.map((entry, idx) => ({
      label: entry.label || `page-${idx + 1}`,
      url: entry.page && !entry.page.isClosed() ? entry.page.url() : '<closed>',
      diagnostics: entry.diagnostics || null,
    })),
    serverLogsTail: app ? app.getLogs().slice(-60) : [],
  };

  const reportPath = path.join(dir, `${safeStep}-evidence.json`);
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8');
  return { screenshots: savedScreenshots, reportPath };
}

async function fillIcInput(root, selector, value) {
  const host = root.locator(selector);
  await host.waitFor({ state: 'visible', timeout: 15000 });
  const innerInput = host.locator('input, textarea').first();
  if ((await innerInput.count()) > 0) {
    await innerInput.click();
    await innerInput.fill(String(value));
    await innerInput.dispatchEvent('input');
    await innerInput.dispatchEvent('change');
  } else {
    await host.click();
    await host.fill(String(value));
  }
}

async function clickIcButton(root, selector) {
  const host = root.locator(selector).first();
  await host.waitFor({ state: 'visible', timeout: 15000 });
  const innerBtn = host.locator('button').first();
  if ((await innerBtn.count()) > 0) {
    await innerBtn.click();
  } else {
    await host.click();
  }
}

async function waitForIcDialogOpen(root, selector, timeout = 15000) {
  await root.locator(`${selector}[open]`).waitFor({ state: 'attached', timeout });
}

async function confirmIcDialog(root, selector, timeout = 15000) {
  await waitForIcDialogOpen(root, selector, timeout);
  const confirmHost = root
    .locator(`${selector}[open] [data-ic-confirmation-owned="confirm"]`)
    .first();
  await confirmHost.waitFor({ state: 'visible', timeout });
  const innerBtn = confirmHost.locator('button').first();
  if ((await innerBtn.count()) > 0) {
    await innerBtn.click();
  } else {
    await confirmHost.click();
  }
}

async function loginViaUi(page, baseUrl, username, password) {
  await page.goto(`${baseUrl}/login`, { waitUntil: 'domcontentloaded' });
  await page.locator('#login-form').waitFor({ state: 'visible', timeout: 15000 });
  await fillIcInput(page, '#username', username);
  await fillIcInput(page, '#password', password);
  await clickIcButton(page, '#login-submit');
  await page.waitForFunction(
    () => location.pathname === '/' && Boolean(document.querySelector('#frame-canvas')),
    null,
    { timeout: 20000 }
  );
  await page.locator('#account-trigger-name').waitFor({ state: 'visible', timeout: 15000 });
}

async function waitForSmartCanvasReady(frameOrPage) {
  await frameOrPage.waitForFunction(
    () =>
      document.documentElement.dataset.canvasOpeningPhase === 'ready' &&
      Boolean(window.SmartCanvasModules?.canvasPersistence?.online?.()),
    null,
    { timeout: 25000 }
  );
}

async function waitForCanvasSynced(frameOrPage) {
  await frameOrPage.evaluate(async () => {
    const persistence = window.SmartCanvasModules?.canvasPersistence;
    if (!persistence) throw new Error('canvasPersistence unavailable');
    persistence.schedule?.();
    await persistence.save?.();
    await persistence.synced?.();
  });
}

function makeTestPngBuffer(width = 128, height = 96, rgb = [64, 148, 224]) {
  const [r, g, b] = rgb;
  const row = Buffer.alloc(1 + width * 3);
  row[0] = 0;
  for (let x = 0; x < width; x += 1) {
    row[1 + x * 3] = r;
    row[2 + x * 3] = g;
    row[3 + x * 3] = b;
  }
  const raw = Buffer.concat(Array.from({ length: height }, () => row));

  const crc32Table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crc32Table[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) {
      c = crc32Table[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const typeBuf = Buffer.from(type, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function defaultArtifactsDir() {
  if (process.env.REROLL_E2E_ARTIFACTS_DIR) {
    return path.resolve(process.env.REROLL_E2E_ARTIFACTS_DIR);
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return path.join(os.tmpdir(), 'reroll-e2e-artifacts', stamp);
}

module.exports = {
  ROOT,
  assert,
  launchBrowser,
  startLiveApp,
  stopLiveApp,
  attachDiagnostics,
  captureEvidence,
  fillIcInput,
  clickIcButton,
  waitForIcDialogOpen,
  confirmIcDialog,
  loginViaUi,
  waitForSmartCanvasReady,
  waitForCanvasSynced,
  makeTestPngBuffer,
  defaultArtifactsDir,
};
