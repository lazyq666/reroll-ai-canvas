const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {test} = require('node:test');
const {chromium} = require('playwright');

const root = path.resolve(__dirname, '..');
const origin = 'http://feedback.test';
const canvas = {
    id:'feedback-test', title:'Feedback fixture', project:'default', revision:1,
    nodes:[], connections:[], settings:{}, logs:[],
};
const canvasPath = '/static/smart-canvas.html?id=' + canvas.id;
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jffkAAAAASUVORK5CYII=', 'base64');
const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const version = {version:'2026.12.12.4', frontend_revision:'a'.repeat(64)};
const user = {id:'42', username:'tester', role:'designer', status:'active'};
const consoleProbe = '/static/js/feedback-console-probe.js';
const failures = [
    {id:'log-latest', runId:'run-latest', status:'failed', createdAt:1765515000000, model:'image-test'},
    {
        id:'log-earlier', runId:'run-earlier', status:'partial', createdAt:1765514000000,
        model:'video-test', prompt:'private-test-prompt', refs:[], version:version.version,
        task:{secret:'demo-task-secret'}, error:'Bearer demo-error-token',
        tasks:[{index:1, status:'failed', localTaskId:'task-earlier', technicalError:'Bearer demo-error-token', httpStatus:429}],
    },
];
const locator = (scope, field) => scope.locator(`#rerollFeedbackDialog [data-feedback="${field}"]`);

async function preview(scope){
    await locator(scope, 'details').locator('summary').click();
    return JSON.parse(await locator(scope, 'preview').textContent());
}

async function readDownload(download){
    const chunks = [];
    for await(const chunk of await download.createReadStream()) chunks.push(chunk);
    return Buffer.concat(chunks);
}

test('Feedback through the production workbench and canvas on insecure HTTP', async t => {
    const browser = await chromium.launch({
        executablePath:process.env.SMART_CANVAS_BROWSER || process.env.IC_BROWSER_BIN
            || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        headless:true, args:['--use-mock-keychain'],
    });
    t.after(() => browser.close());
    const context = await browser.newContext({viewport:{width:1280, height:900}, reducedMotion:'reduce'});
    context.setDefaultTimeout(8000);
    await context.routeWebSocket('ws://feedback.test/ws/canvases/**', socket => {
        socket.send(JSON.stringify({type:'canvas_snapshot', canvas_id:canvas.id, revision:canvas.revision, canvas}));
    });
    const writes = [];
    const foreignRequests = [];
    let offline = false;
    await context.route('**/*', async route => {
        const request = route.request();
        const url = new URL(request.url());
        if(url.origin !== origin){
            foreignRequests.push(url.origin);
            return route.abort();
        }
        // Canvas list presence polls independent of feedback.
        if(url.pathname === '/api/canvases/presence') return route.fulfill({json:{}});
        if(!['GET','HEAD'].includes(request.method())){
            writes.push(url.pathname);
            return route.abort();
        }
        if(url.pathname === consoleProbe){
            return route.fulfill({
                contentType:'text/javascript',
                body:"console.error('Console probe only: %s', 'private user input', {prompt:'private console prompt', api_key:'demo-console-value'});",
            });
        }
        if(url.pathname.startsWith('/api/')){
            if(offline) return route.abort();
            if(url.pathname === '/api/auth/me') return route.fulfill({json:{user}});
            if(url.pathname === '/api/app-info') return route.fulfill({json:version});
            if(url.pathname === '/api/projects') return route.fulfill({json:{projects:[{id:'default', name:'Default', canvas_count:1}]}});
            if(url.pathname === '/api/canvases') return route.fulfill({json:{canvases:[{...canvas, node_count:0}], total:1}});
            if(url.pathname === '/api/canvases/feedback-test') return route.fulfill({json:{canvas}});
            if(url.pathname === '/api/canvases/feedback-test/logs') return route.fulfill({json:{logs:failures}});
            if(url.pathname === '/api/generation-runs/synthetic-error'){
                return route.fulfill({status:503, json:{detail:'private response body'}});
            }
            return route.fulfill({json:{}});
        }
        const pathname = url.pathname === '/studio' ? '/static/index.html' : url.pathname;
        const file = path.resolve(root, '.' + pathname);
        if(file.startsWith(path.join(root, 'static') + path.sep) && fs.existsSync(file)){
            return route.fulfill({path:file});
        }
        return route.fulfill({status:404, body:'Not found'});
    });
    await context.addInitScript(() => {
        localStorage.setItem('studio_brand_entry_seen', '1');
        localStorage.setItem('studio_lang', 'en');
        localStorage.setItem('studio_active_page', 'canvas');
        const original = document.execCommand;
        document.execCommand = function(command){
            if(command === 'copy' && document.activeElement?.classList.contains('feedback-copy-field')){
                window.copiedReportForTest = document.activeElement.value;
            }
            return original.apply(this, arguments);
        };
    });

    const page = await context.newPage();
    page.on('pageerror', error => {
        if(error.message !== 'private uncaught exception') t.diagnostic(error.message);
    });
    await page.goto(origin + '/studio');
    await page.locator('#studioFeedbackButton').click();
    assert.equal(await page.evaluate(() => isSecureContext), false);
    assert.equal(await page.locator('#rerollFeedbackDialog').getAttribute('label'), 'Feedback');
    await page.getByRole('radio', {name:'Feature suggestion'}).click();
    await locator(page, 'title').locator('input').fill('Remember my last view');
    await locator(page, 'body').locator('textarea').fill('Keep it after reload. Cookie: session=demo-manual-cookie');
    await locator(page, 'copy').click();
    await page.waitForFunction(() => window.copiedReportForTest);
    const copied = await page.evaluate(() => window.copiedReportForTest);
    assert.match(copied, /Feature suggestion/);
    assert.match(copied, /"username": "tester"/);
    assert.match(copied, /"frontend_revision": "a{64}"/);
    assert.match(copied, /"path": "\/static\/canvas-list.html"/);
    assert.doesNotMatch(copied, /demo-manual-cookie/);
    assert.equal(await locator(page, 'status').textContent(), 'Markdown copied.');
    await page.keyboard.press('Escape');
    await page.locator('#rerollFeedbackDialog[open]').waitFor({state:'detached'});

    const frame = page.frameLocator('#frame-canvas');
    await frame.getByRole('link', {name:canvas.title, exact:true}).dblclick();
    await frame.locator('html[data-canvas-opening-phase="ready"]').waitFor();
    assert.equal(await page.locator('#studioSidebar').isVisible(), false);
    await frame.locator('#smartSettingsToggle').click();
    await frame.locator('#smartFeedbackAction').click();
    const chooser = page.waitForEvent('filechooser');
    await locator(frame, 'pick').click();
    await (await chooser).setFiles([
        {name:'fixture.png', mimeType:'image/png', buffer:png},
        {name:'fixture.gif', mimeType:'image/gif', buffer:gif},
    ]);
    await locator(frame, 'images').locator('img').nth(1).waitFor();
    await locator(frame, 'images').locator('img').first().evaluate(image => image.decode());
    await locator(frame, 'images').getByRole('button', {name:'Remove screenshot 2'}).click();
    await locator(frame, 'body').locator('textarea').evaluate((textarea, base64) => {
        const transfer = new DataTransfer();
        transfer.items.add(new File([Uint8Array.from(atob(base64), char => char.charCodeAt(0))], 'pasted.gif', {type:'image/gif'}));
        textarea.dispatchEvent(new ClipboardEvent('paste', {clipboardData:transfer, bubbles:true, composed:true, cancelable:true}));
    }, gif.toString('base64'));
    await locator(frame, 'images').locator('img').nth(1).waitFor();
    assert.match(await locator(frame, 'images').locator('img').nth(1).getAttribute('src'), /^blob:/);
    await locator(frame, 'title').locator('input').fill('Canvas feedback');
    const embedded = await preview(frame);
    assert.equal(embedded.canvas.canvasId, 'feedback-test');
    assert.equal(typeof embedded.canvas.nodeCount, 'number');
    assert.equal(embedded.account.username, user.username);
    await locator(frame, 'include').click();
    assert.equal(await locator(frame, 'details').isVisible(), false);
    const archive = page.waitForEvent('download');
    await locator(frame, 'download').click();
    const zip = await archive;
    assert.match(zip.suggestedFilename(), /^reroll-feedback-.*\.zip$/);
    const zipBytes = await readDownload(zip);
    assert.ok(zipBytes.includes(Buffer.from('screenshots/1.png')));
    assert.ok(zipBytes.includes(Buffer.from('screenshots/2.gif')));
    assert.ok(!zipBytes.includes(Buffer.from('feedback-test')));
    await page.keyboard.press('Escape');
    await frame.locator('#rerollFeedbackDialog[open]').waitFor({state:'detached'});

    const standalone = await context.newPage();
    await standalone.goto(origin + canvasPath);
    await standalone.locator('html[data-canvas-opening-phase="ready"]').waitFor();
    const nativeConsole = standalone.waitForEvent('console', {
        predicate:message => message.type() === 'error' && message.text().includes('Console probe only'),
    });
    await standalone.addScriptTag({url:origin + consoleProbe + '?api_key=demo-probe-url-value'});
    const printed = await nativeConsole;
    assert.equal(new URL(printed.location().url).pathname, consoleProbe);
    assert.deepEqual(await Promise.all(printed.args().map(arg => arg.jsonValue())), [
        'Console probe only: %s', 'private user input', {prompt:'private console prompt', api_key:'demo-console-value'},
    ]);
    await standalone.evaluate(async () => {
        const response = await fetch('/api/generation-runs/synthetic-error?api_key=demo-fetch-value');
        if(response.status !== 503 || (await response.json()).detail !== 'private response body'){
            throw new Error('fetch result was changed');
        }
        setTimeout(() => { throw new Error('private uncaught exception'); }, 0);
        void Promise.reject(new TypeError('private promise rejection'));
    });
    await standalone.locator('#smartLogToggle').click();
    await standalone.locator('[data-generation-log-select="log-earlier"]').click();
    await standalone.locator('[data-generation-log-feedback="log-earlier"]').click();
    const log = await preview(standalone);
    assert.equal(log.reportedFailure.runId, 'run-earlier');
    assert.equal(log.reportedFailure.tasks[0].localTaskId, 'task-earlier');
    assert.equal(log.recentGenerationFailures[0].runId, 'run-latest');
    assert.ok(log.recentErrors.some(error => error.path === '/api/generation-runs/:id' && error.status === 503));
    assert.ok(log.recentErrors.some(error => error.kind === 'window error'));
    assert.ok(log.recentErrors.some(error => error.kind === 'unhandled rejection' && error.name === 'TypeError'));
    const consoleEntry = log.recentErrors.find(error => error.kind === 'console error' && error.source === consoleProbe);
    assert.equal(consoleEntry?.line, 1, JSON.stringify(log.recentErrors.map(({kind, source, line}) => ({kind, source, line}))));
    const privateValues = /private|demo-(?:fetch|error|console|probe)-|Console probe only/;
    assert.doesNotMatch(JSON.stringify(log), privateValues);
    await standalone.keyboard.press('Escape');
    await standalone.locator('#rerollFeedbackDialog[open]').waitFor({state:'detached'});

    await standalone.evaluate(() => toast('Synthetic earlier failure', {
        persistent:true, detailLogId:'log-earlier', detailRunId:'run-earlier',
    }));
    await standalone.getByRole('button', {name:'Report this issue'}).click();
    assert.equal((await preview(standalone)).reportedFailure.runId, 'run-earlier');
    await standalone.locator('[data-feedback="include"]').click();
    assert.equal(await locator(standalone, 'details').isVisible(), false);
    assert.equal(await locator(standalone, 'preview').textContent(), '');
    await locator(standalone, 'copy').click();
    const failureCopy = await standalone.evaluate(() => window.copiedReportForTest);
    const omitted = /Diagnostics|run-earlier|feedback-test|tester|console error|unhandled rejection|feedback-console-probe/;
    assert.doesNotMatch(failureCopy, omitted);
    const optOutDownload = standalone.waitForEvent('download');
    await locator(standalone, 'download').click();
    assert.doesNotMatch((await readDownload(await optOutDownload)).toString(), omitted);
    await standalone.keyboard.press('Escape');
    await standalone.locator('#rerollFeedbackDialog[open]').waitFor({state:'detached'});

    offline = true;
    await standalone.setViewportSize({width:390, height:680});
    await standalone.evaluate(() => { window.StudioI18n.set('zh'); window.StudioTheme.set('dark'); });
    await standalone.locator('#smartSettingsToggle').click();
    await standalone.locator('#smartFeedbackAction').click();
    const offlineReport = await preview(standalone);
    assert.equal(offlineReport.environment.theme, 'dark');
    assert.equal(offlineReport.environment.language, 'zh-CN');
    assert.equal(await standalone.locator('#rerollFeedbackDialog').getAttribute('label'), '问题反馈');
    for(const name of ['copy','download']){
        const box = await locator(standalone, name).boundingBox();
        assert.ok(box.x >= 0 && box.x + box.width <= 390, `${name} fits at 390px`);
    }
    const markdown = standalone.waitForEvent('download');
    await locator(standalone, 'download').click();
    const md = await markdown;
    assert.match(md.suggestedFilename(), /^reroll-feedback-.*\.md$/);
    const offlineMarkdown = (await readDownload(md)).toString();
    assert.match(offlineMarkdown, /诊断信息/);
    assert.match(offlineMarkdown, /feedback-console-probe\.js/);
    assert.doesNotMatch(offlineMarkdown, privateValues);
    assert.deepEqual(writes, []);
    assert.deepEqual(foreignRequests, []);
});
