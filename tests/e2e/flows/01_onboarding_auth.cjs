'use strict';

const {
  assert,
  startLiveApp,
  stopLiveApp,
  attachDiagnostics,
  fillIcInput,
  clickIcButton,
  loginViaUi,
} = require('../helpers.cjs');

async function run({ browser, registerPage, milestone, addCleanup }) {
  // Part A: Fresh workspace onboarding wizard (/setup -> create admin -> workspace -> ready -> /)
  const freshApp = await startLiveApp({ mode: 'fresh' });
  addCleanup(() => stopLiveApp(freshApp));
  const freshContext = await browser.newContext();
  addCleanup(() => freshContext.close());

  const setupPage = await freshContext.newPage();
  setupPage.setDefaultTimeout(20000);
  const setupDiag = attachDiagnostics(setupPage, 'setup');
  registerPage(setupPage, 'setup', setupDiag, freshApp);

  await setupPage.goto(freshApp.baseUrl, { waitUntil: 'domcontentloaded' });
  await setupPage.waitForURL((url) => url.pathname === '/setup', { timeout: 15000 });
  await setupPage.locator('#initial-setup-form').waitFor({ state: 'visible' });

  await fillIcInput(setupPage, '#setup-username', 'founder_admin');
  await fillIcInput(setupPage, '#setup-password', 'FounderPass!2026');
  await fillIcInput(setupPage, '#setup-password-confirm', 'FounderPass!2026');
  await clickIcButton(setupPage, '#admin-next');

  // Step 2: Workspace directory selection
  await setupPage.locator('#workspace-selection-step').waitFor({ state: 'visible' });
  await fillIcInput(setupPage, '#workspace-directory', freshApp.workspace_dir);
  await clickIcButton(setupPage, '#inspect-workspace');

  // After initial setup submits and redirects back to /setup, onboarding advances to service selection.
  await setupPage.locator('#ready, #inspect-workspace').first().waitFor({ state: 'visible' });
  if (await setupPage.locator('#inspect-workspace').isVisible().catch(() => false)) {
    const readyVisible = await setupPage.locator('#ready').isVisible().catch(() => false);
    if (!readyVisible) {
      await clickIcButton(setupPage, '#inspect-workspace');
    }
  }

  // Step 3: Skip service connection for now -> Step 4: Ready -> Enter Reroll
  await setupPage.locator('#ready').waitFor({ state: 'visible', timeout: 20000 });
  await clickIcButton(setupPage, '#ready');
  await setupPage.locator('#start-creating').waitFor({ state: 'visible', timeout: 15000 });
  await milestone('01-setup-ready');
  await clickIcButton(setupPage, '#start-creating');

  await setupPage.waitForFunction(
    () =>
      (location.pathname === '/static/canvas-list.html' && Boolean(document.querySelector('#workspace'))) ||
      (location.pathname === '/' && Boolean(document.querySelector('#frame-canvas'))),
    null,
    { timeout: 20000 }
  );
  assert.equal(setupDiag.pageErrors.length, 0, `Unexpected page errors during setup: ${setupDiag.pageErrors.join('; ')}`);
  await freshContext.close();
  await stopLiveApp(freshApp);

  // Part B: Login guard, invalid login error, self-registration, admin approval, logout, designer role guard
  const seededApp = await startLiveApp({ mode: 'seeded' });
  addCleanup(() => stopLiveApp(seededApp));
  const adminContext = await browser.newContext();
  addCleanup(() => adminContext.close());
  const designerContext = await browser.newContext();
  addCleanup(() => designerContext.close());

  const adminPage = await adminContext.newPage();
  adminPage.setDefaultTimeout(20000);
  const adminDiag = attachDiagnostics(adminPage, 'admin-auth');
  registerPage(adminPage, 'admin-auth', adminDiag, seededApp);

  // Unauthenticated root redirects to /login
  await adminPage.goto(seededApp.baseUrl, { waitUntil: 'domcontentloaded' });
  await adminPage.waitForURL((url) => url.pathname === '/login', { timeout: 15000 });

  // Invalid credentials show #login-error
  await fillIcInput(adminPage, '#username', seededApp.admin_username);
  await fillIcInput(adminPage, '#password', 'WrongPassword!999');
  await clickIcButton(adminPage, '#login-submit');
  await adminPage.locator('#login-error').waitFor({ state: 'visible', timeout: 10000 });

  // Self-registration tab: designer applies for an account
  await adminPage.locator('#register-tab').click();
  await adminPage.locator('#register-form').waitFor({ state: 'visible' });
  await fillIcInput(adminPage, '#register-username', 'ui_designer');
  await fillIcInput(adminPage, '#register-display-name', 'UI Designer');
  await fillIcInput(adminPage, '#register-password', 'DesignerPass!2026');
  await fillIcInput(adminPage, '#register-password-confirm', 'DesignerPass!2026');
  await clickIcButton(adminPage, '#register-submit');
  await adminPage.locator('#register-success').waitFor({ state: 'visible', timeout: 15000 });
  await milestone('02-register-submitted');

  // Switch back to login tab and sign in as Admin
  await adminPage.locator('#login-tab').click();
  await adminPage.locator('#login-form').waitFor({ state: 'visible' });
  await loginViaUi(adminPage, seededApp.baseUrl, seededApp.admin_username, seededApp.admin_password);

  // Open Account Management page inside Studio Shell and approve pending application
  await adminPage.locator('#settings-menu-trigger, #settings-menu ic-button, #settings-menu ic-icon-button').first().click().catch(async () => {
    await adminPage.evaluate(() => {
      const entry = document.querySelector('#account-management-entry, ic-menu-item[value="account-management"]');
      if (entry) entry.click();
    });
  });
  const accountMenuItem = adminPage.locator('ic-menu-item[value="account-management"]');
  if (await accountMenuItem.isVisible().catch(() => false)) {
    await accountMenuItem.click();
  } else {
    await adminPage.evaluate(() => {
      const entry = document.querySelector('ic-menu-item[value="account-management"]');
      if (entry && typeof window.switchUI === 'function') {
        window.switchUI(entry, 'account-management');
      }
    });
  }

  const accountFrame = adminPage.frameLocator('#frame-account-management');
  await accountFrame.locator('#account-applications').waitFor({ state: 'visible', timeout: 15000 });
  const approveBtn = accountFrame.locator('#account-applications ic-button[hierarchy="primary"]').first();
  await approveBtn.waitFor({ state: 'visible', timeout: 15000 });
  await approveBtn.locator('button').first().click();

  // Verify ui_designer now appears in active users table
  await accountFrame.locator('#account-users').getByText('ui_designer').waitFor({ state: 'visible', timeout: 15000 });
  await milestone('03-designer-approved');

  // Admin signs out via account menu
  await clickIcButton(adminPage, '#account-menu-trigger');
  const logoutItem = adminPage.locator('#account-logout');
  await logoutItem.waitFor({ state: 'visible', timeout: 10000 });
  await logoutItem.click();
  await adminPage.waitForURL((url) => url.pathname === '/login', { timeout: 15000 });

  // Newly approved Designer logs in cleanly in an isolated context
  const designerPage = await designerContext.newPage();
  designerPage.setDefaultTimeout(20000);
  const designerDiag = attachDiagnostics(designerPage, 'designer-auth');
  registerPage(designerPage, 'designer-auth', designerDiag, seededApp);

  await loginViaUi(designerPage, seededApp.baseUrl, 'ui_designer', 'DesignerPass!2026');
  const triggerText = await designerPage.locator('#account-trigger-name').textContent();
  assert.match(String(triggerText || ''), /UI Designer|ui_designer/);
  const adminCheckStatus = await designerPage.evaluate(async () => {
    const res = await fetch('/api/admin/accounts', { credentials: 'same-origin' });
    return res.status;
  });
  assert.equal(adminCheckStatus, 403, 'Designer must receive 403 on admin-only /api/admin/accounts');
  assert.equal(adminDiag.pageErrors.length, 0, `Admin page errors: ${adminDiag.pageErrors.join('; ')}`);
  assert.equal(designerDiag.pageErrors.length, 0, `Designer page errors: ${designerDiag.pageErrors.join('; ')}`);
}

module.exports = {
  id: 'onboarding-auth',
  title: '首次初始化、登录登出与账号审批权限流',
  run,
};
