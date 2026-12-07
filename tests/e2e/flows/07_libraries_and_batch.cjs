'use strict';

const {
  assert,
  startLiveApp,
  stopLiveApp,
  attachDiagnostics,
  clickIcButton,
  fillIcInput,
  waitForIcDialogOpen,
  loginViaUi,
  waitForSmartCanvasReady,
  waitForCanvasSynced,
  makeTestPngBuffer,
} = require('../helpers.cjs');

async function run({ browser, registerPage, milestone, addCleanup }) {
  const app = await startLiveApp({ mode: 'seeded' });
  addCleanup(() => stopLiveApp(app));
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  addCleanup(() => context.close());

  const page = await context.newPage();
  page.setDefaultTimeout(25000);
  const diag = attachDiagnostics(page, 'libraries-batch');
  registerPage(page, 'libraries-batch', diag, app);

  await loginViaUi(page, app.baseUrl, app.admin_username, app.admin_password);

  // Part A: Create a canvas, upload a real PNG, publish it as a Workspace Asset, create a Prompt Template,
  // then open both libraries from the real Smart Canvas dock buttons.
  const canvasId = await page.evaluate(async () => {
    const canvasRes = await fetch('/api/canvases', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Libraries Reuse E2E', kind: 'smart', project: 'default' }),
    });
    if (!canvasRes.ok) throw new Error(`create canvas failed: ${canvasRes.status}`);
    const canvasData = await canvasRes.json();
    return canvasData.canvas?.id || canvasData.id;
  });

  await page.goto(`${app.baseUrl}/static/smart-canvas.html?id=${encodeURIComponent(canvasId)}`, {
    waitUntil: 'domcontentloaded',
  });
  await waitForSmartCanvasReady(page);

  // Upload a real PNG node to the Smart Canvas
  const pngBytes = makeTestPngBuffer(144, 108, [88, 178, 128]);
  await page.locator('#fileInput input[type="file"]').setInputFiles({
    name: 'reusable-hero.png',
    mimeType: 'image/png',
    buffer: pngBytes,
  });
  await page.waitForFunction(
    () => [...document.querySelectorAll('#world .image-node img')].some((img) => img.complete && img.naturalWidth > 0),
    null,
    { timeout: 15000 }
  );
  await waitForCanvasSynced(page);

  // Publish that real canvas image node to Workspace Asset Library & add a reusable Prompt Template
  await page.evaluate(async (id) => {
    const nodeEl = document.querySelector('#world .image-node[data-id]');
    const nodeId = nodeEl?.getAttribute('data-id') || '';
    if (!nodeId) throw new Error('Uploaded image node data-id not found');

    const pubRes = await fetch('/api/workspace-assets/publish', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [{ canvas_id: id, node_id: nodeId, name: 'Reusable Hero Asset' }],
      }),
    });
    if (!pubRes.ok) throw new Error(`publish workspace asset failed: ${pubRes.status}: ${await pubRes.text()}`);

    const libsRes = await fetch('/api/prompt-libraries', { credentials: 'same-origin' });
    const libsData = await libsRes.json();
    let libraryId = libsData?.library?.libraries?.[0]?.id || libsData?.library?.active_library_id || '';
    if (!libraryId) {
      const createLibRes = await fetch('/api/prompt-libraries', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'E2E Shared Prompts' }),
      });
      if (!createLibRes.ok) throw new Error(`create prompt library failed: ${createLibRes.status}`);
      const createdLib = await createLibRes.json();
      libraryId = createdLib?.prompt_library?.id || createdLib?.library?.libraries?.[0]?.id || '';
    }
    const itemRes = await fetch('/api/prompt-libraries/items', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        library_id: libraryId,
        name: 'Moonlit Studio Template',
        category: 'E2E',
        positive: 'Moonlit porcelain studio portrait, soft rim light',
      }),
    });
    if (!itemRes.ok) throw new Error(`create prompt template failed: ${itemRes.status}: ${await itemRes.text()}`);
  }, canvasId);

  // Open Workspace Asset Library from the real dock button and verify the published asset appears
  await clickIcButton(page, '#workspaceAssetDockToggle');
  await waitForIcDialogOpen(page, '#workspaceAssetDialog', 15000);
  await page.locator('#workspaceAssetPanel').getByText('Reusable Hero Asset').first().waitFor({ state: 'visible', timeout: 15000 });
  await milestone('01-workspace-asset-library-open');

  await page.evaluate(() => document.getElementById('workspaceAssetDialog')?.hide?.('e2e'));
  await page.waitForFunction(() => !document.getElementById('workspaceAssetDialog')?.hasAttribute('open'), null, { timeout: 10000 }).catch(() => {});

  // Open Prompt Library from the real dock button and verify the template appears
  await clickIcButton(page, '#promptTemplateDockToggle');
  await waitForIcDialogOpen(page, '#promptTemplateDialog', 15000);
  await page.locator('#promptTemplatePanel').getByText('Moonlit Studio Template').first().waitFor({ state: 'visible', timeout: 15000 });
  await milestone('02-prompt-library-open');

  await page.evaluate(() => document.getElementById('promptTemplateDialog')?.hide?.('e2e'));

  // Part B: Batch Generation full flow (/static/online.html)
  await page.goto(`${app.baseUrl}/static/online.html`, { waitUntil: 'domcontentloaded' });
  await page.locator('#batchSetupStep').waitFor({ state: 'visible', timeout: 15000 });

  // Fill 2 prompt lines in the first prompt variable module
  const promptRows = page.locator('#batchPromptModules .batch-module');
  if ((await promptRows.count()) === 0) {
    await clickIcButton(page, '#addPromptModule');
  }
  const promptTextarea = page.locator('#batchPromptModules .batch-module-options textarea').first();
  await promptTextarea.waitFor({ state: 'visible', timeout: 15000 });
  await promptTextarea.click();
  await promptTextarea.fill('Warm lantern alley at dusk\nQuiet snow courtyard at dawn');
  await promptTextarea.dispatchEvent('input');
  await promptTextarea.dispatchEvent('change');

  // Select the deterministic local stub model in #batchModelChoices
  const modelChoice = page.locator('#batchModelChoices input[type="checkbox"], #batchModelChoices ic-checkbox').first();
  await modelChoice.waitFor({ state: 'visible', timeout: 15000 });
  const isChecked = await page.evaluate(() => {
    const host = document.querySelector('#batchModelChoices ic-checkbox');
    if (host) return Boolean(host.checked || host.hasAttribute('checked'));
    const input = document.querySelector('#batchModelChoices input[type="checkbox"]');
    return Boolean(input?.checked);
  });
  if (!isChecked) {
    await modelChoice.click();
  }

  await page.waitForFunction(
    () => Number(document.querySelector('#batchOutputCount')?.textContent || '0') >= 2,
    null,
    { timeout: 10000 }
  );

  await fillIcInput(page, '#batchName', 'E2E Batch Run');

  // Click Preview -> verify task preview table lists 2 tasks
  await clickIcButton(page, '#previewBatch');
  await page.locator('#batchPreviewStep').waitFor({ state: 'visible', timeout: 15000 });
  await page.waitForFunction(
    () => document.querySelectorAll('#batchTaskRows tr').length >= 2,
    null,
    { timeout: 15000 }
  );
  await milestone('03-batch-preview-ready');

  // Submit real batch -> wait for completion and rendered gallery images
  await clickIcButton(page, '#startBatch');
  await page.locator('#batchDetailStep').waitFor({ state: 'visible', timeout: 20000 });
  await page.waitForFunction(
    () => {
      const imgs = [...document.querySelectorAll('#batchResultGallery img')];
      return imgs.length >= 2 && imgs.every((img) => img.complete && img.naturalWidth > 0);
    },
    null,
    { timeout: 35000 }
  );
  await milestone('04-batch-gallery-completed');

  assert.equal(diag.pageErrors.length, 0, `Page errors: ${diag.pageErrors.join('; ')}`);
}

module.exports = {
  id: 'libraries-and-batch',
  title: '资产库、提示词模板库复用与批量生成全链路',
  run,
};
