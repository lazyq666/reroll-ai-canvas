// Uses the real Smart Canvas and cookie/bearer routes with a temporary SQLite Workspace.
const assert = require('node:assert/strict');
const { spawn, execFile } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { chromium } = require('playwright');
const root = path.resolve(__dirname, '..');
const python = process.env.PYTHON || path.join(root, '.venv/bin/python');

function fixture(server) {
    return new Promise((resolve, reject) => {
        let output = '', errors = '';
        const timer = setTimeout(() => reject(new Error(`Fixture startup timed out: ${errors}`)), 30000);
        server.stderr.on('data', data => { errors = (errors + data).slice(-6000); });
        server.stdout.on('data', data => {
            output += data;
            const line = output.split('\n').find(value => value.startsWith('{"port"'));
            if(line){ clearTimeout(timer); resolve(JSON.parse(line)); }
        });
        server.once('exit', () => { clearTimeout(timer); reject(new Error(`Fixture exited: ${errors}`)); });
        server.once('error', error => { clearTimeout(timer); reject(error); });
    });
}

async function main() {
    const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'reroll-corpus-browser-'));
    const server = spawn(python, ['-u', '-m', 'tests.canvas_corpus_history_live_app'], {
        cwd:root,
        env:{...process.env, PYTHONPATH:path.join(root, 'backend'),
            CORPUS_TEST_PASSWORD:randomBytes(24).toString('hex')},
        stdio:['ignore', 'pipe', 'pipe'],
    });
    let browser;
    try {
        const app = await fixture(server);
        const base = `http://127.0.0.1:${app.port}`;
        const cli = path.join(temporary, 'reroll.pyz');
        const installer = await fetch(`${base}/api/agent/installer/reroll.pyz`);
        assert.equal(installer.status, 200);
        await fs.writeFile(cli, Buffer.from(await installer.arrayBuffer()));
        const runCli = async args => JSON.parse((await promisify(execFile)(python, ['-I', cli, ...args, '--json'], {
            env:{...process.env, REROLL_URL:base, REROLL_AGENT_TOKEN:app.token,
                REROLL_LANGUAGE:'en', XDG_CONFIG_HOME:path.join(temporary, 'config')},
            timeout:15000,
        })).stdout);
        const cliResult = await runCli(['search', '瓷灯笼', '--kind', 'solutions', '--succeeded-only']);
        assert.equal(cliResult.total, 1);
        assert.equal(cliResult.items[0].prompt, app.prompt);
        const media = cliResult.items[0].references[0];
        const downloaded = await runCli(['media', media.media_id, '--canvas', media.canvas_id,
            '--output', path.join(temporary, 'references')]);
        assert.equal((await fs.readFile(downloaded.files[0])).subarray(1, 4).toString(), 'PNG');

        browser = await chromium.launch({headless:true, args:['--use-mock-keychain'],
            executablePath:process.env.SMART_CANVAS_BROWSER || (process.platform === 'darwin'
                ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)});
        const session = await browser.newContext({viewport:{width:1280,height:800}});
        const failedStatic = [];
        session.on('response', response => {
            const {origin,pathname} = new URL(response.url());
            if(origin === base && pathname.startsWith('/static/') && response.status() >= 400) {
                failedStatic.push(`${response.status()} ${pathname}`);
            }
        });
        await session.addCookies([{name:'ic_session', value:app.cookie, url:base}]);
        let providerRequests = 0;
        await session.route(/\/api\/(generate|canvas-(image|video|llm)-tasks|agent\/v1\/(image|video)-runs)/, route => {
            if(route.request().method() !== 'POST') return route.continue();
            providerRequests += 1;
            return route.abort('blockedbyclient');
        });
        const page = await session.newPage();
        const errors = [], syncEvents = [];
        page.on('pageerror', error => errors.push(error.message));
        page.on('websocket', socket => {
            if(!socket.url().includes('/ws/canvases/')) return;
            socket.on('framesent', ({payload}) => {
                const msg = JSON.parse(payload);
                if(msg.type === 'canvas_mutation') syncEvents.push(['sent', msg.operation.base_revision]);
            });
            socket.on('framereceived', ({payload}) => {
                const msg = JSON.parse(payload);
                if(['canvas_snapshot', 'canvas_mutation', 'mutation_rejected'].includes(msg.type)){
                    syncEvents.push([msg.type, msg.revision, msg.code, msg.message]);
                }
            });
            socket.on('socketerror', message => syncEvents.push(['error', message]));
        });
        const url = `${base}/static/smart-canvas.html?id=history-target`;
        const ready = view => view.waitForFunction(() => window.SmartCanvasModules?.canvasPersistence?.online());
        async function checkpoint() {
            try {
                await page.evaluate(() => canvasPersistence.checkpoint({timeout:8000}));
            } catch(error) {
                const status = await page.evaluate(() => canvasPersistence.status());
                throw new Error(JSON.stringify({status, events:syncEvents.slice(-12), errors}), {cause:error});
            }
        }
        await page.goto(url, {waitUntil:'domcontentloaded'});
        await ready(page);
        await page.evaluate(() => window.StudioI18n.set('en'));
        const panel = page.locator('#promptTemplatePanel');
        const history = page.locator('#canvasCorpusHistory');
        const closed = () => page.waitForFunction(() => !promptTemplateDialog.open && promptTemplateDialog.dataset.motionState === 'closed');
        const search = history.getByRole('searchbox');
        const result = history.locator('article').filter({hasText:'fixture-ceramic'});
        async function openHistory(trigger) {
            await page.locator(trigger).click();
            await panel.getByRole('button', {name:'History',exact:true}).click();
            await search.waitFor({state:'visible'});
        }
        await openHistory('#promptTemplateDockToggle');
        await search.fill('Private specimen');
        await history.getByText('No matching results', {exact:true}).waitFor();
        await search.fill('瓷灯笼');
        await result.getByText('Studio archive', {exact:true}).waitFor();
        assert.equal(await result.locator('p.prompt').textContent(), app.prompt);
        await result.locator('img').evaluate(img => img.decode());
        const popup = page.waitForEvent('popup');
        await result.getByRole('link', {name:'Studio archive'}).click();
        const source = await popup;
        await ready(source);
        await source.waitForFunction(() => selectedId === 'finished');
        await source.close();
        if(process.env.REROLL_CORPUS_SCREENSHOT) await page.screenshot({path:process.env.REROLL_CORPUS_SCREENSHOT});
        await result.getByRole('button', {name:'Add prompt node',exact:true}).click();
        await closed();
        await page.waitForFunction(prompt => nodes.some(node => node.type === 'smart-prompt' && node.text === prompt), app.prompt);
        await checkpoint();

        await openHistory('#promptTemplateDockToggle');
        await result.getByRole('button', {name:/Insert result/}).click();
        await closed();
        await page.waitForFunction(url => nodes.some(node => node.images?.some(media => media.url === url)), app.output_url);
        await checkpoint();
        await openHistory('#promptTemplateDockToggle');
        await result.getByRole('button', {name:/Insert reference/}).click();
        await closed();
        await page.waitForFunction(url => nodes.some(node => node.images?.some(
            media => media.url === url && media.sourceCanvasId === 'history-source')), app.reference_url);
        await checkpoint();

        await page.evaluate(() => {
            const box = nodeRect(nodes.find(node => node.id === 'composer-target'));
            window.SmartCanvasModules.viewportSelection.viewport.centerOn({
                x:box.x + box.width / 2, y:box.y + box.height / 2,
            });
        });
        await page.locator('.image-node[data-id="composer-target"]').click();
        const input = page.locator('#promptInput');
        await input.waitFor({state:'visible'});
        const picker = page.locator('#mentionPicker[open]');
        await input.evaluate(element => element.addEventListener('input', event => {
            window.corpusLastInput = {type:event.inputType,data:event.data,composing:event.isComposing};
        }));
        await input.click();
        await input.fill('需要');
        await input.press('End');
        await page.evaluate(() => {
            const viewportApi = window.SmartCanvasModules.viewportSelection.viewport;
            const anchor = promptInput.closest('.composer-card').getBoundingClientRect();
            const center = viewportApi.center();
            viewportApi.centerOn({x:center.x, y:center.y + (anchor.top - 24) / viewport.scale});
        });
        await page.keyboard.insertText('／');
        try {
            await picker.locator('[part="surface"]').waitFor({state:'visible',timeout:6000});
            await page.waitForFunction(() => {
                const anchor = promptInput.closest('.composer-card').getBoundingClientRect();
                const menu = mentionPicker.surface.getBoundingClientRect();
                return anchor.top < 50 && menu.top >= anchor.bottom && menu.bottom <= innerHeight && menu.height >= 60;
            }, null, {timeout:6000});
        } catch (error) {
            const state = await page.evaluate(() => ({
                text:promptInput.innerText, before:textBeforeCaret(promptInput), input:window.corpusLastInput,
                trigger:promptQuickTriggerAtCaret(promptInput), active:document.activeElement?.id,
                open:mentionPicker.hasAttribute('open'), libraryCount:promptLibraries.length,
                editable:promptInput.isContentEditable,
                menu:mentionPicker.surface.getBoundingClientRect().toJSON(),
                anchor:promptInput.closest('.composer-card').getBoundingClientRect().toJSON(),
            }));
            throw new Error(JSON.stringify({state,errors}), {cause:error});
        }
        await page.keyboard.insertText('Rimfall4321');
        await page.waitForFunction(() => mentionPicker.items.length === 1 && mentionPicker.items[0].label === 'Rimfall4321 lighting preset');
        await input.press('Enter');
        assert.equal(await page.evaluate(() => promptAuthoring.plainText(promptInput).trim()), '需要Soft blue rim light.');
        await input.fill('参考');
        await input.press('End');
        await page.keyboard.insertText('@');
        await picker.locator('[part="surface"]').waitFor({state:'visible'});
        await input.press('Escape');
        await picker.waitFor({state:'detached'});
        await input.fill('https:');
        await input.press('End');
        await page.keyboard.insertText('/');
        assert.equal(await picker.count(), 0);
        await input.fill('editor');
        await input.press('End');
        await page.keyboard.insertText('@');
        assert.equal(await picker.count(), 0);

        await input.fill('Custom prompt.');
        await openHistory('#composerTemplateBtn');
        await result.getByRole('button', {name:'Use prompt',exact:true}).click();
        await closed();
        await page.waitForFunction(() => document.activeElement === promptInput);
        assert.equal(await page.evaluate(() => promptAuthoring.plainText(promptInput)), `Custom prompt.\n\n${app.prompt}`);

        // The editor applies incoming revisions once the prompt field loses focus.
        await page.locator('#promptTemplateDockToggle').click();
        await checkpoint();
        await panel.locator('[data-library-id="canvas"]').click();
        await panel.getByRole('button', {name:'Make shared',exact:true}).click();
        await panel.getByRole('heading', {name:'Make this prompt shared'}).waitFor();
        const promotion = page.waitForResponse(response => response.url().endsWith('/prompt-templates/promote-fixture/promote'));
        await panel.locator('[data-promotion-save]').click();
        const promoted = await promotion;
        assert.equal(promoted.status(), 200, `Promotion returned ${await promoted.text()}`);
        await panel.locator('[data-promotion-save]').waitFor({state:'hidden'});
        const library = await page.request.get(`${base}/api/prompt-libraries`);
        assert.ok((await library.json()).library.common.items.some(item => item.name === 'Rimfall4321 lighting preset'));

        await page.reload();
        await ready(page);
        const persisted = await page.evaluate(({prompt,output}) => ({
            prompt:nodes.some(node => node.type === 'smart-prompt' && node.text === prompt),
            output:nodes.some(node => node.images?.some(media => media.url === output)),
            draft:nodes.find(node => node.id === 'composer-target')?.promptDraftText,
        }), {prompt:app.prompt, output:app.output_url});
        assert.deepEqual(persisted, {prompt:true, output:true, draft:`Custom prompt.\n\n${app.prompt}`});

        await page.evaluate(() => window.StudioI18n.set('zh'));
        await page.setViewportSize({width:430,height:760});
        await page.locator('#promptTemplateDockToggle').click();
        await panel.getByRole('button', {name:'历史方案',exact:true}).click();
        await history.getByRole('searchbox', {name:'搜索历史方案'}).waitFor();
        assert.equal(await history.evaluate(element => element.scrollWidth <= element.clientWidth), true);
        assert.deepEqual(errors, []);
        assert.deepEqual(failedStatic, []);
        assert.equal(providerRequests, 0);
        console.log('PASS: distributed CLI search/download, browser History search, source link, prompt/output/reference persistence, full-width trigger, URL/email guards, shared promotion and bilingual controls');
    } finally {
        try {
            if(browser) await browser.close();
        } finally {
            server.kill();
            await new Promise(resolve => {
                if(server.exitCode !== null || server.signalCode !== null) resolve();
                else server.once('exit', resolve);
            });
            await fs.rm(temporary, {recursive:true, force:true});
        }
    }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
