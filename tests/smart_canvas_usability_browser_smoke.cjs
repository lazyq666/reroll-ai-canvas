const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {after, before, test} = require('node:test');
const {launchBrowser, makeTestPngBuffer} = require('./e2e/helpers.cjs');

const root = path.resolve(__dirname, '..');
const origin = 'http://canvas-usability.local';
const canvasId = 'canvas-usability';
const sampleImage = makeTestPngBuffer(480, 320);
const sampleImageUrl = '/assets/studio-fixture.png';
const promptNodes = [
    {id:'first', type:'smart-prompt', x:180, y:150, text:'First prompt'},
    {id:'second', type:'smart-prompt', x:660, y:150, text:'Second prompt'},
];
let browser;

before(async () => { browser = await launchBrowser(); });
after(async () => { await browser?.close(); });

async function openCanvas(t, {nodes=[], connections=[], logs=[], dock='left', width=1440, language='zh'}={}) {
    const context = await browser.newContext({viewport:{width, height:900}});
    t.after(() => context.close());
    await context.addInitScript(value => localStorage.setItem('smartCanvasDockPosition', value), dock);
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    t.after(() => assert.deepEqual(errors, []));
    const document = {id:canvasId, title:'Usability test', project:'default', revision:1,
        nodes, connections, settings:{}, viewport:{x:0, y:0, scale:1}};
    await page.routeWebSocket('**/*', () => {});
    await page.route('**/*', route => {
        const url = new URL(route.request().url());
        if(url.origin !== origin) return route.abort();
        const pathname = url.pathname;
        if(pathname === `/api/canvases/${canvasId}/open`){
            return route.fulfill({contentType:'application/x-ndjson', body:[
                {type:'canvas_outline', canvas_id:canvasId, revision:document.revision, nodes},
                {type:'canvas_document', canvas:document},
            ].map(value => JSON.stringify(value)).join('\n')});
        }
        if(pathname === '/api/auth/me') return route.fulfill({json:{user:{id:'test-user', role:'admin'}}});
        if(pathname === `/api/canvases/${canvasId}/logs`) return route.fulfill({json:{logs}});
        if(pathname === '/api/ai/upload'){
            return route.fulfill({json:{files:[{url:sampleImageUrl, kind:'image', natural_w:480, natural_h:320}]}});
        }
        if(pathname === '/api/media-preview' || pathname === sampleImageUrl){
            return route.fulfill({contentType:'image/png', body:sampleImage});
        }
        if(pathname.startsWith('/api/') || pathname === '/favicon.ico') return route.fulfill({json:{}});
        const file = path.resolve(root, `.${pathname}`);
        if(file.startsWith(path.join(root, 'static') + path.sep) && fs.statSync(file, {throwIfNoEntry:false})?.isFile()){
            return route.fulfill({path:file});
        }
        return route.fulfill({status:404});
    });
    await page.goto(`${origin}/static/smart-canvas.html?id=${canvasId}`);
    await page.locator('html[data-canvas-opening-phase="ready"]').waitFor({state:'attached'});
    await page.evaluate(value => window.StudioI18n.set(value), language);
    return page;
}

async function capture(page, name) {
    const directory = process.env.SMART_CANVAS_USABILITY_SCREENSHOTS;
    if(!directory) return;
    fs.mkdirSync(directory, {recursive:true});
    await page.screenshot({path:path.join(directory, `${name}.png`), animations:'disabled'});
}

test('The + button opens the create menu from either dock position', async t => {
    for(const [dock,width,language] of [['left',1440,'zh'], ['left',390,'zh'], ['left',390,'en'], ['bottom',320,'en']]){
        const page = await openCanvas(t, {dock,width,language});
        const toolbar = page.locator(`#smartCanvasDock[data-position="${dock}"]`);
        const bounds = await toolbar.boundingBox();
        assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width);
        for(const button of await page.locator('#smartCanvasEmptyActions ic-button').all()){
            const box = await button.boundingBox();
            assert.ok(box.x >= bounds.x + bounds.width || box.y + box.height <= bounds.y);
        }
        await capture(page, `empty-${dock}-${width}-${language}`);
        const addButton = toolbar.locator('#smartCreateNodeToggle');
        const label = await addButton.getAttribute('label');
        const tooltip = page.locator(`ic-tooltip[open][content=${JSON.stringify(label)}]`);
        await addButton.hover();
        await tooltip.waitFor({state:'attached'});
        await addButton.click();
        const menu = page.locator('#createMenu[open]');
        await menu.locator('[value="prompt"]').waitFor({state:'visible'});
        assert.equal(await menu.locator('[value="paste"]').isVisible(), false);
        assert.equal(await menu.locator('[value="batch-import"]').isVisible(), false);
        assert.equal(await tooltip.count(), 0);
        if(process.env.SMART_CANVAS_USABILITY_SCREENSHOTS){
            await page.locator('#createMenu[open][data-motion-state="open"]').waitFor({state:'attached'});
            await capture(page, `create-menu-${dock}-${width}-${language}`);
        }
        await menu.locator('[value="prompt"]').click();
        await page.locator('#world .prompt-smart-node').waitFor({state:'visible'});
        await page.mouse.click(150, 140, {button:'right'});
        await menu.locator('[value="batch-import"]').waitFor({state:'visible'});
    }
});

test('An empty canvas offers uploads, prompts and generation until the first node is added', async t => {
    const page = await openCanvas(t);
    const actions = page.locator('#smartCanvasEmptyActions');
    await actions.waitFor({state:'visible'});
    const [chooser] = await Promise.all([
        page.waitForEvent('filechooser'),
        actions.locator('[data-create="upload-image"]').click(),
    ]);
    assert.equal(await chooser.element().getAttribute('accept'), 'image/*');
    await chooser.setFiles({name:'first-image.png', mimeType:'image/png', buffer:sampleImage});
    await page.locator('#world .image-node img').waitFor({state:'visible'});
    await actions.waitFor({state:'hidden'});
    await page.locator('#shell').focus();
    await page.keyboard.press('Delete');
    await actions.waitFor({state:'visible'});

    for(const [action, nodeClass] of [['prompt', 'prompt-smart-node'], ['generate', 'image-node']]){
        await actions.locator(`[data-create="${action}"]`).click();
        await page.locator(`#world .${nodeClass}`).waitFor({state:'visible'});
        await actions.waitFor({state:'hidden'});
        await page.locator('#shell').focus();
        await page.keyboard.press('Delete');
        await actions.waitFor({state:'visible'});
    }
});

test('Command+/ and Control+/ open the canvas shortcut dialog', async t => {
    const page = await openCanvas(t);
    const dialog = page.locator('#smartShortcutDialog[open]');
    for(const modifier of ['Meta', 'Control']){
        await page.locator('#shell').focus();
        await page.keyboard.press(`${modifier}+/`);
        await dialog.waitFor({state:'attached'});
        if(modifier === 'Meta' && process.env.SMART_CANVAS_USABILITY_SCREENSHOTS){
            await page.locator('#smartShortcutDialog[open][data-motion-state="open"]').waitFor({state:'attached'});
            await capture(page, 'shortcut-guide');
        }
        await page.keyboard.press('Escape');
        await dialog.waitFor({state:'detached'});
    }
});

test('The shortcut guide matches wheel panning and modifier-wheel zoom', async t => {
    const page = await openCanvas(t);
    await page.locator('#shell').focus();
    await page.keyboard.press('Control+/');
    const dialog = page.locator('#smartShortcutDialog[open]');
    await dialog.locator('[data-shortcut-row]:has([data-i18n="smart.shortcutPan"])').waitFor({state:'visible'});
    assert.equal(await dialog.locator('[data-shortcut-row]:has([data-i18n="smart.shortcutZoom"]) kbd[data-shortcut-key="primary"]').count(), 1);
    await page.keyboard.press('Escape');
    await dialog.waitFor({state:'detached'});

    const transform = () => page.locator('#world').evaluate(element => {
        const matrix = new DOMMatrix(getComputedStyle(element).transform);
        return {scale:matrix.a, y:matrix.f};
    });
    await page.mouse.move(1100, 380);
    const before = await transform();
    await page.mouse.wheel(0, 100);
    const afterPan = await transform();
    assert.equal(afterPan.scale, before.scale);
    assert.ok(afterPan.y < before.y);
    for(const modifier of ['Control', 'Meta']){
        const beforeZoom = await transform();
        await page.keyboard.down(modifier);
        await page.mouse.wheel(0, -100);
        await page.keyboard.up(modifier);
        assert.ok((await transform()).scale > beforeZoom.scale);
    }
});

test('Command+A and Control+A select nodes, while editors, dialogs and drags keep control', async t => {
    const page = await openCanvas(t, {nodes:promptNodes});
    const selected = page.locator('#world .image-node.selected');
    for(const modifier of ['Meta', 'Control']){
        await page.mouse.click(900, 750);
        assert.equal(await selected.count(), 0);
        await page.keyboard.press(`${modifier}+a`);
        assert.equal(await selected.count(), 2);
    }

    await page.mouse.click(900, 750);
    await page.keyboard.press('Control+/');
    const dialog = page.locator('#smartShortcutDialog[open]');
    await dialog.waitFor({state:'attached'});
    await page.keyboard.press('Control+a');
    assert.equal(await selected.count(), 0);
    await page.keyboard.press('Escape');
    await dialog.waitFor({state:'detached'});

    const box = await page.locator('#world [data-id="first"]').boundingBox();
    await page.mouse.move(box.x + 14, box.y + 12);
    await page.mouse.down();
    await page.mouse.move(box.x + 35, box.y + 32);
    await page.keyboard.press('Control+a');
    await page.mouse.up();
    assert.equal(await page.locator('[data-id="second"].selected').count(), 0);

    await page.locator('#world [data-id="first"] .prompt-node-text').dblclick();
    await page.locator('#world [data-id="first"] .prompt-node-text[contenteditable="true"]').waitFor({state:'attached'});
    await page.keyboard.press('Control+a');
    await page.keyboard.press('Meta+a');
    await page.keyboard.press('Meta+/');
    assert.equal(await page.locator('[data-id="second"].selected').count(), 0);
    assert.equal(await dialog.count(), 0);
});

test('Shift-click toggles selected nodes, including under the multi-selection outline', async t => {
    const page = await openCanvas(t, {nodes:promptNodes});
    const selected = page.locator('#world .image-node.selected');
    const first = await page.locator('#world [data-id="first"]').boundingBox();
    const second = await page.locator('#world [data-id="second"]').boundingBox();
    await page.locator('#shell').focus();
    await page.keyboard.press('Meta+a');
    await page.keyboard.down('Shift');
    await page.mouse.click(first.x + 70, first.y + 12);
    assert.deepEqual(await selected.evaluateAll(nodes => nodes.map(node => node.dataset.id)), ['second']);
    await page.mouse.click(second.x + 70, second.y + 12);
    assert.equal(await selected.count(), 0);
    await page.mouse.click(first.x + 70, first.y + 12);
    assert.equal(await page.locator('[data-id="first"].selected').count(), 1);

    await page.mouse.down();
    await page.mouse.move(first.x + 130, first.y + 12);
    await page.mouse.move(first.x + 70, first.y + 12);
    await page.mouse.up();
    await page.keyboard.up('Shift');
    assert.equal(await page.locator('[data-id="first"].selected').count(), 1, 'A drag is not a click');
});

test('Command-drag and Control-drag can connect nodes and insert a Batch Run into a wire', async t => {
    for(const modifier of ['Meta', 'Control']){
        const page = await openCanvas(t, {nodes:[
            promptNodes[0],
            {id:'target', type:'smart-image', x:975, y:150, images:[]},
            {id:'batch', type:'smart-loop', x:530, y:490},
        ]});
        const start = await page.locator('#world [data-id="first"]').boundingBox();
        const target = await page.locator('#world [data-id="target"]').boundingBox();
        await page.keyboard.down(modifier);
        await page.mouse.move(start.x + 70, start.y + 12);
        await page.mouse.down();
        await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, {steps:10});
        await page.mouse.up();
        await page.keyboard.up(modifier);

        const wires = page.locator('svg.connection-layer [data-connection-key]');
        await wires.first().waitFor({state:'attached'});
        assert.equal(await wires.count(), 1);
        const original = await wires.first().getAttribute('data-connection-key');
        const midpoint = await wires.locator('.conn-line').evaluate(line => {
            const point = line.getPointAtLength(line.getTotalLength() / 2).matrixTransform(line.getScreenCTM());
            return {x:point.x, y:point.y};
        });
        const batch = await page.locator('#world [data-id="batch"]').boundingBox();
        await page.keyboard.down(modifier);
        await page.mouse.move(batch.x + 30, batch.y + 12);
        await page.mouse.down();
        await page.mouse.move(midpoint.x - batch.width / 2 + 30, midpoint.y - batch.height / 2 + 12, {steps:10});
        await page.mouse.up();
        await page.keyboard.up(modifier);
        await wires.nth(1).waitFor({state:'attached'});
        const keys = await wires.evaluateAll(items => items.map(item => item.dataset.connectionKey));
        assert.equal(keys.length, 2);
        assert.ok(!keys.includes(original), 'The original wire is replaced by two connections');
    }
});

test('Image Studio preserves an edited drawing, mask or crop when the mode switch is cancelled', async t => {
    const page = await openCanvas(t, {nodes:[{
        id:'sample', type:'smart-image', x:200, y:160,
        images:[{url:sampleImageUrl, name:'Fixture', kind:'image', natural_w:480, natural_h:320}],
    }]});
    await page.locator('#world [data-id="sample"] img').first().dblclick();
    await page.locator('#imageEditModal[open][data-source-state="original-ready"]').waitFor({state:'attached'});
    const confirm = page.locator('#imageStudioDiscardChanges[open]');
    const tab = mode => page.locator(`[data-image-edit-mode="${mode}"]`);
    const surface = page.locator('#editDrawCanvas');
    const pixels = () => surface.evaluate(canvas => canvas.toDataURL());
    const expectConfirmation = async (mode, draft, readDraft) => {
        await tab('preview').click();
        await confirm.waitFor({state:'attached'});
        if(process.env.SMART_CANVAS_USABILITY_SCREENSHOTS){
            await page.locator('#imageStudioDiscardChanges[open][data-motion-state="open"]').waitFor({state:'attached'});
            await capture(page, `image-studio-${mode}-discard`);
        }
        const cancel = confirm.locator('[data-cancel]');
        await cancel.click();
        await confirm.waitFor({state:'detached'});
        assert.equal(await tab(mode).getAttribute('aria-selected'), 'true');
        assert.deepEqual(await readDraft(), draft);

        await tab('preview').click();
        await confirm.locator('[data-confirm]').click();
        await tab('preview').and(page.locator('[aria-selected="true"]')).waitFor({state:'attached'});
    };

    for(const mode of ['brush','mask']){
        await tab(mode).click();
        await tab('preview').click();
        assert.equal(await confirm.count(), 0, 'An untouched mode can be left immediately');
        await tab(mode).click();
        const blank = await pixels();
        const box = await surface.boundingBox();
        await page.mouse.move(box.x + box.width * .3, box.y + box.height * .35);
        await page.mouse.down();
        await page.mouse.move(box.x + box.width * .6, box.y + box.height * .55, {steps:8});
        await page.mouse.up();
        const draft = await pixels();
        assert.notEqual(draft, blank);
        await expectConfirmation(mode, draft, pixels);
        await tab(mode).click();
        assert.equal(await pixels(), blank);
        await tab('preview').click();
    }

    await tab('crop').click();
    const crop = page.locator('#cropBox');
    const cropSize = () => crop.evaluate(el => [el.style.width, el.style.height]);
    const full = await cropSize();
    const handle = await crop.locator('[data-crop-handle="se"]').boundingBox();
    await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
    await page.mouse.down();
    await page.mouse.move(handle.x - 90, handle.y - 60, {steps:8});
    await page.mouse.up();
    const draft = await cropSize();
    assert.notDeepEqual(draft, full);
    await expectConfirmation('crop', draft, cropSize);
    await tab('crop').click();
    assert.deepEqual(await cropSize(), full);
});

test('Copy and undo feedback can appear while a generation failure stays visible', async t => {
    const page = await openCanvas(t, {nodes:promptNodes, language:'en'});
    const failure = page.locator('#generationFailureAlertQueue ic-alert');
    await page.evaluate(() => {
        reportLayerDecompositionFailure({node:nodes[0], task:{id:'fixture-run', status_code:502},
            message:'The test provider failed'});
    });
    await failure.waitFor({state:'visible'});
    const heading = await failure.getAttribute('heading');
    await page.locator('#shell').focus();
    await page.keyboard.press('Control+z');
    await page.locator('ic-toast').filter({hasText:'Nothing to undo'}).waitFor({state:'visible'});
    await page.keyboard.press('Control+a');
    await page.keyboard.press('Control+c');
    await page.locator('ic-toast').filter({hasText:/\bNodes copied: 2\b/}).waitFor({state:'visible'});
    await capture(page, 'alert-and-toast');
    assert.equal(await failure.getAttribute('heading'), heading);
    assert.ok(await failure.isVisible());
    await page.locator('ic-toast').filter({hasText:/\bNodes copied: 2\b/}).waitFor({state:'hidden'});
    assert.ok(await failure.isVisible());
});

test('Generation logs locate a live node and keep diagnostics available when the node is gone', async t => {
    const page = await openCanvas(t, {language:'en', nodes:[{
        id:'far-target', type:'smart-image', x:3500, y:1200, images:[],
    }], logs:[
        {id:'log-live', nodeId:'far-target', status:'failed', createdAt:Date.now(), prompt:'Locate the target', error:'Fixture error'},
        {id:'log-deleted', nodeId:'no-longer-here', status:'failed', createdAt:Date.now()-1000, prompt:'Deleted target', error:'Fixture error'},
    ]});
    await page.locator('#smartLogToggle').click();
    const dialog = page.locator('#smartLogModal[open]');
    const locate = dialog.locator('[data-generation-log-locate]');
    await dialog.locator('[data-generation-log-select="log-deleted"]').click();
    assert.equal(await locate.count(), 0);
    await dialog.getByText('Node no longer on the canvas').waitFor({state:'visible'});
    assert.ok(await dialog.locator('[data-generation-log-copy]').isVisible());
    await capture(page, 'log-deleted-node');

    await dialog.locator('[data-generation-log-select="log-live"]').click();
    await capture(page, 'log-locate');
    await locate.click();
    await dialog.waitFor({state:'detached'});
    const target = page.locator('#world [data-id="far-target"].selected');
    await target.waitFor({state:'visible'});
    const box = await target.boundingBox();
    assert.ok(Math.abs(box.x + box.width / 2 - 720) < 2);
    assert.ok(Math.abs(box.y + box.height / 2 - 450) < 2);
});
