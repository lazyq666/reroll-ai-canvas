// Regression: direct/lazy owners must upgrade independently in each document.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright');
const root = path.resolve(__dirname, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'static/frontend-assets.json'))).assets;
const url = name => '/' + name + '?v=' + manifest[name].version;
const core = url('static/js/infinite-canvas-ui/core.js');
const server = http.createServer((req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  if (pathname === '/api/auth/me') return res.writeHead(401, {'Content-Type':'application/json'}).end('{}');
  if (pathname === '/api/auth/registration') return res.writeHead(200, {'Content-Type':'application/json'}).end('{"enabled":true,"remaining":1}');
  if (pathname === '/fixture') return res.writeHead(200, {'Content-Type':'text/html'}).end(`<!doctype html><html lang="en" data-ui-theme="light"><head><link rel="stylesheet" href="${url('static/css/design-tokens.css')}"></head><body><script type="module">import '${core}';window.ready=true;</script></body></html>`);
  const file = path.resolve(root, '.' + pathname);
  if (!file.startsWith(root + path.sep)) return res.writeHead(403).end();
  fs.readFile(file, (error, data) => error ? res.writeHead(404).end() : res.writeHead(200, {'Content-Type': {'.js':'text/javascript','.css':'text/css','.html':'text/html','.svg':'image/svg+xml','.json':'application/json'}[path.extname(file)] || 'application/octet-stream'}).end(data));
});
(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const browser = await chromium.launch({headless:true, executablePath:process.env.IC_BROWSER_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'});
  let checks = 0;
  try {
    const context = await browser.newContext();
    await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const page = await context.newPage(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(origin + '/fixture');
    await page.waitForFunction(() => window.ready);
    assert.deepEqual(await page.evaluate(() => ['ic-ai-processor-dialog','ic-canvas-node','ic-workspace-asset-library','ic-pagination','ic-nav-disclosure','ic-media-slot','ic-list'].filter(tag => customElements.get(tag))), []); checks++;
    const imports = ['selection-adjustment/select.js','selection-adjustment/slider.js','generation-settings-picker.js','ai-processor-dialog.js','workspace-asset-library.js','nodes.js'].map(name => url('static/js/infinite-canvas-ui/' + name));
    const result = await page.evaluate(async imports => {
      document.body.insertAdjacentHTML('afterbegin', '<ic-select id="choice" label="Choice" value="a"><option value="a">Alpha</option><option value="b">Beta</option></ic-select><ic-ai-processor-dialog id="processor" label="Processor"></ic-ai-processor-dialog><ic-workspace-asset-library id="library"></ic-workspace-asset-library>');
      await Promise.all([...imports, ...imports].map(path => import(path)));
      await Promise.all(['ic-select','ic-ai-processor-dialog','ic-workspace-asset-library','ic-canvas-node','ic-generation-settings-picker'].map(tag => customElements.whenDefined(tag)));
      await Promise.all([...document.querySelectorAll('*')].map(el => el.updateComplete));
      let changes = 0;
      choice.addEventListener('change', () => changes++);
      choice.value = 'b'; choice.dispatchEvent(new Event('change', {bubbles:true}));
      return {choice:choice.value, changes, shadows:!!choice.shadowRoot && !!processor.shadowRoot && !!library.shadowRoot, nodeApi:typeof InfiniteCanvasUiNodeComponents.render};
    }, imports);
    assert.deepEqual(result, {choice:'b',changes:1,shadows:true,nodeApi:'function'}); checks++;
    await page.evaluate(async path => {
      const {define} = await import(path);
      define('ic-button', customElements.get('ic-button'));
      try { define('ic-button', class extends HTMLElement {}); throw new Error('collision was accepted'); }
      catch (e) { if (!e.message.includes('already registered with another implementation')) throw e; }
    }, url('static/js/infinite-canvas-ui/registration.js')); checks++;
    await page.evaluate(() => { const frame = document.createElement('iframe'); frame.src='/fixture'; frame.id='new-frame'; document.body.append(frame); });
    const frame = await page.locator('#new-frame').elementHandle().then(el => el.contentFrame());
    await frame.waitForFunction(() => window.ready);
    assert.equal(await frame.evaluate(() => !!customElements.get('ic-button') && !customElements.get('ic-ai-processor-dialog')), true); checks++;
    // Real keyboard/change event, theme, derived invalid and disabled state.
    await page.locator('#choice').click();
    await page.getByRole('option', {name:'Alpha',exact:true}).click();
    assert.equal(await page.locator('#choice').evaluate(el => el.value), 'a'); checks++;
    for (const theme of ['light','dark']) {
      await page.evaluate(theme => {
        document.documentElement.dataset.uiTheme = theme;
        document.body.insertAdjacentHTML('beforeend', '<ic-card id="bare" tone="bare" label="Settings"><span>Content</span></ic-card><ic-dialog id="panel" content="panel" label="Panel"><span>Content</span></ic-dialog><ic-form-field id="field-wrapper" label="Name" required><ic-input id="entry" required></ic-input></ic-form-field><ic-slider id="seek" appearance="seek" label="Timeline" min="0" max="100" value="0"></ic-slider><ic-icon-button id="media-action" surface="media" background="ghost" hierarchy="quiet" icon="play-filled" label="Play" disabled></ic-icon-button>');
      }, theme);
      await page.locator('#entry').evaluate(async el => { await el.updateComplete; el.focus(); });
      await page.waitForFunction(theme => { const el=document.getElementById('entry'); return el.matches(':focus-within') && getComputedStyle(el.shadowRoot.querySelector('[part~=base]')).borderTopColor === (theme === 'light' ? 'rgb(115, 115, 115)' : 'rgb(165, 165, 165)'); }, theme); checks++;
      await page.locator('#entry').evaluate(el => el.setAttribute('aria-invalid','true'));
      await page.locator('#entry input').focus();
      assert.equal(await page.locator('#entry').evaluate(el => el.matches(':focus-within')), true); checks++;
      await page.locator('#entry').evaluate(async el => { el.disabled = true; await el.updateComplete; });
      assert.equal(await page.locator('#entry input').isDisabled(), true); checks++;
      const style = await page.evaluate(async () => {
        await panel.updateComplete;
        const base = getComputedStyle(bare.shadowRoot.querySelector('[part=base]'));
        const body = getComputedStyle(panel.shadowRoot.querySelector('[part=body]'));
        return {background:base.backgroundColor,border:base.borderWidth,padding:body.padding,overflow:body.overflow};
      });
      assert.deepEqual(style,{background:'rgba(0, 0, 0, 0)',border:'0px',padding:'0px',overflow:'hidden'}); checks++;
      assert.equal(await page.locator('#seek').evaluate(async el => { await el.updateComplete; return getComputedStyle(el.shadowRoot.querySelector('[part~=slider]')).paddingInline; }), '0px'); checks++;
      assert.equal(await page.locator('#media-action').evaluate(async el => { await el.updateComplete; return getComputedStyle(el.shadowRoot.querySelector('[part~=base]')).color; }), 'rgb(165, 165, 165)'); checks++;
      await page.evaluate(() => ['bare','panel','field-wrapper','seek','media-action'].forEach(id => document.getElementById(id).remove()));
    }
    for (const [pageName,tags] of [['navigation-command-case',['ic-nav-disclosure','ic-breadcrumb','ic-pagination']], ['containers-data-case',['ic-list']], ['file-media-input-case',['ic-media-slot']]]) {
      await page.goto(origin + '/static/design-system/infinite-canvas-ui/' + pageName + '.html');
      await page.waitForFunction(tags => tags.every(tag => customElements.get(tag) && document.querySelector(tag)?.shadowRoot), tags);
      checks++;
    }
    // Authentication can finish before a separately loaded input owner upgrades.
    await page.route('**/text-entry/input.js*', async route => {
      await new Promise(resolve => setTimeout(resolve, 150));
      await route.continue();
    });
    await page.goto(origin + '/static/login.html');
    assert.equal(new URL(page.url()).pathname, '/static/login.html');
    await page.locator('#login-form').waitFor({state:'visible'});
    await page.waitForFunction(() => document.activeElement === document.getElementById('username') && document.activeElement.shadowRoot.activeElement?.localName === 'input'); checks++;
    await page.locator('#register-tab').click();
    await page.waitForFunction(() => document.activeElement === document.getElementById('register-username')); checks++;
    await page.locator('#login-tab').click();
    await page.waitForFunction(() => document.activeElement === document.getElementById('username')); checks++;
    assert.deepEqual(errors, []); checks++;
    console.log(JSON.stringify({checks,browser:await browser.version(),result:'passed'}));
    await context.close();
  } finally { await browser.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
})().catch(error => { console.error(error); process.exitCode = 1; server.close(); });
