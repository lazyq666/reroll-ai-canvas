'use strict';

const {
  assert,
  startLiveApp,
  stopLiveApp,
  attachDiagnostics,
  loginViaUi,
  waitForSmartCanvasReady,
  waitForCanvasSynced,
} = require('../helpers.cjs');

async function run({ browser, registerPage, milestone, addCleanup }) {
  const app = await startLiveApp({ mode: 'seeded' });
  addCleanup(() => stopLiveApp(app));
  const adminContext = await browser.newContext({ viewport: { width: 1280, height: 840 } });
  addCleanup(() => adminContext.close());
  const designerContext = await browser.newContext({ viewport: { width: 1280, height: 840 } });
  addCleanup(() => designerContext.close());

  const adminPage = await adminContext.newPage();
  const designerPage = await designerContext.newPage();
  adminPage.setDefaultTimeout(25000);
  designerPage.setDefaultTimeout(25000);

  const adminDiag = attachDiagnostics(adminPage, 'collab-admin');
  const designerDiag = attachDiagnostics(designerPage, 'collab-designer');
  registerPage(adminPage, 'collab-admin', adminDiag, app);
  registerPage(designerPage, 'collab-designer', designerDiag, app);

  // 1. Admin logs in, registers & approves a designer account, and creates a shared canvas
  await loginViaUi(adminPage, app.baseUrl, app.admin_username, app.admin_password);

  const setupResult = await adminPage.evaluate(async () => {
    const regRes = await fetch('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'collab_designer',
        display_name: 'Collab Designer',
        password: 'CollabPass!2026',
      }),
    });
    if (!regRes.ok) throw new Error(`register failed: ${regRes.status}`);

    const listRes = await fetch('/api/admin/accounts', { credentials: 'same-origin' });
    const listData = await listRes.json();
    const pending = (listData.applications || []).find((a) => a.username === 'collab_designer');
    if (!pending) throw new Error('Pending application not found');

    const approveRes = await fetch(`/api/admin/account-applications/${encodeURIComponent(pending.id)}/approve`, {
      method: 'POST',
      credentials: 'same-origin',
    });
    if (!approveRes.ok) throw new Error(`approve failed: ${approveRes.status}`);
    const approved = await approveRes.json();
    const designerId = approved.user?.id || approved.id;

    const permRes = await fetch(`/api/admin/accounts/${encodeURIComponent(designerId)}/project-permissions`, {
      method: 'PUT',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project_ids: ['default'] }),
    });
    if (!permRes.ok) throw new Error(`project permissions failed: ${permRes.status}`);

    const canvasRes = await fetch('/api/canvases', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Realtime Collab Canvas',
        kind: 'smart',
        project: 'default',
        visibility: 'shared',
      }),
    });
    if (!canvasRes.ok) throw new Error(`create canvas failed: ${canvasRes.status}`);
    const canvasData = await canvasRes.json();
    const canvasId = canvasData.canvas?.id || canvasData.id;

    await fetch(`/api/canvases/${encodeURIComponent(canvasId)}/visibility`, {
      method: 'PUT',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ visibility: 'shared' }),
    });
    return { canvasId };
  });

  // 2. Designer logs in through the real login page
  await loginViaUi(designerPage, app.baseUrl, 'collab_designer', 'CollabPass!2026');

  // 3. Both open the exact same Smart Canvas simultaneously
  const canvasUrl = `${app.baseUrl}/static/smart-canvas.html?id=${encodeURIComponent(setupResult.canvasId)}`;
  await Promise.all([
    adminPage.goto(canvasUrl, { waitUntil: 'domcontentloaded' }),
    designerPage.goto(canvasUrl, { waitUntil: 'domcontentloaded' }),
  ]);
  await Promise.all([
    waitForSmartCanvasReady(adminPage),
    waitForSmartCanvasReady(designerPage),
  ]);

  // Wait for realtime presence to show at least one peer on both sides
  await adminPage.locator('#presenceMembers').waitFor({ state: 'visible', timeout: 15000 });
  await designerPage.locator('#presenceMembers').waitFor({ state: 'visible', timeout: 15000 });

  // 4. Admin creates a Prompt node and writes text -> verify Designer receives it LIVE without reload
  const adminBox = await adminPage.locator('#shell').boundingBox();
  await adminPage.mouse.click(adminBox.x + adminBox.width * 0.35, adminBox.y + adminBox.height * 0.4, {
    button: 'right',
  });
  await adminPage.locator('#createMenu ic-menu-item[value="prompt"]').click();
  const adminPrompt = adminPage.locator('#world .image-node.prompt-smart-node .prompt-node-text').first();
  await adminPrompt.waitFor({ state: 'visible', timeout: 10000 });
  await adminPrompt.dblclick();
  const adminEditable = adminPage.locator('.prompt-node-text[contenteditable="true"]').first();
  await adminEditable.waitFor({ state: 'visible', timeout: 10000 });
  await adminEditable.click();
  await adminPage.keyboard.type('Admin sync note: neon twilight plaza');
  await adminPage.mouse.click(adminBox.x + 80, adminBox.y + 80);
  await waitForCanvasSynced(adminPage);

  await designerPage.waitForFunction(
    () =>
      [...document.querySelectorAll('#world .prompt-node-text')].some((el) =>
        (el.textContent || '').includes('Admin sync note: neon twilight plaza')
      ),
    null,
    { timeout: 15000 }
  );
  await milestone('01-admin-to-designer-live-sync');

  // 5. Designer creates a second Prompt node -> verify Admin receives it LIVE without reload
  const designerBox = await designerPage.locator('#shell').boundingBox();
  await designerPage.mouse.click(designerBox.x + designerBox.width * 0.65, designerBox.y + designerBox.height * 0.55, {
    button: 'right',
  });
  await designerPage.locator('#createMenu ic-menu-item[value="prompt"]').click();
  await designerPage.waitForFunction(
    () => document.querySelectorAll('#world .image-node.prompt-smart-node').length >= 2,
    null,
    { timeout: 10000 }
  );
  const secondPrompt = designerPage.locator('#world .image-node.prompt-smart-node .prompt-node-text').last();
  await secondPrompt.dblclick();
  const designerEditable = designerPage.locator('.prompt-node-text[contenteditable="true"]').first();
  await designerEditable.waitFor({ state: 'visible', timeout: 10000 });
  await designerEditable.click();
  await designerPage.keyboard.type('Designer reply: add warm paper lanterns');
  await designerPage.mouse.click(designerBox.x + 80, designerBox.y + 80);
  await waitForCanvasSynced(designerPage);

  await adminPage.waitForFunction(
    () =>
      [...document.querySelectorAll('#world .prompt-node-text')].some((el) =>
        (el.textContent || '').includes('Designer reply: add warm paper lanterns')
      ),
    null,
    { timeout: 15000 }
  );
  await milestone('02-bidirectional-live-sync');

  // 6. Both reload and verify merged state persisted identically
  await Promise.all([
    adminPage.reload({ waitUntil: 'domcontentloaded' }),
    designerPage.reload({ waitUntil: 'domcontentloaded' }),
  ]);
  await Promise.all([
    waitForSmartCanvasReady(adminPage),
    waitForSmartCanvasReady(designerPage),
  ]);

  for (const [who, p] of [['admin', adminPage], ['designer', designerPage]]) {
    const texts = await p.evaluate(() =>
      [...document.querySelectorAll('#world .prompt-node-text')].map((el) => el.textContent || '')
    );
    assert.ok(
      texts.some((t) => t.includes('Admin sync note: neon twilight plaza')),
      `${who} missing admin prompt after reload`
    );
    assert.ok(
      texts.some((t) => t.includes('Designer reply: add warm paper lanterns')),
      `${who} missing designer prompt after reload`
    );
  }

  assert.equal(adminDiag.pageErrors.length, 0, `Admin page errors: ${adminDiag.pageErrors.join('; ')}`);
  assert.equal(designerDiag.pageErrors.length, 0, `Designer page errors: ${designerDiag.pageErrors.join('; ')}`);
}

module.exports = {
  id: 'realtime-collaboration',
  title: '多人实时协作（在线成员感知 + 双向实时同步 + 刷新合并一致）',
  run,
};
