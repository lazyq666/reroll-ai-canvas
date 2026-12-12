'use strict';

const {
  assert,
  startLiveApp,
  stopLiveApp,
  attachDiagnostics,
  fillIcInput,
  clickIcButton,
  waitForIcDialogOpen,
  confirmIcDialog,
  loginViaUi,
  waitForSmartCanvasReady,
} = require('../helpers.cjs');

async function run({ browser, registerPage, milestone, addCleanup }) {
  const app = await startLiveApp({ mode: 'seeded' });
  addCleanup(() => stopLiveApp(app));
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  addCleanup(() => context.close());

  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  const diag = attachDiagnostics(page, 'studio-shell');
  registerPage(page, 'studio-shell', diag, app);

  await loginViaUi(page, app.baseUrl, app.admin_username, app.admin_password);

  const canvasListFrame = page.frameLocator('#frame-canvas');
  await canvasListFrame.locator('#workspace').waitFor({ state: 'visible', timeout: 20000 });

  // 1. Create a new project in the sidebar
  await clickIcButton(canvasListFrame, '#newProjectBtn');
  await fillIcInput(canvasListFrame, '#newProjectInput', 'E2E Concept Sprint');
  await canvasListFrame.locator('#newProjectInput input').first().press('Enter');

  const projectItem = canvasListFrame.locator('.ws-project-row').filter({ hasText: 'E2E Concept Sprint' }).first();
  await projectItem.waitFor({ state: 'visible', timeout: 15000 });
  await projectItem.locator('.ws-project-nav').first().click();

  // 2. Create a new Smart Canvas inside the project
  const newCanvasBtn = canvasListFrame.locator('#emptyCreateCanvasBtn, #newCanvasBtn, [data-action="create-canvas"]').first();
  await newCanvasBtn.waitFor({ state: 'visible', timeout: 15000 });
  await newCanvasBtn.locator('button').first().click().catch(() => newCanvasBtn.click());

  await waitForIcDialogOpen(canvasListFrame, '#createCanvasDialog', 10000);
  await fillIcInput(canvasListFrame, '#createCanvasName', 'Hero Key Visual');
  await clickIcButton(canvasListFrame, '#createCanvasConfirm');

  const frameHandle = await page.locator('#frame-canvas').elementHandle();
  const contentFrame = await frameHandle.contentFrame();
  await page.waitForFunction(
    () => {
      const frame = document.querySelector('#frame-canvas');
      const href = frame?.contentWindow?.location?.href || '';
      const hasCard = Boolean(frame?.contentDocument?.querySelector('.ws-card'));
      return href.includes('smart-canvas.html') || hasCard;
    },
    null,
    { timeout: 20000 }
  );

  if (!contentFrame.url().includes('smart-canvas.html')) {
    const createdCard = canvasListFrame.locator('.ws-card').filter({ hasText: 'Hero Key Visual' }).first();
    await createdCard.waitFor({ state: 'visible', timeout: 15000 });
    await createdCard.click();
    await page.waitForFunction(
      () => (document.querySelector('#frame-canvas')?.contentWindow?.location?.href || '').includes('smart-canvas.html'),
      null,
      { timeout: 20000 }
    );
  }

  const smartFrame = await (await page.locator('#frame-canvas').elementHandle()).contentFrame();
  await waitForSmartCanvasReady(smartFrame);
  const titleText = await smartFrame.locator('#smartTitle').textContent();
  assert.equal(String(titleText || '').trim(), 'Hero Key Visual');
  await milestone('01-smart-canvas-opened');

  // 3. Return to Canvas List via the real back button
  await clickIcButton(smartFrame, '.smart-back');
  await page.waitForFunction(
    () => (document.querySelector('#frame-canvas')?.contentWindow?.location?.href || '').includes('canvas-list.html'),
    null,
    { timeout: 20000 }
  );

  const listFrame = page.frameLocator('#frame-canvas');
  const card = listFrame.locator('.ws-card').filter({ hasText: 'Hero Key Visual' }).first();
  await card.waitFor({ state: 'visible', timeout: 15000 });

  // 4. Move canvas to Trash via card menu and confirmation dialog
  await card.hover();
  const menuBtn = card.locator('.ws-card-menu').first();
  await menuBtn.waitFor({ state: 'visible', timeout: 10000 });
  await menuBtn.locator('button').first().click().catch(() => menuBtn.click());

  const deleteMenuItem = listFrame.locator('.ws-card-pop ic-menu-item[value="delete"]').first();
  await deleteMenuItem.waitFor({ state: 'visible', timeout: 10000 });
  await deleteMenuItem.click();

  await confirmIcDialog(listFrame, '#canvasActionConfirmation', 10000);

  await card.waitFor({ state: 'detached', timeout: 15000 });

  // 5. Open Trash, restore canvas, close Trash, and confirm it returns + survives reload
  const trashBtn = listFrame.locator('#trashEntry').first();
  await trashBtn.waitFor({ state: 'visible', timeout: 10000 });
  await trashBtn.locator('button').first().click().catch(() => trashBtn.click());

  await listFrame.locator('#trashPanel.active').waitFor({ state: 'visible', timeout: 10000 });
  const restoreBtn = listFrame.locator('#trashList .ws-trash-card').filter({ hasText: 'Hero Key Visual' }).locator('.ws-trash-act.restore').first();
  await restoreBtn.waitFor({ state: 'visible', timeout: 15000 });
  await restoreBtn.locator('button').first().click().catch(() => restoreBtn.click());
  await milestone('02-restored-from-trash');

  await clickIcButton(listFrame, '#trashClose');
  await listFrame.locator('.ws-card').filter({ hasText: 'Hero Key Visual' }).first().waitFor({ state: 'visible', timeout: 15000 });

  // Reload Studio Shell and verify project + canvas still exist in SQLite
  await page.reload({ waitUntil: 'domcontentloaded' });
  const reloadedList = page.frameLocator('#frame-canvas');
  const reloadedProject = reloadedList.locator('.ws-project-row').filter({ hasText: 'E2E Concept Sprint' }).first();
  await reloadedProject.waitFor({ state: 'visible', timeout: 15000 });
  await reloadedProject.locator('.ws-project-nav').first().click();
  await reloadedList.locator('.ws-card').filter({ hasText: 'Hero Key Visual' }).first().waitFor({ state: 'visible', timeout: 15000 });

  assert.equal(diag.pageErrors.length, 0, `Page errors: ${diag.pageErrors.join('; ')}`);
}

module.exports = {
  id: 'studio-projects-canvases',
  title: '工作台壳层、项目管理与画布生命周期（新建/打开/回收站还原）',
  run,
};
