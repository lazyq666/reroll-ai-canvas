'use strict';

const {
  assert,
  startLiveApp,
  stopLiveApp,
  attachDiagnostics,
  confirmIcDialog,
  loginViaUi,
  waitForSmartCanvasReady,
  waitForCanvasSynced,
  makeTestPngBuffer,
} = require('../helpers.cjs');

async function run({ browser, registerPage, milestone, addCleanup }) {
  const app = await startLiveApp({ mode: 'seeded' });
  addCleanup(() => stopLiveApp(app));
  const adminContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  addCleanup(() => adminContext.close());
  const guestContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  addCleanup(() => guestContext.close());

  const adminPage = await adminContext.newPage();
  const guestPage = await guestContext.newPage();
  adminPage.setDefaultTimeout(20000);
  guestPage.setDefaultTimeout(20000);

  const adminDiag = attachDiagnostics(adminPage, 'share-admin');
  const guestDiag = attachDiagnostics(guestPage, 'share-guest');
  registerPage(adminPage, 'share-admin', adminDiag, app);
  registerPage(guestPage, 'share-guest', guestDiag, app);

  // 1. Admin creates a canvas, uploads a real PNG, and syncs it to SQLite
  await loginViaUi(adminPage, app.baseUrl, app.admin_username, app.admin_password);
  const canvasId = await adminPage.evaluate(async () => {
    const res = await fetch('/api/canvases', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Client Review Share Board', kind: 'smart', project: 'default' }),
    });
    if (!res.ok) throw new Error(`create canvas failed: ${res.status}`);
    const data = await res.json();
    return data.canvas?.id || data.id;
  });

  await adminPage.goto(`${app.baseUrl}/static/smart-canvas.html?id=${encodeURIComponent(canvasId)}`, {
    waitUntil: 'domcontentloaded',
  });
  await waitForSmartCanvasReady(adminPage);

  const pngBytes = makeTestPngBuffer(160, 120, [214, 118, 62]);
  await adminPage.locator('#fileInput input[type="file"]').setInputFiles({
    name: 'client-preview.png',
    mimeType: 'image/png',
    buffer: pngBytes,
  });
  await adminPage.waitForFunction(
    () => [...document.querySelectorAll('#world .image-node img')].some((img) => img.complete && img.naturalWidth > 0),
    null,
    { timeout: 15000 }
  );
  await waitForCanvasSynced(adminPage);

  // 2. Open Canvas List, trigger real Share action via card menu -> #canvasSharePopover
  await adminPage.goto(`${app.baseUrl}/static/canvas-list.html`, { waitUntil: 'domcontentloaded' });
  const card = adminPage.locator('.ws-card').filter({ hasText: 'Client Review Share Board' }).first();
  await card.waitFor({ state: 'visible', timeout: 15000 });
  await card.hover();
  const menuBtn = card.locator('.ws-card-menu').first();
  await menuBtn.waitFor({ state: 'visible', timeout: 10000 });
  await menuBtn.locator('button').first().click().catch(() => menuBtn.click());

  const shareMenuItem = adminPage.locator('.ws-card-pop ic-menu-item[value="share"]').first();
  await shareMenuItem.waitFor({ state: 'visible', timeout: 10000 });
  const createShareResPromise = adminPage.waitForResponse(
    (res) => res.url().includes(`/api/canvases/${canvasId}/share`) && res.request().method() === 'POST',
    { timeout: 15000 }
  );
  await shareMenuItem.click();
  const createShareRes = await createShareResPromise;
  assert.equal(createShareRes.status(), 200, `Create share link failed with ${createShareRes.status()}`);

  // Second click on Share opens #canvasSharePopover with the active link + revoke/regenerate actions
  await card.hover();
  await menuBtn.locator('button').first().click().catch(() => menuBtn.click());
  const shareMenuItemAgain = adminPage.locator('.ws-card-pop ic-menu-item[value="share"]').first();
  await shareMenuItemAgain.waitFor({ state: 'visible', timeout: 10000 });
  await shareMenuItemAgain.click();

  const sharePopover = adminPage.locator('#canvasSharePopover');
  await sharePopover.waitFor({ state: 'visible', timeout: 15000 });

  // Extract the generated /share/<token> link from the popover
  const shareUrl = await adminPage.waitForFunction(
    () => {
      const slot = document.querySelector('#canvasSharePopover .ws-share-link-slot');
      if (!slot) return null;
      const text = slot.textContent || '';
      const inputVal = slot.querySelector('input')?.value || slot.querySelector('ic-input')?.value || '';
      const anchor = slot.querySelector('a')?.href || '';
      const combined = `${anchor} ${inputVal} ${text}`;
      const match = combined.match(/https?:\/\/[^\s"'<>]+\/share\/[A-Za-z0-9_-]+|\/share\/[A-Za-z0-9_-]+/);
      return match ? match[0] : null;
    },
    null,
    { timeout: 15000 }
  ).then((handle) => handle.jsonValue());

  const resolvedShareUrl = shareUrl.startsWith('http') ? shareUrl : `${app.baseUrl}${shareUrl}`;
  assert.match(resolvedShareUrl, /\/share\/[A-Za-z0-9_-]+/);

  // 3. Unauthenticated guest opens /share/{token} and sees title + rendered image read-only
  await guestPage.goto(resolvedShareUrl, { waitUntil: 'domcontentloaded' });
  await guestPage.waitForFunction(
    () => {
      const title = document.querySelector('#canvas-title')?.textContent?.trim() || '';
      const imgs = [...document.querySelectorAll('#share-nodes img')];
      return title.includes('Client Review Share Board') && imgs.some((img) => img.complete && img.naturalWidth > 0);
    },
    null,
    { timeout: 20000 }
  );
  const errorHidden = await guestPage.locator('#share-error').isHidden();
  assert.equal(errorHidden, true, 'Share error alert must stay hidden while link is active');
  await milestone('01-guest-readonly-active');

  // Verify unauthenticated guest cannot mutate the canvas via API
  const guestWriteStatus = await guestPage.evaluate(async (id) => {
    const res = await fetch(`/api/canvases/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      credentials: 'same-origin',
    });
    return res.status;
  }, canvasId);
  assert.ok(guestWriteStatus === 401 || guestWriteStatus === 403, `Guest DELETE must be rejected, got ${guestWriteStatus}`);

  // 4. Admin revokes the share link from the popover
  const revokeBtn = sharePopover.locator('[data-share-revoke]');
  await revokeBtn.waitFor({ state: 'visible', timeout: 10000 });
  await revokeBtn.locator('button').first().click().catch(() => revokeBtn.click());
  const revokeResPromise = adminPage.waitForResponse(
    (res) => res.url().includes(`/api/canvases/${canvasId}/share`) && res.request().method() === 'DELETE',
    { timeout: 15000 }
  );
  await confirmIcDialog(adminPage, '#canvasActionConfirmation', 10000);
  const revokeRes = await revokeResPromise;
  assert.equal(revokeRes.status(), 200, `Revoke share link failed with ${revokeRes.status()}`);

  // 5. Guest reloads /share/{token} -> access is cleanly blocked (HTTP 404 or #share-error, zero canvas content)
  const reloadResponse = await guestPage.reload({ waitUntil: 'domcontentloaded' });
  const reloadStatus = reloadResponse ? reloadResponse.status() : 0;
  if (reloadStatus === 404) {
    const bodyText = (await guestPage.locator('body').textContent()) || '';
    assert.match(bodyText, /分享链接不存在或已失效|expired|not found|invalid/i);
  } else {
    await guestPage.locator('#share-error').waitFor({ state: 'visible', timeout: 15000 });
  }
  assert.equal(
    await guestPage.locator('#share-nodes img').count(),
    0,
    'Revoked share link must not render any canvas image nodes'
  );
  await milestone('02-guest-revoked-blocked');

  assert.equal(adminDiag.pageErrors.length, 0, `Admin page errors: ${adminDiag.pageErrors.join('; ')}`);
  assert.equal(guestDiag.pageErrors.length, 0, `Guest page errors: ${guestDiag.pageErrors.join('; ')}`);
}

module.exports = {
  id: 'share-readonly-revoke',
  title: '只读分享链接生成、匿名只读浏览与一键收回',
  run,
};
