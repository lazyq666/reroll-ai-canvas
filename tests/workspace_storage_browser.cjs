const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const {test} = require('node:test');
const {chromium} = require('playwright');

const locationApi = '/api/workspace-storage-settings';
const output = process.env.WORKSPACE_SCREENSHOTS;
const browserBin = process.env.SMART_CANVAS_BROWSER || chromium.executablePath();

test('Storage location on a disposable local server', {timeout: 110000}, async t => {
    const fixture = spawn(process.env.PYTHON || 'python3', ['-m', 'tests.workspace_storage_fixture'], {
        stdio: ['pipe', 'pipe', 'inherit'],
    });
    const lines = readline.createInterface({input: fixture.stdout})[Symbol.asyncIterator]();
    const nextServer = async () => {
        const line = await Promise.race([
            lines.next(),
            new Promise((_, reject) => {
                setTimeout(() => reject(new Error('Timed out waiting for server restart')), 30000).unref();
            }),
        ]);
        assert.ok(!line.done, 'Local fixture stopped before becoming ready');
        return JSON.parse(line.value);
    };
    t.after(async () => {
        if (fixture.exitCode !== null) return;
        const exited = once(fixture, 'exit');
        fixture.stdin.end();
        assert.equal((await exited)[0], 0);
    });
    let server = await nextServer();
    const {root, url} = server;
    const browser = await chromium.launch({
        executablePath: browserBin,
        args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server', '--disable-background-networking'],
    });
    const page = await browser.newPage({viewport: {width: 1440, height: 1000}});
    page.setDefaultTimeout(10000);
    const errors = [], failed = [], log = [], requests = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', message => {
        if (['error', 'warning'].includes(message.type())) {
            log.push({type: message.type(), text: message.text(), url: message.location().url});
        }
    });
    page.on('response', response => {
        const route = new URL(response.url()).pathname;
        if (response.status() >= 400) failed.push([route, response.status()]);
        if (route.startsWith(locationApi)) requests.push([route, response.status()]);
    });
    const shot = async name => {
        if (output) {
            fs.mkdirSync(output, {recursive: true});
            await page.screenshot({path: path.join(output, name + '.png'), animations: 'disabled'});
        }
    };
    t.after(async () => {
        console.log(JSON.stringify({version: browser.version(), requests, errors, failed, log}));
        await browser.close();
    });
    const click = selector => page.locator(selector).click();
    const act = async (selector, suffix) => {
        const response = page.waitForResponse(r => new URL(r.url()).pathname === locationApi + suffix);
        await click(selector);
        const result = await response;
        assert.equal(result.status(), 200, suffix);
        if (suffix === "/open" || suffix === "/move") return;
        return result.json();
    };
    const open = async expected => {
        await click('#settings-fold-toggle');
        const settings = await act('#preferences-entry', '');
        const directory = path.join(root, expected);
        assert.equal(settings.active.workspace_directory, directory);
        assert.deepEqual(Object.keys(settings).sort(), ['active', 'auto_cleanup', 'configured', 'host_service', 'restart_required']);
        assert.equal(typeof settings.host_service.can_restart, 'boolean');
        await page.waitForFunction(value => document.querySelector('#workspaceDirectory')?.textContent === value, directory);
        const body = page.locator('.preferences-body');
        await body.waitFor();
        assert.doesNotMatch(await body.innerText(), /交接|云端画布|接管|关闭本服务器|handoff|cloud records|Turso/i);
        assert.equal(await body.locator('[data-preferences-intent]').count(), 2);
        assert.equal(await body.locator('ic-switch').count(), 1);
        assert.ok(await body.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
        return settings;
    };
    const close = async () => {
        await click('[data-preferences-close]');
        await page.locator('#preferencesDialog').waitFor({state: 'detached'});
    };
    const pick = async (intent, folder) => {
        fs.writeFileSync(path.join(root, 'pick'), folder);
        await click('[data-preferences-intent="' + intent + '"]');
        return act('[data-preferences-choose]', intent === 'open' ? '/inspect' : '/plan-move');
    };
    const confirm = async (intent, folder) => {
        const data = await pick(intent, folder);
        assert.ok(data.can_continue);
        if (intent === 'open') assert.equal(data.smart_canvas_count, 1);
        await page.locator('[data-preferences-confirm]:not([disabled])').waitFor();
        await page.locator('.preferences-summary').scrollIntoViewIfNeeded();
        assert.doesNotMatch(await page.locator('.preferences-summary').innerText(), /[\u4e00-\u9fff]/u);
        await shot('storage-' + intent);
        const entered = page.waitForResponse(r => r.request().isNavigationRequest()
            && new URL(r.url()).pathname === '/' && r.ok(), {timeout: 45000});
        await act('[data-preferences-confirm]', '/' + intent);
        const restarted = await nextServer();
        assert.notEqual(restarted.pid, server.pid);
        assert.equal(restarted.url, url);
        server = restarted;
        if (intent === 'move') {
            await page.locator('#enter-product').waitFor({timeout: 15000});
            await shot('storage-completed');
            await click('#enter-product');
        }
        await entered;
        await page.waitForURL(u => u.pathname === '/', {timeout: 20000});
        await open(folder);
        const doc = await page.request.get(url + '/api/canvases/local-sample');
        assert.equal((await doc.json()).canvas.title, 'existing');
    };
    try {
        const login = await page.request.post(url + '/api/auth/login', {
            data: {username: 'storage-admin', password: 'fixture-password'},
        });
        assert.ok(login.ok());
        await page.goto(url);
        if (await page.evaluate(() => window.StudioI18n.lang() === 'en')) await click('#lang-toggle-btn');
        const settings = await open('OneDrive/local');
        assert.equal(await page.locator('#preferencesDialog').getAttribute('label'), '保存位置');
        await shot('storage-zh');
        assert.ok(settings.auto_cleanup.enabled);
        const toggle = '[data-cleanup-auto-enabled]';
        assert.equal((await act(toggle, '/cleanup/auto')).auto_cleanup.enabled, false);
        assert.equal((await act(toggle, '/cleanup/auto')).auto_cleanup.enabled, true);
        await page.locator('[data-cleanup-auto-days] input').fill('14');
        assert.equal((await act('[data-cleanup-auto-save]', '/cleanup/auto')).auto_cleanup.retention_days, 14);
        const orphan = path.join(root, 'OneDrive/local/assets/output/orphan.png');
        assert.equal((await act('[data-cleanup-scan]', '/cleanup/scan')).file_count, 1);
        assert.ok(fs.existsSync(orphan));
        await page.locator('[data-cleanup-confirm]').waitFor();
        await shot('storage-scan');
        assert.equal((await act('[data-cleanup-confirm]', '/cleanup/confirm')).file_count, 1);
        assert.ok(!fs.existsSync(orphan));
        assert.equal((await act('[data-cleanup-scan]', '/cleanup/scan')).file_count, 0);
        await close();
        await click('#lang-toggle-btn');
        assert.equal((await open('OneDrive/local')).auto_cleanup.retention_days, 14);
        assert.equal(await page.locator('#preferencesDialog').getAttribute('label'), 'Storage location');
        await shot('storage-en');
        assert.equal((await pick('open', 'unsupported')).can_continue, false);
        await page.locator('[data-preferences-confirm][disabled]').waitFor();
        await page.getByText(/This workspace uses Turso/).scrollIntoViewIfNeeded();
        assert.equal(await page.locator('.preferences-summary-grid').count(), 0);
        await shot('storage-protected');
        await confirm('open', 'existing');
        await confirm('move', 'moved');
        await shot('storage-moved');
        assert.ok(fs.existsSync(path.join(root, 'existing/data/canvas-content.sqlite3')));
        assert.ok(fs.existsSync(path.join(root, 'moved/data/canvas-content.sqlite3')));
        assert.deepEqual(log.filter(item => item.type === 'error'), []);
        assert.deepEqual(errors, []);
        assert.deepEqual(failed, []);
    } catch (error) {
        await shot('storage-failed');
        throw error;
    }
});
