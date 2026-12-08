'use strict';

const {
  assert,
  startLiveApp,
  stopLiveApp,
  attachDiagnostics,
  clickIcButton,
  waitForIcDialogOpen,
  loginViaUi,
  waitForSmartCanvasReady,
  waitForCanvasSynced,
  makeTestPngBuffer,
} = require('../helpers.cjs');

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

async function run({ browser, registerPage, milestone, addCleanup }) {
  const app = await startLiveApp({ mode: 'seeded' });
  addCleanup(() => stopLiveApp(app));
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  addCleanup(() => context.close());

  const page = await context.newPage();
  page.setDefaultTimeout(25000);
  const diag = attachDiagnostics(page, 'canvas-workflows');
  registerPage(page, 'canvas-workflows', diag, app);

  await loginViaUi(page, app.baseUrl, app.admin_username, app.admin_password);
  const canvasId = await createCanvasViaSession(page, 'Workflows & Connections E2E');

  // Seed one prompt template so the Reverse Prompt dialog has a selectable group & template
  await page.evaluate(async () => {
    const libsRes = await fetch('/api/prompt-libraries', { credentials: 'same-origin' });
    const libsData = await libsRes.json();
    let libraryId = libsData?.library?.libraries?.[0]?.id || libsData?.library?.active_library_id || '';
    if (!libraryId) {
      const createLib = await fetch('/api/prompt-libraries', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'E2E Reverse Prompts' }),
      });
      const created = await createLib.json();
      libraryId = created?.prompt_library?.id || '';
    }
    const itemRes = await fetch('/api/prompt-libraries/items', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        library_id: libraryId,
        name: 'Studio Reverse Analysis',
        category: 'Reverse',
        positive: 'Analyze composition, lighting, colors, and style of this image.',
      }),
    });
    if (!itemRes.ok) throw new Error(`Seed reverse prompt template failed: ${itemRes.status}`);
  });

  await page.goto(`${app.baseUrl}/static/smart-canvas.html?id=${encodeURIComponent(canvasId)}`, {
    waitUntil: 'domcontentloaded',
  });
  await waitForSmartCanvasReady(page);

  const shellBox = await page.locator('#shell').boundingBox();

  // 1. Create structural workflow nodes via context menu: Group, Splitter, Loop
  const openCreateMenuAndPick = async (rx, ry, value) => {
    await page.mouse.click(shellBox.x + shellBox.width * rx, shellBox.y + shellBox.height * ry, {
      button: 'right',
    });
    await page.locator('#createMenu').waitFor({ state: 'visible', timeout: 10000 });
    await page.locator(`#createMenu ic-menu-item[value="${value}"]`).click();
  };

  await openCreateMenuAndPick(0.22, 0.28, 'group');
  await page.locator('#world .smart-group-card').first().waitFor({ state: 'visible', timeout: 10000 });

  await openCreateMenuAndPick(0.45, 0.28, 'splitter');
  await page.locator('#world .splitter-node-card').first().waitFor({ state: 'visible', timeout: 10000 });

  await openCreateMenuAndPick(0.68, 0.28, 'loop');
  await page.locator('#world .loop-smart-card').first().waitFor({ state: 'visible', timeout: 10000 });
  await waitForCanvasSynced(page);
  await milestone('01-structural-nodes-created');

  // 2. Upload a real PNG reference image onto canvas
  const pngBytes = makeTestPngBuffer(160, 120, [216, 124, 62]);
  await page.locator('#fileInput input[type="file"]').setInputFiles({
    name: 'workflow-source.png',
    mimeType: 'image/png',
    buffer: pngBytes,
  });
  await page.waitForFunction(
    () => {
      const imgs = [...document.querySelectorAll('#world .image-node img')];
      return imgs.some((img) => img.complete && img.naturalWidth > 0);
    },
    null,
    { timeout: 20000 }
  );
  await waitForCanvasSynced(page);

  const sourceNode = page.locator('#world .image-node:has(img)').first();
  const sourceNodeId = await sourceNode.getAttribute('data-id');
  assert.ok(sourceNodeId, 'Uploaded image node data-id missing');

  // Fit all nodes neatly inside viewport so floating toolbar is fully on-screen
  await clickIcButton(page, '#smartResetView');
  await page.waitForTimeout(250);

  // 3. Select the uploaded image node -> trigger Reverse Prompt via floating toolbar action
  await sourceNode.click();
  const reverseBtn = page
    .locator(`#smartNodeFloatingPortal [data-smart-node-action="reverse-prompt"][data-node-id="${sourceNodeId}"]`)
    .first();
  await reverseBtn.waitFor({ state: 'visible', timeout: 10000 });
  await reverseBtn.evaluate((el) => (el.querySelector('button') || el).click());

  const aiDialog = page.locator('ic-ai-processor-dialog[open]');
  await aiDialog.waitFor({ state: 'attached', timeout: 15000 });
  // Select the seeded prompt group and template inside the Reverse Prompt dialog
  await page.evaluate(() => {
    const dialog = document.querySelector('ic-ai-processor-dialog[open]');
    if (!dialog) throw new Error('ic-ai-processor-dialog not open');
    const groupSelect = dialog.querySelector('ic-select[name="ai-processor-group"]');
    const firstOption = groupSelect?.querySelector('option[value]:not([value=""])');
    if (firstOption) {
      dialog.selectGroup(firstOption.getAttribute('value'));
    }
    const firstTemplate = dialog.querySelector('[data-template-id]');
    if (firstTemplate) {
      dialog.selectTemplate(firstTemplate.getAttribute('data-template-id'));
    }
  });
  const dialogConfirm = aiDialog.locator('[data-ic-ai-processor-owned="confirm"]').first();
  await dialogConfirm.waitFor({ state: 'visible', timeout: 10000 });
  await page.waitForFunction(
    () => {
      const btn = document.querySelector('ic-ai-processor-dialog[open] [data-ic-ai-processor-owned="confirm"]');
      return Boolean(btn && !btn.disabled && !btn.hasAttribute('disabled'));
    },
    null,
    { timeout: 10000 }
  );
  await dialogConfirm.locator('button').first().click().catch(() => dialogConfirm.click());

  // Reverse prompt runs /api/canvas-llm-tasks -> mock /v1/chat/completions -> creates/fills prompt node
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll('#world .prompt-node-text')].some((el) =>
        (el.textContent || '').includes('E2E reversed prompt')
      ),
    null,
    { timeout: 25000 }
  );
  await waitForCanvasSynced(page);
  await milestone('02-reverse-prompt-completed');

  // 4. Reference-generate (Image-to-Image) from the source image node -> creates connected generation node
  await clickIcButton(page, '#smartResetView');
  await page.waitForTimeout(250);
  await sourceNode.click();
  const genFromRefBtn = page
    .locator(`#smartNodeFloatingPortal [data-smart-node-action="generate-image"][data-node-id="${sourceNodeId}"]`)
    .first();
  await genFromRefBtn.waitFor({ state: 'visible', timeout: 10000 });
  await genFromRefBtn.evaluate((el) => (el.querySelector('button') || el).click());

  // Verify connection line exists between source image and new generation node
  await page.waitForFunction(
    () => document.querySelectorAll('#world [data-conn-index]').length >= 1,
    null,
    { timeout: 15000 }
  );

  // 5. Type prompt in composer, run Prompt Optimize (#promptOptimizeBtn), then run Image-to-Image generation
  const promptComposer = page.locator('#promptInput');
  await promptComposer.waitFor({ state: 'visible', timeout: 15000 });
  await promptComposer.click();
  // Verify '@' mention picker opens when referencing canvas media, then dismiss it cleanly
  await page.keyboard.type('@');
  await page.locator('#mentionPicker[open]').waitFor({ state: 'attached', timeout: 10000 });
  await page.keyboard.press('Escape');
  await page.keyboard.press('Backspace');
  await page.keyboard.type('ceramic lantern studio scene');

  const optimizeBtn = page.locator('#promptOptimizeBtn');
  await page.waitForFunction(
    () => {
      const btn = document.getElementById('promptOptimizeBtn');
      return Boolean(btn && !btn.disabled && !btn.hasAttribute('disabled'));
    },
    null,
    { timeout: 10000 }
  );
  await clickIcButton(page, '#promptOptimizeBtn');
  await page.waitForFunction(
    () => (document.getElementById('promptInput')?.textContent || '').includes('Refined cinematic studio scene'),
    null,
    { timeout: 20000 }
  );

  // Run image-to-image generation using the connected reference image
  const imgCountBeforeRun = await page.locator('#world .image-node img').count();
  const taskResPromise = page.waitForResponse(
    (res) => res.url().includes('/api/canvas-image-tasks') && res.request().method() === 'POST',
    { timeout: 20000 }
  );
  await clickIcButton(page, '#runBtn');
  const taskRes = await taskResPromise;
  assert.equal(taskRes.status(), 200, `Expected 200 from /api/canvas-image-tasks, got ${taskRes.status()}`);

  await page.waitForFunction(
    (minCount) => {
      const imgs = [...document.querySelectorAll('#world .image-node img')];
      return imgs.length > minCount && imgs.every((img) => img.complete && img.naturalWidth > 0);
    },
    imgCountBeforeRun,
    { timeout: 30000 }
  );
  await waitForCanvasSynced(page);
  await milestone('03-img2img-and-optimize-complete');

  // Confirm mock provider received both chat completions (reverse + optimize) and image edit/gen with reference
  const stubRes = await fetch(`${app.stubUrl}/__requests`);
  const stubData = await stubRes.json();
  const chatCalls = (stubData.requests || []).filter((r) => r.path.includes('/chat/completions'));
  const imgCalls = (stubData.requests || []).filter((r) => r.path.includes('/images/'));
  assert.ok(chatCalls.length >= 2, `Expected >= 2 chat calls (reverse + optimize), got ${chatCalls.length}`);
  assert.ok(imgCalls.length >= 1, `Expected >= 1 image edit/gen call, got ${imgCalls.length}`);

  // 6. Reload and confirm connections, group, splitter, loop, and generated outputs persist
  await page.reload({ waitUntil: 'domcontentloaded' });
  await waitForSmartCanvasReady(page);
  await page.locator('#world .smart-group-card').first().waitFor({ state: 'visible', timeout: 15000 });
  await page.locator('#world .splitter-node-card').first().waitFor({ state: 'visible', timeout: 15000 });
  await page.locator('#world .loop-smart-card').first().waitFor({ state: 'visible', timeout: 15000 });
  const persistedConns = await page.locator('#world [data-conn-index]').count();
  assert.ok(persistedConns >= 1, `Expected persisted connections >= 1, got ${persistedConns}`);

  assert.equal(diag.pageErrors.length, 0, `Page errors: ${diag.pageErrors.join('; ')}`);
}

module.exports = {
  id: 'canvas-workflows-connections',
  title: '节点编排与 AI 工作流（编组/分隔符/循环节点/反推提示词/优化提示词/连线图生图）',
  run,
};
