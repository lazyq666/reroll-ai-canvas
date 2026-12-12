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
  const diag = attachDiagnostics(page, 'canvas-tools-annotations');
  registerPage(page, 'canvas-tools-annotations', diag, app);

  await loginViaUi(page, app.baseUrl, app.admin_username, app.admin_password);
  const canvasId = await createCanvasViaSession(page, 'Tools & Annotations E2E');

  await page.goto(`${app.baseUrl}/static/smart-canvas.html?id=${encodeURIComponent(canvasId)}`, {
    waitUntil: 'domcontentloaded',
  });
  await waitForSmartCanvasReady(page);

  const shellBox = await page.locator('#shell').boundingBox();
  assert.ok(shellBox && shellBox.width > 400, 'Canvas shell bounding box unavailable');

  // 1. Hand tool pan + wheel zoom + Reset View back to 100%
  const initialWorldTransform = await page.locator('#world').evaluate((el) => getComputedStyle(el).transform);
  await clickIcButton(page, '#smartHandTool');
  await page.locator('#smartHandTool[pressed]').waitFor({ state: 'attached', timeout: 5000 });

  const cx = shellBox.x + shellBox.width * 0.7;
  const cy = shellBox.y + shellBox.height * 0.5;
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx + 140, cy + 90, { steps: 6 });
  await page.mouse.up();

  const pannedWorldTransform = await page.locator('#world').evaluate((el) => getComputedStyle(el).transform);
  assert.notEqual(pannedWorldTransform, initialWorldTransform, 'Hand tool drag should pan #world transform');

  // Zoom the canvas with a modified wheel gesture.
  await page.mouse.move(cx, cy);
  const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
  await page.keyboard.down(modifier);
  await page.mouse.wheel(0, -240);
  await page.keyboard.up(modifier);
  await page.waitForTimeout(200);
  await clickIcButton(page, '#smartResetView');
  await page.waitForFunction(
    (beforeTransform) => {
      const now = getComputedStyle(document.getElementById('world')).transform;
      return now !== beforeTransform;
    },
    pannedWorldTransform,
    { timeout: 10000 }
  );

  // 2. Brush tool: draw a freehand stroke -> renders .smart-brush-mark SVG
  await clickIcButton(page, '#smartBrushTool');
  await page.locator('#smartBrushTool[pressed]').waitFor({ state: 'attached', timeout: 5000 });
  const bx = shellBox.x + shellBox.width * 0.28;
  const by = shellBox.y + shellBox.height * 0.32;
  await page.mouse.move(bx, by);
  await page.mouse.down();
  await page.mouse.move(bx + 110, by + 35, { steps: 6 });
  await page.mouse.move(bx + 170, by - 15, { steps: 6 });
  await page.mouse.up();

  await page.locator('#world .smart-brush-mark path.smart-brush-stroke').first().waitFor({
    state: 'visible',
    timeout: 10000,
  });
  await waitForCanvasSynced(page);

  // 3. Text annotation tool: pick Large size, place text annotation, type & commit
  await clickIcButton(page, '#smartTextTool');
  await page.locator('#smartTextTool[pressed]').waitFor({ state: 'attached', timeout: 5000 });
  const largeBtn = page.locator('#smartTextOptions [data-smart-text-size="large"]');
  if (await largeBtn.isVisible().catch(() => false)) {
    await largeBtn.click();
  }
  await page.mouse.click(shellBox.x + shellBox.width * 0.56, shellBox.y + shellBox.height * 0.3);
  const textEditor = page.locator('#world .smart-canvas-text[contenteditable="true"]').first();
  await textEditor.waitFor({ state: 'visible', timeout: 10000 });
  await page.keyboard.type('Key visual art direction note');
  await page.keyboard.press('Escape');

  await page.waitForFunction(
    () =>
      [...document.querySelectorAll('#world .smart-canvas-text')].some((el) =>
        (el.textContent || '').includes('Key visual art direction note')
      ),
    null,
    { timeout: 10000 }
  );
  await waitForCanvasSynced(page);
  await milestone('01-brush-and-text-created');

  // 4. Pointer tool + Prompt node move, Duplicate (Cmd/Ctrl+D), Copy/Paste (Cmd/Ctrl+C/V), Delete & Undo
  await clickIcButton(page, '#smartPointerTool');
  await page.mouse.click(shellBox.x + shellBox.width * 0.42, shellBox.y + shellBox.height * 0.58, {
    button: 'right',
  });
  await page.locator('#createMenu').waitFor({ state: 'visible', timeout: 10000 });
  await page.locator('#createMenu ic-menu-item[value="prompt"]').click();

  const promptNode = page.locator('#world .image-node.prompt-smart-node').first();
  await promptNode.waitFor({ state: 'visible', timeout: 10000 });
  const promptId = await promptNode.getAttribute('data-id');
  assert.ok(promptId, 'Created prompt node must have data-id');

  // Drag move the prompt node by its header/body
  const beforeMoveBox = await promptNode.boundingBox();
  assert.ok(beforeMoveBox, 'Prompt node bounding box missing');
  const dragStartX = beforeMoveBox.x + Math.min(40, beforeMoveBox.width * 0.25);
  const dragStartY = beforeMoveBox.y + 16;
  await page.mouse.move(dragStartX, dragStartY);
  await page.mouse.down();
  await page.mouse.move(dragStartX + 120, dragStartY + 55, { steps: 8 });
  await page.mouse.up();

  await page.waitForFunction(
    ({ id, oldLeft }) => {
      const el = document.querySelector(`#world .image-node[data-id="${CSS.escape(id)}"]`);
      if (!el) return false;
      return Math.abs(el.getBoundingClientRect().left - oldLeft) > 30;
    },
    { id: promptId, oldLeft: beforeMoveBox.x },
    { timeout: 10000 }
  );
  await waitForCanvasSynced(page);

  // Duplicate via Cmd/Ctrl+D
  const countBeforeDup = await page.locator('#world .image-node.prompt-smart-node').count();
  await page.keyboard.press(`${modifier}+d`);
  await page.waitForFunction(
    (expected) => document.querySelectorAll('#world .image-node.prompt-smart-node').length === expected,
    countBeforeDup + 1,
    { timeout: 10000 }
  );
  await waitForCanvasSynced(page);

  // Copy & Paste via Cmd/Ctrl+C -> Cmd/Ctrl+V
  await page.keyboard.press(`${modifier}+c`);
  await page.waitForTimeout(150);
  await page.keyboard.press(`${modifier}+v`);
  await page.waitForFunction(
    (expected) => document.querySelectorAll('#world .image-node.prompt-smart-node').length === expected,
    countBeforeDup + 2,
    { timeout: 10000 }
  );
  await waitForCanvasSynced(page);

  // Delete selected pasted node -> Undo restores it
  const totalBeforeDelete = await page.locator('#world .image-node.prompt-smart-node').count();
  await page.keyboard.press('Delete');
  await page.waitForFunction(
    (expected) => document.querySelectorAll('#world .image-node.prompt-smart-node').length === expected,
    totalBeforeDelete - 1,
    { timeout: 10000 }
  );
  await waitForCanvasSynced(page);

  await page.keyboard.press(`${modifier}+z`);
  await page.waitForFunction(
    (expected) => document.querySelectorAll('#world .image-node.prompt-smart-node').length === expected,
    totalBeforeDelete,
    { timeout: 10000 }
  );
  await waitForCanvasSynced(page);
  await milestone('02-node-manipulation-complete');

  // 5. Reload and confirm brush stroke, text annotation, and prompt copies persist in SQLite
  await page.reload({ waitUntil: 'domcontentloaded' });
  await waitForSmartCanvasReady(page);
  await page.locator('#world .smart-brush-mark path.smart-brush-stroke').first().waitFor({
    state: 'visible',
    timeout: 15000,
  });
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll('#world .smart-canvas-text')].some((el) =>
        (el.textContent || '').includes('Key visual art direction note')
      ),
    null,
    { timeout: 15000 }
  );
  const persistedPrompts = await page.locator('#world .image-node.prompt-smart-node').count();
  assert.equal(persistedPrompts, totalBeforeDelete, `Expected ${totalBeforeDelete} prompt nodes after reload, got ${persistedPrompts}`);

  assert.equal(diag.pageErrors.length, 0, `Page errors: ${diag.pageErrors.join('; ')}`);
}

module.exports = {
  id: 'canvas-tools-annotations',
  title: '画布工具与基础操作（抓手/缩放重置/画笔/文字标注/拖拽/复制粘贴/删除撤销）',
  run,
};
