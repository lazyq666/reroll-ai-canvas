const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {existsSync} = require('node:fs');
const {test} = require('node:test');
const {chromium} = require('playwright');

async function openCanvas(t) {
    const server = spawn(process.env.PYTHON || 'python3.12', ['tests/smart_canvas_manual_server.py'], {
        env:{...process.env, SMART_CANVAS_PORT:'0', SMART_CANVAS_BATCH_FIXTURE:'1'},
        stdio:['ignore','pipe','inherit']
    });
    t.after(() => {
        if(server.exitCode === null && server.signalCode === null) server.kill();
    });
    const [startup] = await once(server.stdout,'data');
    const url = startup.toString().match(/http:\/\/\S+/)?.[0];
    assert.ok(url, startup.toString());
    const browser = await chromium.launch({executablePath:process.env.SMART_CANVAS_BROWSER
        || (existsSync(chromium.executablePath()) ? chromium.executablePath()
            : '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')});
    t.after(() => browser.close());
    const page = await browser.newPage({viewport:{width:1440,height:1000}});
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const consoleErrors = [];
    page.on('response', response => {
        if(response.status() >= 400) consoleErrors.push(`${response.status()} ${new URL(response.url()).pathname}`);
    });
    page.on('console', message => {
        if(message.type() === 'error') consoleErrors.push(message.text());
    });
    t.after(() => assert.deepEqual(errors, []));
    page.setDefaultTimeout(20000);
    await page.route('**/*', route => {
        if(new URL(route.request().url()).origin === new URL(url).origin) return route.continue();
        return route.abort();
    });
    await page.goto(url);
    try {
        await page.waitForFunction(() => typeof nodes !== 'undefined'
            && nodes.some(node => node.id === 'batch-group') && canvasPersistence.online());
    } catch(error) {
        const phase = await page.locator('html').getAttribute('data-canvas-opening-phase');
        throw new Error(`Could not open mock canvas (${page.url()}, phase ${phase}): ${[...errors,...consoleErrors].join(', ')}`, {cause:error});
    }
    await page.evaluate(() => window.StudioI18n.set('en'));
    return page;
}

async function openGroupBatch(page) {
    const group = page.locator('.image-node[data-id="batch-group"]');
    await group.click({position:{x:12,y:16}});
    await page.locator('[data-smart-group-action="batch"]').click();
    await page.locator('#smartCanvasBatch').waitFor();
}
async function pickSecondModel(page) {
    await page.locator('[data-batch-model]').nth(1).check();
    await page.waitForFunction(() => !document.querySelector('[data-batch-count]').disabled);
}
async function pastePrompts(page, text) {
    await page.locator('[data-batch-prompt]').first().fill('');
    await page.locator('[data-batch-prompt]').first().evaluate((el,value) => {
        const data = new DataTransfer();
        data.setData('text/plain',value);
        el.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}));
    },text);
}
async function status(page, expected) {
    try {
        await page.waitForFunction(value => document.querySelector('[data-batch-status]')?.textContent === value,expected);
    } catch(error) {
        const current = await page.locator('[data-batch-status]').textContent();
        throw new Error(`Expected "${expected}", got "${current}"`,{cause:error});
    }
}

test('group prefill, canvas picking, upload and editing update the combination count', {timeout:60000}, async t => {
    const page = await openCanvas(t);
    await openGroupBatch(page);
    assert.ok(await page.locator('[data-batch-picker]').isHidden());
    assert.equal(await page.locator('[data-batch-image]:checked').count(),3);
    assert.equal(await page.locator('[data-batch-prompt]').count(),2);
    await pickSecondModel(page);
    const formula = page.locator('[data-batch-formula]');
    assert.equal(await formula.innerText(),'3 images × 2 prompts × 2 models = 12 images');
    await page.locator('[data-batch-count]').selectOption('2');
    assert.equal(await formula.innerText(),'3 images × 2 prompts × 2 models × 2 = 24 images');
    await page.locator('[data-batch-action="pick-images"]').click();
    await page.locator('[data-batch-search]').fill('Extra reference');
    await page.locator('[data-batch-add-image]').check();
    assert.equal(await page.locator('[data-batch-image]:checked').count(),4);
    await page.locator('[data-batch-action="pick-images"]').click();
    await page.locator('[data-batch-files]').setInputFiles('static/images/test/fixture.svg');
    await page.waitForFunction(() => document.querySelectorAll('[data-batch-image]:checked').length === 5);
    await page.locator('[data-batch-image]').first().uncheck();
    await page.locator('[data-batch-remove-prompt]').last().click();
    await pastePrompts(page,'Ink wash\r\n\r\nOil');
    assert.deepEqual(await page.locator('[data-batch-prompt]').evaluateAll(els => els.map(el => el.value)),['Ink wash','Oil']);
    await page.locator('[data-batch-use-prompt]').last().uncheck();
    assert.equal(await formula.innerText(),'4 images × 1 prompt × 2 models × 2 = 16 images');
    await page.locator('[data-batch-mode]').selectOption('none');
    assert.match(await formula.innerText(), /^1 text-only input × 1 prompt/);
    await page.evaluate(() => {
        window.StudioTheme.set('dark');
        window.StudioI18n.set('zh');
    });
    await page.setViewportSize({width:393,height:760});
    const fit = await page.locator('#smartCanvasBatch').evaluate(panel => ({
        scrollWidth:panel.scrollWidth, width:panel.clientWidth, top:panel.getBoundingClientRect().top
    }));
    assert.ok(fit.width >= fit.scrollWidth && fit.top >= 0, JSON.stringify(fit));
    await page.locator('[data-batch-image]').first().check();
    const runButton = await page.locator('[data-batch-action="start"]').boundingBox();
    assert.ok(runButton && runButton.y + runButton.height <= 760);
});

async function mockGeneration(page, responseFor=()=>null) {
    const requests = [];
    const tasks = new Map();
    let allowFinish = false;
    await page.route(/\/api\/canvas-image-tasks(?:\/[^?]*)?$/, async route => {
        const request = route.request();
        if(request.method() === 'POST') {
            const payload = request.postDataJSON();
            requests.push(payload);
            const task = `mock-${requests.length}`;
            const result = responseFor(payload,requests) || {};
            const images = Array.from({length:result.count ?? payload.n}, (_,index) => ({
                url:`/static/images/test/fixture.svg#${task}-${index}`,
                kind:'image', natural_w:1024, natural_h:576
            }));
            tasks.set(task, result.error ? {status:'failed',error:result.error}
                : {status:'succeeded',result:{image_items:images}});
            return route.fulfill({json:{task_id:task,actor_id:'manual-test',status:'running'}});
        }
        const task = tasks.get(new URL(request.url()).pathname.split('/').pop());
        assert.ok(task,'Unknown mock image task');
        return route.fulfill({json:allowFinish ? task : {status:'running'}});
    });
    return {requests,finish() { allowFinish = true; }};
}

function resultNodes(page) {
    return page.evaluate(() => nodes.filter(node => node.batchImage).map(node => ({
        id:node.id, model:node.runSettings.model, prompt:node.runPrompt,
        box:nodeRect(node), output:node.images?.[0]?.url || ''
    })));
}
function overlaps(a,b) {
    return a.x < b.x+b.width && a.x+a.width > b.x && a.y < b.y+b.height && a.y+a.height > b.y;
}
function uniqueRequests(requests) {
    return [...new Set(requests.map(item => JSON.stringify([item.prompt,item.model,item.n])))].sort();
}
async function waitRequestCount(page, requests, count) {
    await new Promise((resolve,reject) => {
        const timeout = setTimeout(() => {
            page.off('requestfinished',check);
            reject(new Error(`Expected ${count} submissions, got ${requests.length}`));
        },10000);
        function check() {
            if(requests.length < count) return;
            clearTimeout(timeout);
            page.off('requestfinished',check);
            resolve();
        }
        page.on('requestfinished',check);
        check();
    });
}

test('in-canvas runs reserve a clear grid and retry only missing results', {timeout:90000}, async t => {
    const page = await openCanvas(t);
    const mock = await mockGeneration(page,(item,requests) => {
        const first = requests.filter(request => request.prompt === item.prompt && request.model === item.model).length === 1;
        if(!first || item.model !== 'mock-image-2') return null;
        return item.prompt === 'Watercolor' ? {count:1} : {error:'Mock failure'};
    });
    const obstacles = await page.evaluate(() => nodes.filter(node => ['batch-group','batch-extra','legacy-loop'].includes(node.id)).map(nodeRect));
    const viewpoint = await page.evaluate(() => ({x:viewport.x,y:viewport.y}));
    await openGroupBatch(page);
    await pickSecondModel(page);
    await page.locator('[data-batch-mode]').selectOption('group');
    await page.locator('[data-batch-count]').selectOption('2');
    await page.locator('[data-batch-ratio]').selectOption('16:9');
    await page.locator('[data-batch-resolution]').selectOption('2K');
    await page.locator('[data-batch-action="start"]').click();
    await status(page,'0 / 8 complete');
    await waitRequestCount(page,mock.requests,3);
    assert.equal(mock.requests.length,3);
    await page.waitForFunction(previous => viewport.x !== previous.x || viewport.y !== previous.y,viewpoint);
    const reserved = await resultNodes(page);
    assert.equal(reserved.length,8);
    assert.ok(reserved.every((node,index) => obstacles.every(box => !overlaps(box,node.box))
        && reserved.slice(index + 1).every(other => !overlaps(other.box,node.box))));
    assert.ok(Math.max(...reserved.filter(node => node.model === 'mock-image-1').map(node => node.box.y))
        < Math.min(...reserved.filter(node => node.model === 'mock-image-2').map(node => node.box.y)));
    mock.finish();
    await status(page,'5 / 8 complete · 3 failed');
    assert.equal(mock.requests.length,4);
    assert.equal(uniqueRequests(mock.requests).length,4);
    for(const request of mock.requests) {
        assert.equal(request.n,2);
        assert.equal(request.reference_images.length,3);
        assert.equal(request.target_aspect_ratio,'16:9');
        assert.equal(request.resolution_tier,'2K');
    }
    const originals = (await resultNodes(page)).filter(node => node.output);
    await page.locator('[data-batch-failures] li').filter({hasText:'Watercolor'}).locator('[data-batch-retry]').click();
    await status(page,'6 / 8 complete · 2 failed');
    assert.deepEqual(uniqueRequests(mock.requests.slice(4)),['["Watercolor","mock-image-2",1]']);
    await page.locator('[data-batch-action="retry-all"]').click();
    await status(page,'8 / 8 complete');
    assert.deepEqual(uniqueRequests(mock.requests.slice(5)),['["Graphite","mock-image-2",2]']);
    const completed = await resultNodes(page);
    assert.equal(new Set(completed.map(node => node.output)).size,8);
    for(const original of originals) assert.equal(completed.find(node => node.id === original.id).output,original.output);
    assert.deepEqual(completed.map(({id,box}) => ({id,x:box.x,y:box.y})),
        reserved.map(({id,box}) => ({id,x:box.x,y:box.y})));
    await page.locator('[data-batch-result-prompt]').first().waitFor();
    assert.ok(await page.locator('.canvas-batch-result-badges .image-model-metadata-name').count());
});

test('the create menu can cancel text-only work and group successful results', {timeout:90000}, async t => {
    const page = await openCanvas(t);
    const mock = await mockGeneration(page);
    await page.mouse.click(1350,620,{button:'right'});
    await page.locator('#createMenu ic-menu-item[value="canvas-batch"]').click();
    await page.locator('#smartCanvasBatch').waitFor();
    assert.equal(await page.locator('[data-batch-image]').count(),0);
    await pastePrompts(page,'One\nTwo\nThree\nFour\nFive');
    await page.locator('[data-batch-layout]').selectOption('group');
    await page.locator('[data-batch-action="start"]').click();
    await waitRequestCount(page,mock.requests,3);
    const cancel = page.locator('[data-batch-action="cancel"]');
    assert.equal(await page.getByText("Cannot read properties of null (reading 'focus')",{exact:true}).count(),0);
    assert.equal(await cancel.evaluate(button => button.matches(':focus-within')),true);
    const close = page.locator('[data-batch-action="close"]');
    await close.click();
    await page.locator('[data-batch-action="resume"]').click();
    assert.equal(await close.evaluate(button => button.matches(':focus-within')),true);
    await cancel.click();
    await status(page,'0 / 5 complete · 2 cancelled');
    mock.finish();
    await status(page,'3 / 5 complete · 2 cancelled');
    assert.equal(mock.requests.length,3);
    assert.ok(mock.requests.every(request => request.n === 1 && request.reference_images.length === 0));
    const ids = await page.evaluate(() => nodes.find(node => node.type === 'smart-group' && node.title === 'Batch results')?.items);
    assert.deepEqual(new Set(ids),new Set((await resultNodes(page)).map(node => node.id)));
    assert.equal(ids.length,3);
});

test('mixed selection keeps the merge command, and legacy splitter and loop still run', {timeout:90000}, async t => {
    const page = await openCanvas(t);
    const mock = await mockGeneration(page);
    mock.finish();
    const extra = page.locator('.image-node[data-id="batch-extra"]');
    const prompt = page.locator('.image-node[data-id="legacy-input"]');
    await extra.click({position:{x:12,y:16}});
    await prompt.click({position:{x:12,y:16},modifiers:['Shift']});
    await page.locator('[data-smart-multi-action="generate"]').waitFor();
    await page.locator('[data-smart-multi-action="batch"]').click();
    assert.equal(await page.locator('[data-batch-image]:checked').count(),1);
    assert.equal(await page.locator('[data-batch-prompt]').first().inputValue(),'Legacy one;Legacy two');
    await page.locator('[data-batch-action="close"]').click();

    const splitter = page.locator('.image-node[data-id="legacy-splitter"]');
    assert.deepEqual(await splitter.locator('.prompt-node-segment p').allTextContents(),['Legacy one','Legacy two']);
    await page.locator('[data-loop-run="legacy-loop"]').click();
    await waitRequestCount(page,mock.requests,2);
    assert.deepEqual(mock.requests.map(request => request.prompt),['Legacy one','Legacy two']);
    await page.waitForFunction(() => nodes.filter(node => node.loopSourceId === 'legacy-loop'
        && node.images?.some(image => image?.url)).length === 2);
});

test('a grid by input uses each model’s compatible settings when there is no overlap', {timeout:90000}, async t => {
    const page = await openCanvas(t);
    await page.route('**/api/model-capabilities?*', async route => {
        const query = new URL(route.request().url()).searchParams;
        const model = query.get('model');
        if(query.get('operation') !== 'image.edit' || !['mock-image-1','mock-image-2'].includes(model)){
            return route.continue();
        }
        const original = await (await route.fetch()).json();
        const [ratio,resolution] = model === 'mock-image-1' ? ['1:1','1K'] : ['16:9','2K'];
        original.parameters.aspect_ratio.values = [ratio];
        original.parameters.resolution_tier.values = [resolution];
        Object.assign(original.media_contract,{
            aspect_ratios:[ratio],resolution_tiers:[resolution],default_resolution_tier:resolution
        });
        return route.fulfill({json:original});
    });
    const mock = await mockGeneration(page);
    mock.finish();
    await openGroupBatch(page);
    await pickSecondModel(page);
    await page.locator('[data-batch-mode]').selectOption('group');
    await page.locator('[data-batch-layout]').selectOption('input');
    await page.waitForFunction(() => document.querySelector('[data-batch-ratio]').selectedOptions[0]?.text === 'Model defaults');
    await page.locator('[data-batch-action="start"]').click();
    await status(page,'4 / 4 complete');
    const payloads = mock.requests.map(request => [request.model,request.target_aspect_ratio,request.resolution_tier]);
    assert.deepEqual(payloads.filter(values => values[0] === 'mock-image-1'),[['mock-image-1','1:1','1K'],['mock-image-1','1:1','1K']]);
    assert.deepEqual(payloads.filter(values => values[0] === 'mock-image-2'),[['mock-image-2','16:9','2K'],['mock-image-2','16:9','2K']]);
    const results = await resultNodes(page);
    const rows = new Map(results.map(node => [node.prompt,results.filter(other => other.prompt === node.prompt)]));
    assert.deepEqual([...rows.values()].map(row => new Set(row.map(node => node.box.y)).size),[1,1]);
    assert.equal(new Set(results.map(node => node.box.y)).size,2);
});

test('removing a queued slot leaves its peer runnable and a late result needs no retry', {timeout:90000}, async t => {
    const page = await openCanvas(t);
    const mock = await mockGeneration(page,request => request.prompt === 'One' ? {count:1} : null);
    await page.mouse.click(1350,620,{button:'right'});
    await page.locator('#createMenu ic-menu-item[value="canvas-batch"]').click();
    await pastePrompts(page,'One\nTwo\nThree\nFour');
    await page.locator('[data-batch-count]').selectOption('2');
    await page.locator('[data-batch-action="start"]').click();
    await waitRequestCount(page,mock.requests,3);
    await page.evaluate(() => {
        const slot = nodes.find(node => node.batchImage && node.runPrompt === 'Four');
        canvasMutation.remove({nodeIds:[slot.id]});
    });
    mock.finish();
    await status(page,'6 / 8 complete · 1 failed · 1 cancelled');
    assert.equal(mock.requests.find(request => request.prompt === 'Four')?.n,1);
    await page.evaluate(() => {
        const slot = nodes.find(node => node.batchImage && node.runPrompt === 'One' && !node.images?.length);
        window.SmartCanvasModules.generationOutput.apply({
            node:slot,kind:'image',strategy:'task',taskId:'mock-1',
            outputs:[{url:'/static/images/test/fixture.svg#late',kind:'image'}]
        });
        render();
    });
    await page.locator('[data-batch-action="retry-all"]').click();
    await status(page,'7 / 8 complete · 1 cancelled');
    assert.equal(mock.requests.length,4);
    assert.equal((await resultNodes(page)).filter(node => node.output.endsWith('#late')).length,1);
});
