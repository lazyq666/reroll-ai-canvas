'use strict';

const {
  assert,
  startLiveApp,
  stopLiveApp,
  attachDiagnostics,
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
  page.setDefaultTimeout(20000);
  const diag = attachDiagnostics(page, 'canvas-authoring');
  registerPage(page, 'canvas-authoring', diag, app);

  await loginViaUi(page, app.baseUrl, app.admin_username, app.admin_password);
  const canvasId = await createCanvasViaSession(page, 'Authoring E2E Canvas');

  await page.goto(`${app.baseUrl}/static/smart-canvas.html?id=${encodeURIComponent(canvasId)}`, {
    waitUntil: 'domcontentloaded',
  });
  await waitForSmartCanvasReady(page);

  // 1. Open right-click create menu on empty canvas and create a Prompt node
  const shellBox = await page.locator('#shell').boundingBox();
  await page.mouse.click(shellBox.x + shellBox.width * 0.4, shellBox.y + shellBox.height * 0.4, {
    button: 'right',
  });
  await page.locator('#createMenu').waitFor({ state: 'visible', timeout: 10000 });
  await page.locator('#createMenu ic-menu-item[value="prompt"]').click();

  const promptNode = page.locator('#world .image-node.prompt-smart-node').first();
  await promptNode.waitFor({ state: 'visible', timeout: 15000 });

  // Double-click prompt editor to enter editing mode and type real text
  const promptTextEl = promptNode.locator('.prompt-node-text').first();
  await promptTextEl.dblclick();
  const editablePrompt = page.locator('.prompt-node-text[contenteditable="true"]').first();
  await editablePrompt.waitFor({ state: 'visible', timeout: 10000 });
  await editablePrompt.click();
  await page.keyboard.type('Isometric moonlight workshop with warm lantern glow');
  // Click blank canvas area to commit prompt text
  await page.mouse.click(shellBox.x + 120, shellBox.y + 120);

  await page.waitForFunction(
    () =>
      [...document.querySelectorAll('#world .prompt-node-text')].some((el) =>
        (el.textContent || '').includes('Isometric moonlight workshop')
      ),
    null,
    { timeout: 10000 }
  );

  // 2. Upload a real PNG image via the real #fileInput -> POST /api/ai/upload
  const pngBytes = makeTestPngBuffer(160, 120, [52, 132, 218]);
  const nativeFileInput = page.locator('#fileInput input[type="file"]');
  await nativeFileInput.setInputFiles({
    name: 'workshop-ref.png',
    mimeType: 'image/png',
    buffer: pngBytes,
  });

  await page.waitForFunction(
    () => {
      const imgs = [...document.querySelectorAll('#world .image-node:not(.prompt-smart-node) img')];
      return imgs.some((img) => img.complete && img.naturalWidth > 0);
    },
    null,
    { timeout: 20000 }
  );
  // Commit prompt + image as an earlier checkpoint so creating the frame is its own atomic undo step
  await waitForCanvasSynced(page);

  // 3. Create a Frame (分区) via context menu
  // The upload now reserves space to the right of the prompt, leaving the upper canvas open.
  const framePoint = {x:shellBox.x + shellBox.width * 0.65,y:shellBox.y + shellBox.height * 0.18};
  assert.ok(await page.evaluate(({x,y}) => !document.elementFromPoint(x,y)?.closest('.image-node'),framePoint));
  await page.mouse.click(framePoint.x, framePoint.y, {
    button: 'right',
  });
  await page.locator('#createMenu').waitFor({ state: 'visible', timeout: 10000 });
  await page.locator('#createMenu ic-menu-item[value="frame"]').click();

  // Commit the auto-started frame title edit with Enter, then click blank space to return focus to canvas
  await page.locator('#world .smart-frame-node').first().waitFor({ state: 'visible', timeout: 10000 });
  await page.keyboard.press('Enter');
  await page.mouse.click(shellBox.x + shellBox.width * 0.15, shellBox.y + shellBox.height * 0.15);

  // Ensure the frame creation is committed to the realtime server so the accepted undo stack has it
  await waitForCanvasSynced(page);

  const countBeforeUndo = await page.locator('#world .image-node').count();
  assert.ok(countBeforeUndo >= 3, `Expected at least 3 nodes (prompt, image, frame), got ${countBeforeUndo}`);
  await milestone('01-nodes-created');

  // 4. Exercise Undo & Redo via real keyboard shortcuts
  const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
  await page.locator('#shell').focus();
  await page.keyboard.press(`${modifier}+z`);
  await page.waitForFunction(
    (expected) => document.querySelectorAll('#world .image-node').length === expected,
    countBeforeUndo - 1,
    { timeout: 10000 }
  );
  await waitForCanvasSynced(page);

  await page.keyboard.press(`${modifier}+Shift+z`);
  await page.waitForFunction(
    (expected) => document.querySelectorAll('#world .image-node').length === expected,
    countBeforeUndo,
    { timeout: 10000 }
  );

  // 5. Persist to SQLite and verify everything survives a full browser reload
  await waitForCanvasSynced(page);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await waitForSmartCanvasReady(page);

  const persisted = await page.evaluate(() => ({
    count: document.querySelectorAll('#world .image-node').length,
    hasPrompt: [...document.querySelectorAll('#world .prompt-node-text')].some((el) =>
      (el.textContent || '').includes('Isometric moonlight workshop')
    ),
    hasFrame: document.querySelectorAll('#world .smart-frame-node').length > 0,
    loadedImages: [...document.querySelectorAll('#world .image-node:not(.prompt-smart-node) img')].filter(
      (img) => img.complete && img.naturalWidth > 0
    ).length,
  }));
  assert.equal(persisted.count, countBeforeUndo, 'Node count must persist across reload');
  assert.equal(persisted.hasPrompt, true, 'Prompt text must persist across reload');
  assert.equal(persisted.hasFrame, true, 'Frame node must persist across reload');
  assert.ok(persisted.loadedImages >= 1, 'Uploaded image must load cleanly after reload');
  await milestone('02-persisted-after-reload');

  assert.equal(diag.pageErrors.length, 0, `Page errors: ${diag.pageErrors.join('; ')}`);
}

module.exports = {
  id: 'canvas-authoring-persistence',
  title: '智能画布核心创作（提示词/上传图片/分区/撤销重做/刷新持久化）',
  run,
};
