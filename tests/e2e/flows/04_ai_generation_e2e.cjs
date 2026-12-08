'use strict';

const {
  assert,
  startLiveApp,
  stopLiveApp,
  attachDiagnostics,
  clickIcButton,
  loginViaUi,
  waitForSmartCanvasReady,
  waitForCanvasSynced,
} = require('../helpers.cjs');

async function createCanvasViaSession(page, title) {
  return page.evaluate(async (canvasTitle) => {
    const res = await fetch('/api/canvases', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: canvasTitle, kind: 'smart', project: 'default' }),
    });
    if (!res.ok) throw new Error(`POST /api/canvases failed: ${res.status}`);
    const data = await res.json();
    return data.canvas?.id || data.id;
  }, title);
}

async function run({ browser, registerPage, milestone, addCleanup }) {
  const app = await startLiveApp({ mode: 'seeded' });
  addCleanup(() => stopLiveApp(app));
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  addCleanup(() => context.close());

  const page = await context.newPage();
  page.setDefaultTimeout(25000);
  const diag = attachDiagnostics(page, 'ai-generation');
  registerPage(page, 'ai-generation', diag, app);

  await loginViaUi(page, app.baseUrl, app.admin_username, app.admin_password);
  const canvasId = await createCanvasViaSession(page, 'AI Generation E2E');

  await page.goto(`${app.baseUrl}/static/smart-canvas.html?id=${encodeURIComponent(canvasId)}`, {
    waitUntil: 'domcontentloaded',
  });
  await waitForSmartCanvasReady(page);

  // 1. Create a generation node via the real context menu ("生成图片/视频")
  const shellBox = await page.locator('#shell').boundingBox();
  await page.mouse.click(shellBox.x + shellBox.width * 0.45, shellBox.y + shellBox.height * 0.4, {
    button: 'right',
  });
  await page.locator('#createMenu').waitFor({ state: 'visible', timeout: 10000 });
  await page.locator('#createMenu ic-menu-item[value="generate"]').click();

  // 2. Composer appears for the selected generation node: type a real prompt and click Run
  const promptComposer = page.locator('#promptInput');
  await promptComposer.waitFor({ state: 'visible', timeout: 15000 });
  await promptComposer.click();
  const testPrompt = 'Golden hour paper lantern floating above a quiet canal';
  await page.keyboard.type(testPrompt);

  const taskRequestPromise = page.waitForResponse(
    (res) => res.url().includes('/api/canvas-image-tasks') && res.request().method() === 'POST',
    { timeout: 20000 }
  );
  await clickIcButton(page, '#runBtn');
  const taskRes = await taskRequestPromise;
  assert.equal(taskRes.status(), 200, `Expected 200 from /api/canvas-image-tasks, got ${taskRes.status()}`);
  const taskPayload = await taskRes.json();
  assert.ok(taskPayload.task_id, 'Backend must return a task_id');

  // Wait for backend task itself to reach a terminal state so any backend failure surfaces clearly
  const terminalTask = await page.evaluate(async (taskId) => {
    const deadline = Date.now() + 25000;
    let last = null;
    while (Date.now() < deadline) {
      const res = await fetch(`/api/canvas-image-tasks/${encodeURIComponent(taskId)}`, { credentials: 'same-origin' });
      last = await res.json().catch(() => ({ status: `http_${res.status}` }));
      if (['succeeded', 'failed', 'cancelled', 'discarded'].includes(last?.status)) return last;
      await new Promise((r) => setTimeout(r, 250));
    }
    return last;
  }, taskPayload.task_id);
  assert.equal(
    terminalTask?.status,
    'succeeded',
    `Backend canvas-image-task did not succeed: ${JSON.stringify(terminalTask)}`
  );

  // 3. Wait for the real backend task to finish, save the PNG, and render it in the canvas node
  await page.waitForFunction(
    () => {
      const imgs = [...document.querySelectorAll('#world .image-node img')];
      return imgs.some((img) => img.complete && img.naturalWidth > 0 && Boolean(img.getAttribute('src')));
    },
    null,
    { timeout: 30000 }
  );
  await milestone('01-image-generated');

  // 4. Verify the deterministic local stub provider actually received the prompt from the backend
  const stubRes = await fetch(`${app.stubUrl}/__requests`);
  assert.equal(stubRes.ok, true);
  const stubData = await stubRes.json();
  const imageCalls = (stubData.requests || []).filter((r) => r.path.includes('/images/'));
  assert.ok(imageCalls.length >= 1, 'Expected at least 1 upstream image generation call');
  assert.ok(
    imageCalls.some((r) => String(r.body?.prompt || '').includes('Golden hour paper lantern')),
    `Expected stub provider to receive prompt, got: ${JSON.stringify(imageCalls)}`
  );

  // 5. Persist and reload to verify generated output survives reload from SQLite + workspace media storage
  await waitForCanvasSynced(page);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await waitForSmartCanvasReady(page);
  await page.waitForFunction(
    () => {
      const imgs = [...document.querySelectorAll('#world .image-node img')];
      return imgs.some((img) => img.complete && img.naturalWidth > 0);
    },
    null,
    { timeout: 20000 }
  );
  await milestone('02-generated-persisted');

  assert.equal(diag.pageErrors.length, 0, `Page errors: ${diag.pageErrors.join('; ')}`);
}

module.exports = {
  id: 'ai-generation-e2e',
  title: 'AI 生图全链路（画布输入提示词 → 后端任务队列 → 模拟供应商出图 → 渲染与持久化）',
  run,
};
