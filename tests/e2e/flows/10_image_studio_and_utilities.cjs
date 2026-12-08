'use strict';

const fs = require('node:fs');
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
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    acceptDownloads: true,
  });
  addCleanup(() => context.close());

  const page = await context.newPage();
  page.setDefaultTimeout(25000);
  const diag = attachDiagnostics(page, 'image-studio-utilities');
  registerPage(page, 'image-studio-utilities', diag, app);

  await loginViaUi(page, app.baseUrl, app.admin_username, app.admin_password);
  const canvasId = await createCanvasViaSession(page, 'Image Studio & Utilities E2E');

  await page.goto(`${app.baseUrl}/static/smart-canvas.html?id=${encodeURIComponent(canvasId)}`, {
    waitUntil: 'domcontentloaded',
  });
  await waitForSmartCanvasReady(page);

  // 1. Upload a 240x240 PNG image onto the canvas
  const pngBytes = makeTestPngBuffer(240, 240, [86, 168, 124]);
  await page.locator('#fileInput input[type="file"]').setInputFiles({
    name: 'studio-source.png',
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

  // 2. Open Image Studio by double-clicking the uploaded image -> Preview mode -> Crop -> Apply
  const firstImgNode = page.locator('#world .image-node:has(img)').first();
  await firstImgNode.locator('img').first().dblclick();
  await waitForIcDialogOpen(page, '#imageEditModal', 15000);
  await page.waitForFunction(
    () => {
      const img = document.getElementById('previewCurrentImage');
      return Boolean(img && img.complete && img.naturalWidth > 0);
    },
    null,
    { timeout: 15000 }
  );
  await milestone('01-image-studio-preview');

  // Switch through Crop, Mask, Brush, Resize modes and apply Crop
  const switchEditMode = async (mode) => {
    const btn = page.locator(`#imageEditModeToolbar [data-image-edit-mode="${mode}"]`).first();
    await btn.waitFor({ state: 'visible', timeout: 10000 });
    await btn.click();
  };

  await switchEditMode('mask');
  await page.locator('#cropCanvas.mask-mode').waitFor({ state: 'attached', timeout: 5000 }).catch(() => {});
  await switchEditMode('brush');
  await switchEditMode('resize');
  await switchEditMode('crop');
  await page.locator('#imageEditApplyBtn').waitFor({ state: 'visible', timeout: 10000 });

  const countBeforeCrop = await page.locator('#world .image-node:has(img)').count();
  await clickIcButton(page, '#imageEditApplyBtn');
  await page.waitForFunction(
    () => !document.getElementById('imageEditModal')?.hasAttribute('open'),
    null,
    { timeout: 15000 }
  );
  await page.waitForFunction(
    (before) => document.querySelectorAll('#world .image-node:has(img)').length >= before,
    countBeforeCrop,
    { timeout: 15000 }
  );
  await waitForCanvasSynced(page);

  // 3. Re-open Image Studio -> Grid Split (宫格切分) -> Apply -> verify split output node(s) created
  const imgNodesBeforeSplit = await page.locator('#world .image-node:has(img)').count();
  await page.locator('#world .image-node:has(img) img').first().dblclick();
  await waitForIcDialogOpen(page, '#imageEditModal', 15000);
  await switchEditMode('grid');
  await page.locator('#imageEditApplyBtn').waitFor({ state: 'visible', timeout: 10000 });
  await clickIcButton(page, '#imageEditApplyBtn');
  await page.waitForFunction(
    () => !document.getElementById('imageEditModal')?.hasAttribute('open'),
    null,
    { timeout: 15000 }
  );
  await page.waitForFunction(
    (before) => document.querySelectorAll('#world .image-node:has(img)').length > before,
    imgNodesBeforeSplit,
    { timeout: 20000 }
  );
  await waitForCanvasSynced(page);
  await milestone('02-grid-split-created');

  // 4. Open Canvas Generation Logs dialog (#smartLogToggle -> #smartLogModal)
  await clickIcButton(page, '#smartLogToggle');
  await waitForIcDialogOpen(page, '#smartLogModal', 15000);
  await page.evaluate(() => document.getElementById('smartLogModal')?.hide?.('e2e'));
  await page.waitForFunction(
    () => !document.getElementById('smartLogModal')?.hasAttribute('open'),
    null,
    { timeout: 10000 }
  );

  // 5. Open Canvas Settings panel (#smartSettingsToggle -> #smartSettingsPanel) and toggle Image Performance
  await clickIcButton(page, '#smartSettingsToggle');
  await page.locator('#smartSettingsPanel.open').waitFor({ state: 'visible', timeout: 10000 });
  const perfInitial = await page.evaluate(() => Boolean(document.getElementById('smartImagePerformanceToggle')?.checked));
  await page.locator('#smartImagePerformanceToggle').click();
  await page.waitForFunction(
    (expected) => Boolean(document.getElementById('smartImagePerformanceToggle')?.checked) === expected,
    !perfInitial,
    { timeout: 10000 }
  );
  await milestone('03-settings-and-logs-verified');

  // 6. Export Canvas JSON from Canvas List card menu and validate downloaded JSON matches canvas title & nodes
  await page.goto(`${app.baseUrl}/static/canvas-list.html`, { waitUntil: 'domcontentloaded' });
  const card = page.locator('.ws-card').filter({ hasText: 'Image Studio & Utilities E2E' }).first();
  await card.waitFor({ state: 'visible', timeout: 15000 });
  await card.hover();
  const menuBtn = card.locator('.ws-card-menu').first();
  await menuBtn.waitFor({ state: 'visible', timeout: 10000 });
  await menuBtn.locator('button').first().click().catch(() => menuBtn.click());

  const exportMenuItem = page.locator('.ws-card-pop ic-menu-item[value="export"]').first();
  await exportMenuItem.waitFor({ state: 'visible', timeout: 10000 });
  const downloadPromise = page.waitForEvent('download', { timeout: 15000 });
  await exportMenuItem.click();
  const download = await downloadPromise;
  assert.ok(download.suggestedFilename().endsWith('.json'), `Expected .json download, got ${download.suggestedFilename()}`);
  const downloadedPath = await download.path();
  const exportedJson = JSON.parse(fs.readFileSync(downloadedPath, 'utf8'));
  assert.equal(exportedJson.title, 'Image Studio & Utilities E2E');
  assert.ok(Array.isArray(exportedJson.nodes) && exportedJson.nodes.length >= 2, 'Exported canvas JSON must include nodes');

  assert.equal(diag.pageErrors.length, 0, `Page errors: ${diag.pageErrors.join('; ')}`);
}

module.exports = {
  id: 'image-studio-and-utilities',
  title: '图片编辑器与画布工具（预览/遮罩/画笔/缩放/裁剪/宫格切分/生成日志/画布设置/导出）',
  run,
};
