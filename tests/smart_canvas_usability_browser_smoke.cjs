const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {after, before, test} = require('node:test');
const {launchBrowser, makeTestPngBuffer} = require('./e2e/helpers.cjs');

const root = path.resolve(__dirname, '..');
const origin = 'http://canvas-usability.local';
// The pinned stylesheet also requests these omitted files on the real app at 12fde05.
const missingVendorStyles = new Set([
    'utilities/fouce.css','utilities/visually-hidden.css','utilities/scroll-lock.css',
    'utilities/placeholder.css','utilities/align-items.css','utilities/justify-content.css',
    'utilities/flex-wrap.css','utilities/border-radius.css','utilities/gap.css','utilities/text.css',
    'utilities/layout.css','utilities/prose.css','utilities/size.css','utilities/variants.css','color/palettes/base.css',
].map(file => `/static/vendor/webawesome/3.10.0/package/dist-cdn/styles/${file}`));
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

async function openCanvas(t, {nodes=[], connections=[], logs=[], dock='left', width=1440, language='zh', config={}, onSocket=()=>{}, mock=()=>null, expectedFailure=()=>false}={}) {
    const context = await browser.newContext({viewport:{width, height:900}});
    t.after(() => context.close());
    await context.addInitScript(value => localStorage.setItem('smartCanvasDockPosition', value), dock);
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    const errors = [];
    const consoleErrors = [];
    const failedResponses = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => {
        if(message.type() === 'error') consoleErrors.push({text:message.text(),url:message.location().url});
    });
    page.on('response', response => {
        if(response.status() >= 400) failedResponses.push({url:response.url(),status:response.status()});
    });
    t.after(() => {
        if(process.env.SMART_CANVAS_USABILITY_SCREENSHOTS){
            const directory = process.env.SMART_CANVAS_USABILITY_SCREENSHOTS;
            fs.mkdirSync(directory,{recursive:true});
            fs.appendFileSync(path.join(directory,'diagnostics.ndjson'),JSON.stringify({scenario:t.name,language,dock,width,errors,consoleErrors,failedResponses})+'\n');
        }
        assert.deepEqual(errors, []);
        const expectedUrls = new Set(failedResponses.filter(item => {
            const url = new URL(item.url);
            return (item.status === 404 && url.origin === origin && missingVendorStyles.has(url.pathname))
                || expectedFailure(url,item.status);
        }).map(item => item.url));
        assert.deepEqual(failedResponses.filter(item => !expectedUrls.has(item.url)), []);
        assert.deepEqual(consoleErrors.filter(error => !expectedUrls.has(error.url) || !error.text.startsWith('Failed to load resource:')), []);
    });
    const document = {id:canvasId, title:'Usability test', project:'default', revision:1,
        nodes, connections, settings:{}, viewport:{x:0, y:0, scale:1}};
    await page.routeWebSocket('**/*', onSocket);
    await context.route('**/*', async route => {
        const url = new URL(route.request().url());
        if(url.origin !== origin) return route.abort();
        const mocked = await mock(url, route.request());
        if(mocked) return route.fulfill(mocked);
        const pathname = url.pathname;
        if(pathname === `/api/canvases/${canvasId}/open`){
            return route.fulfill({contentType:'application/x-ndjson', body:[
                {type:'canvas_outline', canvas_id:canvasId, revision:document.revision, nodes},
                {type:'canvas_document', canvas:document},
            ].map(value => JSON.stringify(value)).join('\n')});
        }
        if(pathname === '/api/auth/me') return route.fulfill({json:{user:{id:'test-user', role:'admin'}}});
        if(pathname === '/api/config') return route.fulfill({json:config});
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

test('The round + button opens the create menu from either dock position', async t => {
    for(const [dock,width,language] of [['left',1440,'zh'], ['left',390,'zh'], ['left',390,'en'], ['bottom',1440,'zh'], ['bottom',320,'en']]){
        const page = await openCanvas(t, {dock,width,language});
        const toolbar = page.locator(`#smartCanvasDock[data-position="${dock}"]`);
        const bounds = await toolbar.boundingBox();
        assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width);
        for(const button of await page.locator('#smartCanvasEmptyActions ic-button').all()){
            const box = await button.boundingBox();
            assert.ok(box.x >= bounds.x + bounds.width || box.y + box.height <= bounds.y);
        }
        const addButton = toolbar.locator('#smartCreateNodeToggle');
        await addButton.locator('ic-icon[name="add"] svg').waitFor({state:'visible'});
        const shape = await addButton.evaluate(control => {
            const base = control.shadowRoot.querySelector('[part~="base"]');
            const glyph = control.querySelector('ic-icon[name="add"]').shadowRoot.querySelector('svg');
            const button = base.getBoundingClientRect();
            const icon = glyph.getBoundingClientRect();
            const style = getComputedStyle(base);
            return {
                width:button.width, height:button.height,
                corners:[style.borderTopLeftRadius,style.borderTopRightRadius,style.borderBottomRightRadius,style.borderBottomLeftRadius],
                iconOffsetX:icon.x+icon.width/2-button.x-button.width/2,
                iconOffsetY:icon.y+icon.height/2-button.y-button.height/2,
            };
        });
        t.diagnostic(`${dock} at ${width}px: ${JSON.stringify(shape)}`);
        assert.equal(shape.width,shape.height,'The visible background must be square before rounding');
        assert.ok(shape.corners.every(radius => ['50%','999px'].includes(radius)),'Every corner must round to half the button size');
        assert.ok(Math.abs(shape.iconOffsetX) < 0.5 && Math.abs(shape.iconOffsetY) < 0.5,'The plus glyph must be centered');
        await capture(page, `empty-${dock}-${width}-${language}`);
        const label = await addButton.getAttribute('label');
        const tooltip = page.locator(`ic-tooltip[open][content=${JSON.stringify(label)}]`);
        await addButton.hover();
        await tooltip.waitFor({state:'attached'});
        await addButton.click();
        const menu = page.locator('#createMenu[open]');
        await menu.locator('[value="prompt"]').waitFor({state:'visible'});
        const menuSurface = menu.locator('[part="surface"]');
        if(dock === 'bottom'){
            const menuBounds = await menuSurface.boundingBox();
            assert.ok(menuBounds.y + menuBounds.height <= bounds.y, 'The menu clears the bottom dock');
        }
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

test('Arrangement previews are read-only, and removing a group or frame keeps both nodes', async t => {
    const page = await openCanvas(t, {language:'en',nodes:[promptNodes[0],{...promptNodes[1],y:430}]});
    const portal = page.locator('#smartNodeFloatingPortal');
    const preview = page.locator('#world .smart-selection-preview');
    const cards = page.locator('#world [data-id="first"], #world [data-id="second"]');
    const positions = () => cards.evaluateAll(elements => elements.map(({style}) => [style.left,style.top]));
    await page.locator('#shell').focus();
    await page.keyboard.press('Control+a');
    for(const label of ['Grid','Horizontal','Vertical','Tree','Group selection','Create frame']){
        await portal.getByText(label,{exact:true}).waitFor({state:'visible'});
    }
    await capture(page,'multiselect-text-desktop');
    const initialPositions = await positions();
    const horizontal = portal.locator('[data-smart-multi-layout="horizontal"]');
    await horizontal.hover();
    await preview.locator('rect').last().waitFor({state:'visible'});
    assert.equal(await preview.getAttribute('data-preview'), 'horizontal');
    assert.equal(await preview.locator('rect').count(), 2);
    assert.deepEqual(await positions(), initialPositions);
    assert.deepEqual(await page.locator('#shell').evaluate(shell => [shell.scrollLeft,shell.scrollTop]),[0,0]);
    await capture(page,'p1-layout-preview');
    const vertical = portal.locator('[data-smart-multi-layout="vertical"] button');
    await page.mouse.move(1250,300);
    await preview.waitFor({state:'detached'});
    await horizontal.locator('button').focus();
    await page.keyboard.press('Tab');
    assert.ok(await vertical.evaluate(button => button.getRootNode().activeElement === button));
    assert.equal(await preview.getAttribute('data-preview'), 'vertical');
    assert.deepEqual(await positions(), initialPositions);
    await horizontal.click();
    await preview.waitFor({state:'detached'});
    const arranged = await positions();
    assert.notDeepEqual(arranged, initialPositions);
    assert.equal(arranged[0][1], arranged[1][1]);

    for(const [action,remove,icon,rectCount] of [['group','group','group',3],['frame','frame','frame',1]]){
        const make = portal.locator(`[data-smart-multi-action="${action}"]`);
        assert.equal(await make.locator('ic-icon[slot="start"]').getAttribute('name'), icon);
        const before = await positions();
        await make.hover();
        await preview.waitFor({state:'visible'});
        assert.equal(await preview.getAttribute('data-preview'), action);
        assert.equal(await preview.locator('rect').count(), rectCount);
        assert.deepEqual(await positions(), before);
        await capture(page,`p1-${action}-preview`);
        await make.click();
        await preview.waitFor({state:'detached'});
        await capture(page,`p1-${action}`);
        await portal.locator(`[data-smart-${remove}-action="ungroup"]`).click();
        assert.equal(await cards.count(), 2);
        await page.locator('#shell').focus();
        await page.keyboard.press('Control+a');
        if(action === 'group') assert.equal(await cards.filter({visible:true}).count(), 2);
    }
});

test('Web image shortcuts and context menu write the original PNG via ClipboardItem', async t => {
    const page = await openCanvas(t, {nodes:[{
        id:'copy', type:'smart-image', x:200, y:150,
        images:[{url:sampleImageUrl, kind:'image', natural_w:480, natural_h:320}],
    }], mock:url => url.pathname === '/api/download-output' && url.searchParams.get('url') === sampleImageUrl
        ? {contentType:'image/png', body:sampleImage} : null});
    await page.evaluate(() => {
        window.copies = [];
        window.ClipboardItem = class {
            constructor(data) { this.data = data; }
        };
        Object.defineProperty(navigator, 'clipboard', {value:{async write([item]) {
            const data = item.data['image/png'];
            const blob = await data;
            window.copies.push([data instanceof Promise, blob.type, blob.size]);
        }}});
    });
    await page.locator('#shell').focus();
    await page.keyboard.press('Control+a');
    for (const modifier of ['Meta', 'Control']) {
        await page.keyboard.press(`${modifier}+Shift+c`);
    }
    await page.locator('#world [data-id="copy"] img').first().click({button:'right'});
    await page.locator('#smartNodeContextMenu [value="copy-image"]').click();
    await page.waitForFunction(() => window.copies.length >= 3);
    assert.deepEqual(await page.evaluate(() => window.copies), Array(3).fill([true, 'image/png', sampleImage.length]));
});

test('Desktop node reference copy waits for validation and works with browser clipboard blocked', async t => {
    const page = await openCanvas(t, {nodes:[promptNodes[0]],mock(url,request){
        if(!url.pathname.endsWith('/node-reference')) return;
        assert.equal(request.postDataJSON().reference,'Reroll workspace=desktop canvas=canvas-usability nodes=first');
        return {json:{ok:true}};
    }});
    await page.evaluate(() => {
        canvasPersistence.startTransientSession({document:canvas});
        canvasPersistenceWorkspaceId = 'desktop';
        window.copies = [];
        window.rerollNodeReferenceClipboard = {async write(reference){
            window.copies.push(await reference);
            return 'ok';
        }};
        window.ClipboardItem = class {};
        Object.defineProperty(navigator, 'clipboard', {value:{
            async write(){ throw new DOMException('Blocked','NotAllowedError'); }
        }});
    });
    await page.locator('#world [data-id="first"]').click({button:'right'});
    await page.locator('#smartNodeContextMenu [value="copy-node-reference"]').click();
    await page.waitForFunction(() => smartReferenceFeedback?.key && smartReferenceFeedback.key !== 'referenceSaving');
    assert.equal(await page.evaluate(() => smartReferenceFeedback.key), 'referenceCopiedOne');
    await page.locator('#shell').focus();
    const primary = await page.evaluate(() => shortcutPlatform() === 'apple' ? 'Meta' : 'Control');
    await page.keyboard.press(primary+'+l');
    await page.waitForFunction(() => window.copies.length === 2);
    assert.deepEqual(await page.evaluate(() => window.copies), Array(2).fill('Reroll workspace=desktop canvas=canvas-usability nodes=first'));
});

test('Image Studio retries a failed original without accepting an older image response', async t => {
    const brokenUrl = '/assets/first-original.png';
    const secondUrl = '/assets/second-original.png';
    let failure = true;
    let releaseOld;
    let markOldStarted;
    const oldStarted = new Promise(resolve => { markOldStarted = resolve; });
    const oldResponse = new Promise(resolve => { releaseOld = resolve; });
    t.after(() => releaseOld());
    const imageResponse = {contentType:'image/png',body:sampleImage};
    const secondResponse = {contentType:'image/png',body:makeTestPngBuffer(520,360)};
    const page = await openCanvas(t, {language:'en',nodes:[{
        id:'broken-original',type:'smart-image',x:200,y:150,images:[brokenUrl,secondUrl].map(url => ({url,kind:'image',natural_w:480,natural_h:320})),
    }],expectedFailure:(url,status) => url.pathname === brokenUrl && status === 503,mock:async url => {
        if(url.pathname === secondUrl) return secondResponse;
        if(url.pathname !== brokenUrl) return null;
        if(failure) return {status:503,headers:{'Cache-Control':'no-store'}};
        markOldStarted();
        await oldResponse;
        return imageResponse;
    }});
    await page.locator('#world [data-id="broken-original"] img').first().dblclick();
    const studio = page.locator('#imageEditModal[open]');
    const source = () => studio.locator('#cropImage').evaluate(img => [new URL(img.src).pathname,img.naturalWidth]);
    const retry = studio.getByRole('button',{name:'Retry original'});
    const apply = studio.locator('#imageEditApplyBtn button');
    await retry.waitFor({state:'visible'});
    await studio.locator('[data-image-edit-mode="crop"]').click();
    assert.ok(await apply.isDisabled());
    assert.equal(await studio.locator('#cropBox').isVisible(),false);
    await capture(page,'p1-retry-original');
    failure = false;
    await retry.click();
    await oldStarted;
    await studio.locator('#previewGroupNextBtn').click();
    await studio.and(page.locator('[data-source-state="original-ready"]')).waitFor({state:'attached'});
    assert.deepEqual(await source(),[secondUrl,520]);
    releaseOld();
    await studio.locator('[data-image-edit-mode="crop"]').click();
    assert.ok(await apply.isEnabled());
    assert.deepEqual(await source(),[secondUrl,520]);
    await studio.locator('#previewGroupPrevBtn').click();
    await studio.and(page.locator('[data-source-state="original-ready"]')).waitFor({state:'attached'});
    assert.deepEqual(await source(),[brokenUrl,480]);
    await studio.locator('[data-image-edit-mode="crop"]').click();
    assert.ok(await apply.isEnabled());
    await capture(page,'p1-original-restored');
});

test('Retry original unlocks Apply when the same image loads', async t => {
    let available = false;
    const page = await openCanvas(t,{language:'zh',nodes:[{
        id:'retry',type:'smart-image',x:210,y:165,images:[{url:sampleImageUrl,kind:'image',natural_w:480,natural_h:320}],
    }],expectedFailure:(url,status) => url.pathname === sampleImageUrl && status === 503,mock:url => {
        return url.pathname === sampleImageUrl && !available ? {status:503,headers:{'Cache-Control':'no-store'}} : null;
    }});
    await page.locator('#world [data-id="retry"] img').first().dblclick();
    const studio = page.locator('#imageEditModal[open]');
    const retry = studio.getByRole('button',{name:'重试原图'});
    const apply = studio.locator('#imageEditApplyBtn button');
    await retry.waitFor({state:'visible'});
    const modeBar = await studio.locator('#imageEditModeToolbar').boundingBox();
    const errorNotice = await studio.locator('#imageStudioResolutionNotice').boundingBox();
    assert.ok(errorNotice.y >= modeBar.y + modeBar.height);
    await studio.locator('[data-image-edit-mode="crop"]').click();
    assert.ok(await apply.isDisabled());
    await capture(page,'p1-retry-original-zh');
    await studio.locator('[data-image-edit-mode="preview"]').click();
    available = true;
    await retry.click();
    await studio.and(page.locator('[data-source-state="original-ready"]')).waitFor({state:'attached'});
    await page.waitForFunction(() => document.getElementById('previewCurrentImage').naturalWidth === 480);
    await studio.locator('[data-image-edit-mode="crop"]').click();
    assert.ok(await apply.isEnabled());
    await retry.waitFor({state:'hidden'});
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

test('Command+D and Control+D duplicate a selection and Shift-drag cuts a wire', async t => {
    const page = await openCanvas(t,{nodes:promptNodes,connections:[{from:'first',to:'second',kind:'flow'}]});
    const wire = page.locator('svg.connection-layer .conn-line');
    const point = await wire.evaluate(line => {
        const midpoint = line.getPointAtLength(line.getTotalLength()/2).matrixTransform(line.getScreenCTM());
        return {x:midpoint.x,y:midpoint.y};
    });
    await page.mouse.move(point.x,point.y-64);
    await page.keyboard.down('Shift');
    await page.mouse.down();
    await page.mouse.move(point.x,point.y+64,{steps:12});
    await page.mouse.up();
    await page.keyboard.up('Shift');
    await wire.waitFor({state:'detached'});
    const first = await page.locator('#world [data-id="first"]').boundingBox();
    await page.mouse.click(first.x+20,first.y+12);
    await page.locator('#world [data-id="first"].selected').waitFor({state:'attached'});
    const cards = page.locator('#world .prompt-smart-node');
    for(const [count,modifier] of [[3,'Meta'],[4,'Control']]){
        await page.locator('#shell').focus();
        await page.keyboard.press(`${modifier}+d`);
        await cards.nth(count-1).waitFor({state:'visible'});
        assert.equal(await cards.count(),count);
    }
});

test('Dragging a wire names its input and preserves selection while updating native references', async t => {
    const page = await openCanvas(t, {language:'en',nodes:[
        {id:'input-image',type:'smart-image',x:170,y:150,images:[{url:sampleImageUrl,kind:'image',natural_w:480,natural_h:320}]},
        {...promptNodes[0],x:170,y:565},
        {id:'generate',type:'smart-image',x:790,y:285,referenceGenerationKind:'image',images:[]},
    ]});
    const target = page.locator('#world [data-id="generate"]');
    const generation = target.locator('[data-reference-generation-target="image"]');
    await generation.locator('.upload-node-main svg[data-lucide="zap"]').waitFor({state:'visible'});
    assert.equal(await generation.getByText('Generate',{exact:true}).count(),1);
    assert.equal(await generation.locator('.upload-node-sub').count(),0);
    assert.equal(await generation.evaluate(node => getComputedStyle(node).backgroundColor),'rgba(0, 0, 0, 0)');
    const targetBox = await target.boundingBox();
    const selected = page.locator('#world .image-node.selected');
    const selection = () => selected.evaluateAll(items => items.map(item => item.dataset.id));
    await page.locator('#world [data-id="first"]').click();
    assert.deepEqual(await selection(), ['first']);
    await capture(page, 'restored-generation-node');
    const edges = page.locator('#world [data-connection-key]');
    for(const [index,[id,kind,label]] of [['input-image','image','Reference image'], ['first','text','Prompt']].entries()){
        const source = page.locator(`#world [data-id="${id}"]`);
        const port = source.locator('ic-icon-button[data-port="out"]');
        await source.hover();
        await port.hover();
        const box = await port.boundingBox();
        await page.mouse.move(box.x+box.width/2,box.y+box.height/2);
        await page.mouse.down();
        await page.mouse.move(targetBox.x+20,targetBox.y+targetBox.height/2,{steps:12});
        const hint = target.locator(`.connection-drop-hint[data-input-kind="${kind}"]`);
        await hint.waitFor({state:'visible'});
        assert.equal(await hint.textContent(), label);
        await capture(page, `p1-connect-${kind}`);
        await page.mouse.up();
        await hint.waitFor({state:'detached'});
        const wire = edges.nth(index);
        await wire.waitFor({state:'attached'});
        assert.equal(await wire.getAttribute('data-connection-key'),`${id}|generate|input`);
        if(index === 0){
            assert.deepEqual(await selection(), ['first']);
            assert.equal(await page.locator('#composer.open').count(),0);
            await capture(page,'wire-selection-preserved');
            await generation.click();
        }
        const reference = kind === 'image'
            ? 'ic-reference-thumbnail[kind="image"][original-src*="studio-fixture.png"]'
            : '.input-text-reference[data-reference-text="First prompt"]';
        await page.locator('#composer.open #inputThumbsRow').locator(reference).waitFor({state:'visible'});
        assert.deepEqual(await selection(), ['generate']);
    }
    await capture(page, 'p1-connected-inputs');
});

test('A missing or unavailable model highlights the model picker border without adding an extra composer button', async t => {
    const target = {id:'generate',type:'smart-image',x:350,y:140,referenceGenerationKind:'image',images:[]};
    const page = await openCanvas(t, {language:'en',nodes:[target]});
    const requests = [];
    const recordSubmission = request => {
        if(request.method() === 'POST' && /canvas-(image|video|llm)-tasks/.test(request.url())) requests.push(request.url());
    };
    page.on('request',recordSubmission);
    await page.locator('[data-reference-generation-target="image"]').click();
    const run = page.locator('#runBtn');
    assert.equal(await page.locator('#smartRunResolution').count(), 0);
    assert.ok(await run.locator('button').isDisabled());
    const emptyModelSelect = page.locator('#dynamicParams ic-select[data-smart-select-param="modelChoice"]');
    assert.equal(await emptyModelSelect.getAttribute('aria-invalid'), 'true');
    const emptyBorder = await emptyModelSelect.evaluate(select => {
        const box = select.shadowRoot?.querySelector('[part~="combobox"]');
        const style = box ? getComputedStyle(box) : null;
        return style ? {width:style.borderTopWidth, style:style.borderTopStyle, color:style.borderTopColor} : null;
    });
    assert.equal(emptyBorder.style, 'solid');
    assert.notEqual(emptyBorder.width, '0px');
    await page.locator('#promptInput').click();
    await page.keyboard.type('Keep this draft');
    assert.ok(await run.locator('button').isDisabled());
    assert.equal(await page.locator('#promptInput').textContent(), 'Keep this draft');
    await capture(page, 'p1-run-missing-model');
    assert.deepEqual(requests, []);

    const configured = {...target, x:34, y:425, promptDraftText:'Preserved prompt', runSettings:{engine:'api',apiKind:'image',provider_id:'mock',model:'retired-model'}};
    const other = await openCanvas(t, {language:'en',width:375,dock:'bottom',nodes:[configured],
        config:{available_models:{image:[{id:'mock|sample',provider_id:'mock',provider_name:'Mock',model:'sample',name:'Sample'}]}},
    });
    other.on('request',recordSubmission);
    await other.locator('[data-reference-generation-target="image"]').click();
    assert.equal(await other.locator('#smartRunResolution').count(), 0);
    assert.ok(await other.locator('#runBtn button').isDisabled());
    assert.equal(await other.locator('ic-toast').filter({hasText:'retired-model'}).count(),0);
    const modelSelect = other.locator('#dynamicParams ic-select[data-smart-select-param="modelChoice"]');
    assert.equal(await modelSelect.getAttribute('aria-invalid'), 'true');
    const invalidBorder = await modelSelect.evaluate(select => {
        const box = select.shadowRoot?.querySelector('[part~="combobox"]');
        const style = box ? getComputedStyle(box) : null;
        return style ? {width:style.borderTopWidth, style:style.borderTopStyle, color:style.borderTopColor} : null;
    });
    assert.equal(invalidBorder.style, 'solid');
    assert.notEqual(invalidBorder.width, '0px');
    await modelSelect.click();
    const picker = other.locator('#dynamicParams ic-select[data-smart-select-param="modelChoice"][open]');
    const search = picker.getByPlaceholder('Search all models or providers...');
    await search.waitFor({state:'visible'});
    const searchBox = await search.boundingBox();
    assert.ok(searchBox.x >= 0 && searchBox.x + searchBox.width <= 375 && searchBox.y >= 0);
    assert.deepEqual(await other.locator('#shell').evaluate(shell => [shell.scrollLeft,shell.scrollTop]),[0,0]);
    await capture(other, 'p1-run-model-picker');
    await picker.getByRole('option', {name:/Sample/}).click();
    await other.waitForFunction(() => !document.querySelector('#dynamicParams ic-select[data-smart-select-param="modelChoice"]')?.hasAttribute('aria-invalid'));
    assert.equal(await other.locator('#runBtn button').isDisabled(), false);
    assert.equal(await other.locator('#promptInput').textContent(), 'Preserved prompt');
    assert.deepEqual(requests, []);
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

test('Image Studio protects a draft on Escape, the close button and the next image', async t => {
    const page = await openCanvas(t, {language:'en',nodes:[{
        id:'pair',type:'smart-image',x:240,y:170,images:['first','second'].map(name => ({
            url:`${sampleImageUrl}?${name}`,name,kind:'image',natural_w:480,natural_h:320,
        })),
    }]});
    await page.locator('#world [data-id="pair"] img').first().dblclick();
    const studio = page.locator('#imageEditModal[open]');
    await studio.locator('[data-image-edit-mode="brush"]').click();
    await page.locator('#imageEditModal[data-source-state="original-ready"]').waitFor({state:'attached'});
    const drawing = page.locator('#editDrawCanvas');
    const bounds = await drawing.boundingBox();
    await page.mouse.move(bounds.x+80,bounds.y+80);
    await page.mouse.down();
    await page.mouse.move(bounds.x+180,bounds.y+145,{steps:5});
    await page.mouse.up();
    const draft = await drawing.evaluate(surface => surface.toDataURL());
    const confirmation = studio.locator('#imageStudioDiscardChanges[open]');
    const cancel = confirmation.getByRole('button',{name:'Keep editing'});
    const close = studio.locator('[part~="close-button"]').first();
    for(const request of [() => page.keyboard.press('Escape'), () => close.click(), () => studio.locator('#previewGroupNextBtn').click()]){
        await request();
        await cancel.click();
        await confirmation.waitFor({state:'detached'});
        assert.equal(await drawing.evaluate(surface => surface.toDataURL()), draft);
        assert.equal(await page.locator('#previewGroupNavCount').textContent(), '1 / 2');
    }
    await studio.locator('#previewGroupNextBtn').click();
    await confirmation.getByRole('button',{name:'Discard edits',exact:true}).click();
    await page.waitForFunction(() => document.getElementById('previewGroupNavCount')?.textContent === '2 / 2');
    await page.locator('#imageEditModal[data-source-state="original-ready"]').waitFor({state:'attached'});
    assert.notEqual(await drawing.evaluate(surface => surface.toDataURL()), draft);
    await page.keyboard.press('Escape');
    await studio.waitFor({state:'detached'});
});

test('A blank generation node restores only its own failed operation without replaying old alerts', async t => {
    const failed = {id:'empty',type:'smart-image',x:250,y:120,images:[],generationOutputNode:true,
        generationOperationId:'op-2',referenceGenerationKind:'image',pending:0,running:false};
    const old = {id:'first-log',runId:'first-run',nodeId:'empty',status:'failed',createdAt:Date.now()-1000,
        generationOperationId:'op-1',error:'Earlier failure',tasks:[]};
    const page = await openCanvas(t,{nodes:[failed,{...failed,id:'replaced',x:660,generationOperationId:'new-op'}],
        logs:[{...old,id:'unrelated',nodeId:'replaced',runId:'other-run',createdAt:Date.now()+500},
            {...old,id:'latest',runId:'second-run',generationOperationId:'op-2',createdAt:Date.now(),
             error:"Client error '429 Too Many Requests' for url 'https://example.invalid'",diagnostics:{status_code:429}},old]});
    const target = page.locator('[data-id="empty"] [data-node-generation-failure]');
    await target.waitFor({state:'visible'});
    assert.match(await target.textContent(),/请求过于频繁/);
    assert.equal(await page.locator('[data-node-generation-failure]').count(),1);
    assert.equal(await page.locator('#generationFailureAlertQueue ic-alert').count(),0);
    await target.locator('[data-view-generation-log]').click();
    const detail = page.locator('[data-generation-log-selected-detail][data-generation-run-id="second-run"]');
    await detail.waitFor({state:'visible'});
    assert.match(await detail.textContent(), /请求过于频繁/);
    assert.equal(await page.locator('[data-generation-log-select]').count(),3);
});

test('An OpenAI multi-image rejection has matching node, log and copied diagnostics', async t => {
    const page = await openCanvas(t, {nodes:[{
        id:'edit',type:'smart-image',x:250,y:120,images:[],generationOutputNode:true,
        generationOperationId:'edit-op',referenceGenerationKind:'image',
    }],logs:[{
        id:'edit-log',runId:'edit-run',nodeId:'edit',generationOperationId:'edit-op',status:'failed',createdAt:Date.now(),
        platform:'openai',model:'gpt-image-2.5-sunburst',request:{size:'1024x1536',count:1},
        refs:[{url:sampleImageUrl},{url:sampleImageUrl}],tasks:[],
        diagnostics:{status_code:400,request_fingerprint:'edit-fingerprint'},
        error:'OpenAI 图片接口错误（HTTP 400）：'+JSON.stringify({error:{
            message:"Duplicate parameter: 'image'.",code:'duplicate_parameter',param:'image',
        }}),
    }]});
    const target = page.locator('[data-id="edit"] [data-node-generation-failure]');
    await target.waitFor({state:'visible'});
    assert.match(await target.textContent(),/参考图提交失败/);
    await target.locator('[data-view-generation-log]').click();
    const dialog = page.locator('#smartLogModal[open]');
    const detail = dialog.locator('[data-generation-log-selected-detail][data-generation-run-id="edit-run"]');
    assert.match(await detail.locator('.generation-log-failure-summary').textContent(),/多张参考图的提交格式有误/);
    assert.match(await detail.locator('.generation-log-technical').textContent(),/400 · duplicate_parameter/);
    await page.evaluate(() => {
        document.execCommand = command => {
            if(command !== 'copy') return false;
            const clipboardData = new DataTransfer();
            document.dispatchEvent(new ClipboardEvent('copy',{clipboardData,cancelable:true}));
            window.testCopiedDiagnostics = clipboardData.getData('text/plain');
            return true;
        };
    });
    await dialog.locator('[data-generation-log-copy]').click();
    await page.waitForFunction(() => window.testCopiedDiagnostics);
    const report = await page.evaluate(() => window.testCopiedDiagnostics);
    assert.match(report,/HTTP 状态码: 400/);
    assert.match(report,/上游错误码: duplicate_parameter/);
    assert.match(report,/请求指纹: edit-fingerprint/);
    assert.match(report,/引用图数量: 2/);
    assert.match(report,/成功\/失败\/总数: 0\/1\/1/);
    assert.doesNotMatch(report,/子任务/);
});

test('Repeated 429 failures on one output each show an alert and refresh the open log once', async t => {
    const page = await openCanvas(t,{nodes:[{
        id:'output',type:'smart-image',x:395,y:150,images:[],generationOutputNode:true,referenceGenerationKind:'image',
    }],mock(url){
        if(url.pathname.startsWith('/api/canvas-image-tasks/')){
            const error = url.pathname.endsWith('/first') ? "Client error '429 Too Many Requests'" : 'Request rejected';
            return {json:{status:'failed',error,diagnostics:{status_code:429,provider_id:'gemini',tasks:[]}}};
        }
    }});
    await page.evaluate(() => canvasPersistence.startTransientSession({document:canvas}));
    const alert = page.locator('#generationFailureAlertQueue ic-alert');
    const modal = page.locator('#smartLogModal');
    for(const id of ['first','second']){
        await page.evaluate(async id => {
            const node = nodes.find(item=>item.id==='output');
            node.generationOperationId = 'op-'+id;
            const pending = generationRecovery.settle({
                node, submission:{state:'pending',kind:'image',tasks:[{taskId:id,kind:'image'}]},
                logContext:{run:{kind:'image',settings:{provider_id:'gemini'}}},
            });
            setTimeout(() => {
                delete node.pendingTasks;
                node.pending = 0;
                render();
            }, 20);
            await pending.catch(error=>{ if(!error.smartGenerationLogged) throw error; });
        },id);
        assert.equal(await alert.count(),id==='first'?1:2);
        assert.match(await alert.last().textContent(),/限制请求频率/);
        assert.match(await page.locator('[data-node-generation-failure]').textContent(),/请求过于频繁/);
        if(id==='first'){
            await capture(page,'rate-limit');
            await alert.locator('ic-button.action').click();
            await modal.locator('[data-generation-log-selected-detail][data-generation-run-id="first"]').waitFor();
        }
        assert.equal(await modal.locator(`[data-generation-log-select][data-generation-run-id="${id}"]`).count(),1);
    }
    assert.equal(await modal.locator('[data-generation-log-select]').count(),2);
});

test('A failed output older than the latest 50 runs stays linked to its own history', async t => {
    const interrupted = {id:'older',type:'smart-image',x:250,y:120,images:[],generationOutputNode:true,
        generationOperationId:'old-op',referenceGenerationKind:'image',pending:0,running:false};
    const saved = {id:'old-log',runId:'old-run',nodeId:'older',status:'failed',createdAt:Date.now()-10000,
        generationOperationId:'old-op',diagnostics:{status_code:429},error:'Request rejected'};
    const newer = Array.from({length:50},(_,i)=>({id:'recent-'+i,runId:'run-'+i,status:'success',createdAt:Date.now()-i}));
    const page = await openCanvas(t, {nodes:[interrupted],mock(url){
        if(!url.pathname.endsWith('/logs')) return;
        return {json:url.searchParams.get('node_id')==='older' ? {logs:[saved]} : {logs:newer,next_cursor:'more'}};
    }});
    await page.locator('[data-id="older"] [data-view-generation-log]').click();
    await page.locator('[data-generation-log-selected-detail][data-generation-run-id="old-run"]').waitFor();
    assert.equal(await page.locator('[data-generation-log-select]').count(),51);
});

test('a repair failure published before polling shows one alert linked to the right log', async t => {
    let statusChecks = 0;
    const page = await openCanvas(t, {nodes:[{
        id:'repair-output', type:'smart-image', x:250, y:120, images:[], generationOperationId:'repair-op',
        generationOutputNode:true, referenceGenerationKind:'image',
    }], logs:[{
        id:'other-log', runId:'other-run', status:'failed', createdAt:Date.now()+10000, error:'Other error',
    }], mock(url){
        if(url.pathname !== '/api/canvas-image-tasks/run-repair') return;
        statusChecks++;
        return {json:{id:'run-repair',status:'failed',status_code:400,
            error:'Gemini HTTP 400 INVALID_ARGUMENT · Mask image (1533x2735) exceeds the maximum 2K size for masked editing. Resize it to at most 1504x2683 for this aspect ratio.',
            diagnostics:{generation_run_id:'run-repair',http_status:400,provider_id:'gemini',tasks:[]}}};
    }});
    await page.evaluate(async () => {
        canvasPersistence.startTransientSession({document:canvas});
        const node = nodes.find(item=>item.id==='repair-output');
        const pending = generationRecovery.settle({
            node, submission:{state:'pending',kind:'image',tasks:[{taskId:'run-repair',kind:'image'}]},
            logContext:{run:{generationRunId:'client-run',kind:'image',settings:{provider_id:'gemini'}}},
        });
        setTimeout(() => {
            delete node.pendingTasks;
            node.pending = 0;
            render();
        }, 20);
        await pending.catch(error=>{ if(!error.smartGenerationLogged) throw error; });
    });
    const alert = page.locator('#generationFailureAlertQueue ic-alert');
    await alert.waitFor({state:'visible'});
    assert.equal(statusChecks,1);
    assert.equal(await alert.count(),1);
    assert.match(await alert.textContent(),/蒙版尺寸超出/);
    assert.doesNotMatch(await alert.textContent(),/INVALID_ARGUMENT/);
    await page.locator('[data-id="repair-output"] [data-node-generation-failure]').waitFor({state:'visible'});
    await capture(page,'repair-failure');
    await alert.locator('ic-button.action').click();
    await page.locator('#smartLogModal [data-generation-log-selected-detail][data-generation-run-id="run-repair"]').waitFor({state:'visible'});
    assert.match(await page.locator('#smartLogModal .generation-log-technical pre').textContent(),/Gemini HTTP 400 INVALID_ARGUMENT .*1504x2683/);
    assert.equal(await page.locator('#smartLogModal [data-generation-log-select][data-generation-run-id="run-repair"]').count(),1);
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
    await page.locator('#smartNodeFloatingPortal [data-smart-multi-layout="horizontal"]').click();
    const arranged = page.locator('ic-toast').filter({hasText:'Arranged'});
    await arranged.waitFor({state:'visible'});
    assert.equal(await arranged.textContent(),'Arranged');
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
    await dialog.getByText('Node removed').waitFor({state:'visible'});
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

test('A failed node and its log offer model or API settings as the next action', async t => {
    const page = await openCanvas(t,{language:'en',nodes:[
        {id:'wrong-model',type:'smart-image',x:260,y:160,generationFailed:true,generationFailureReason:'model_not_found',generationLogId:'log-model'},
    ],logs:[
        {id:'log-model',nodeId:'wrong-model',status:'failed',createdAt:Date.now(),prompt:'Model failure',error:'model_not_found'},
        {id:'log-key',nodeId:'removed-output',status:'failed',createdAt:Date.now()-500,prompt:'Credential failure',error:'Invalid API key'},
    ],mock:url => /\/static\/(available-model-management|api-settings)\.html$/.test(url.pathname)
        ? {contentType:'text/html',body:'<!doctype html><title>Test settings</title>'} : null});
    const node = page.locator('#world [data-id="wrong-model"]');
    await node.getByRole('button',{name:'Model settings'}).waitFor({state:'visible'});
    await capture(page,'p1-node-model-settings');
    await node.getByRole('button',{name:'View logs'}).click();
    const dialog = page.locator('#smartLogModal[open]');
    const [models] = await Promise.all([
        page.context().waitForEvent('page'),
        dialog.getByRole('button',{name:'Model settings'}).click(),
    ]);
    await models.waitForURL('**/static/available-model-management.html');
    await models.close();
    await dialog.locator('[data-generation-log-select="log-key"]').click();
    await dialog.getByText('Node removed').waitFor({state:'visible'});
    await capture(page,'p1-log-credentials');
    const [keys] = await Promise.all([
        page.context().waitForEvent('page'),
        dialog.getByRole('button',{name:'API settings'}).click(),
    ]);
    await keys.waitForURL('**/static/api-settings.html');
    await keys.close();
});

test('Recoverable results query the original task only when explicitly requested', async t => {
    const queries = [];
    const generationPosts = [];
    const page = await openCanvas(t,{language:'en',nodes:[{
        id:'recoverable',type:'smart-image',x:260,y:160,generationRunId:'run-actual',generationFailed:true,images:[],
        generationInputSnapshot:{prompt:'Preview an acorn',settings:{engine:'api'}},
        pendingTasks:[{taskId:'local-recoverable',actorId:'test-user',kind:'image',failed:true,recoverTaskId:'original-task',providerId:'test-provider'}],
    }],logs:[
        {id:'log-actual',nodeId:'recoverable',generationRunId:'run-actual',status:'failed',createdAt:Date.now(),prompt:'Latest task',error:'read timeout',tasks:[{status:'failed',upstreamTaskId:'original-task'}]},
        {id:'log-earlier',nodeId:'recoverable',generationRunId:'run-old',status:'failed',createdAt:Date.now()-500,prompt:'Earlier task',error:'read timeout',tasks:[{status:'failed',upstreamTaskId:'different-task'}]},
    ],mock:(url, request) => {
        if(url.pathname === '/api/image-task-query'){
            queries.push(request.postDataJSON());
            return {json:{status:'processing'}};
        }
        if(request.method() === 'POST' && /generate|canvas-image-tasks/.test(url.pathname)) generationPosts.push(url.pathname);
        return null;
    }});
    const node = page.locator('#world [data-id="recoverable"]');
    await node.getByRole('button',{name:'Check original task'}).waitFor({state:'visible'});
    assert.ok(await node.getByRole('button',{name:'Generate again'}).isVisible());
    assert.equal(await node.locator('[data-run-timer-state="running"]').count(),0);
    await capture(page,'p1-recoverable-node');
    await page.locator('#smartLogToggle').click();
    const dialog = page.locator('#smartLogModal[open]');
    await dialog.locator('[data-generation-log-select="log-earlier"]').click();
    assert.equal(await dialog.getByRole('button',{name:'Check original task'}).count(), 0);
    await dialog.locator('[data-generation-log-select="log-actual"]').click();
    assert.deepEqual(queries, []);
    assert.deepEqual(generationPosts, []);
    await capture(page,'p1-recoverable-log');
    await dialog.getByRole('button',{name:'Check original task'}).click();
    await dialog.waitFor({state:'detached'});
    await node.getByRole('button',{name:'Check original task'}).waitFor({state:'visible'});
    assert.deepEqual(queries,[{provider_id:'test-provider',task_id:'original-task'}]);
    assert.deepEqual(generationPosts, []);
});

for(const [language,copy] of Object.entries({
    zh:{prompt:'提示词', settings:'模型设置', locate:'定位节点', diagnostics:'复制诊断',
        toolLabels:['宫格','水平','垂直','树状','创建编组','创建分区'], horizontal:'水平',
        crop:'裁剪', apply:'应用', retry:'重试原图', keep:'继续编辑', unsaved:'修改未保存', discard:'舍弃修改'},
    en:{prompt:'Prompt', settings:'Model settings', locate:'Locate node', diagnostics:'Copy diagnostics',
        toolLabels:['Grid','Horizontal','Vertical','Tree','Group selection','Create frame'], horizontal:'Horizontal',
        crop:'Crop', apply:'Apply', retry:'Retry original', keep:'Keep editing', unsaved:'Unsaved edits', discard:'Discard edits'},
})){
    test(`Canvas actions stay within the 375px viewport (${language})`, async t => {
        const page = await openCanvas(t,{width:375,dock:'bottom',language,nodes:[
            {...promptNodes[0],x:15,y:150},
            {id:'generate',type:'smart-image',x:35,y:465,referenceGenerationKind:'image',images:[]},
        ],logs:[
            {id:'failed',nodeId:'generate',status:'failed',createdAt:Date.now(),prompt:'Fixture prompt',error:'model_not_found'},
        ]});
        const source = page.locator('#world [data-id="first"]');
        const target = page.locator('#world [data-id="generate"]');
        await source.hover();
        const port = await source.locator('ic-icon-button[data-port="out"]').boundingBox();
        await page.mouse.move(port.x + port.width / 2, port.y + port.height / 2);
        await page.mouse.down();
        const targetBox = await target.boundingBox();
        await page.mouse.move(targetBox.x + 18, targetBox.y + targetBox.height / 2,{steps:12});
        const hint = target.locator('.connection-drop-hint');
        await hint.waitFor({state:'visible'});
        assert.equal(await hint.textContent(),copy.prompt);
        const hintBox = await hint.boundingBox();
        assert.ok(hintBox.x >= 7.5 && hintBox.x + hintBox.width <= 367.5);
        await page.mouse.up();
        const composer = page.locator('#composer.open');
        await page.locator('#world [data-connection-key]').waitFor({state:'attached'});
        assert.equal(await page.locator('#world .image-node.selected').count(),0);
        assert.equal(await composer.count(),0);
        await target.locator('[data-reference-generation-target="image"]').click();
        await composer.locator('.input-text-reference').waitFor({state:'visible'});
        await composer.locator('#promptInput').fill('Keep this draft');
        // Missing models are indicated on the picker. Settings is a log action.
        const model = composer.locator('#dynamicParams ic-select[data-smart-select-param="modelChoice"]');
        await model.waitFor({state:'visible'});
        assert.equal(await model.getAttribute('aria-invalid'),'true');
        assert.equal(await composer.getByRole('button',{name:copy.settings,exact:true}).count(),0);
        const dock = await page.locator('#smartCanvasDock').boundingBox();
        const recovery = await model.boundingBox();
        const run = await composer.locator('#runBtn button').boundingBox();
        const paramRow = await composer.locator('.param-row').boundingBox();
        const runActions = await composer.locator('.composer-actions').boundingBox();
        assert.ok(runActions.x >= paramRow.x + paramRow.width);
        assert.ok(runActions.y < paramRow.y + paramRow.height && paramRow.y < runActions.y + runActions.height);
        assert.ok(recovery.y + recovery.height < dock.y);
        assert.ok(run.x + run.width < 375 && run.y + run.height < dock.y);
        assert.ok(await composer.locator('#runBtn button').isDisabled());

        await page.locator('#shell').focus();
        await page.keyboard.press('Control+a');
        const toolbar = page.locator('#smartNodeFloatingPortal');
        for(const value of copy.toolLabels){
            const label = toolbar.getByText(value,{exact:true});
            await label.waitFor({state:'visible'});
            const bounds = await label.boundingBox();
            assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 375 && bounds.y >= 0, value);
        }
        await page.waitForFunction(() => document.getElementById('smartNodeFloatingPortal').getBoundingClientRect().top
            >= document.querySelector('.smart-back').getBoundingClientRect().bottom);
        const tools = await toolbar.boundingBox();
        assert.ok(tools.x >= 0 && tools.x + tools.width <= 375);
        await capture(page,`multiselect-text-375-${language}`);
        const button = toolbar.getByRole('button',{name:copy.horizontal,exact:true});
        await button.focus();
        await page.locator('.smart-selection-preview[data-preview="horizontal"]').waitFor({state:'visible'});

        await page.locator('#smartLogToggle').click();
        const dialog = page.locator('#smartLogModal[open]');
        for(const name of [copy.settings,copy.locate,copy.diagnostics]){
            const control = dialog.getByRole('button',{name,exact:true});
            await control.click({trial:true});
            const bounds = await control.boundingBox();
            assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 375 && bounds.y + bounds.height <= 900, name);
        }
        await dialog.locator('.generation-log-technical summary').click();
        assert.equal(await dialog.locator('.generation-log-technical pre').textContent(),'model_not_found');
        await dialog.getByRole('button',{name:copy.locate,exact:true}).click();
        await target.and(page.locator('.selected')).waitFor({state:'visible'});
    });

    test(`Image Studio controls fit and guard edits at 375px (${language})`, async t => {
        let originalAvailable = false;
        const page = await openCanvas(t,{width:375,dock:'bottom',language,nodes:[{
            id:'retry',type:'smart-image',x:90,y:150,images:[{url:sampleImageUrl,kind:'image',natural_w:480,natural_h:320}],
        }],expectedFailure:(url,status) => url.pathname === sampleImageUrl && status === 503,mock:url => {
            return url.pathname === sampleImageUrl && !originalAvailable ? {status:503,headers:{'Cache-Control':'no-store'}} : null;
        }});
        await page.locator('#world [data-id="retry"] img').first().dblclick();
        const studio = page.locator('#imageEditModal[open]');
        const close = studio.locator('[part~="close-button"]').first();
        const modeBar = await studio.locator('#imageEditModeToolbar').boundingBox();
        assert.ok(modeBar.x + modeBar.width < (await close.boundingBox()).x);
        const crop = studio.getByRole('tab',{name:copy.crop,exact:true});
        await crop.click();
        const apply = studio.getByRole('button',{name:copy.apply,exact:true});
        assert.ok(await apply.isDisabled());
        const failure = studio.getByRole('button',{name:copy.retry,exact:true});
        originalAvailable = true;
        await failure.click();
        await studio.and(page.locator('[data-source-state="original-ready"]')).waitFor({state:'attached'});
        await apply.click({trial:true});
        const ratio = studio.locator('#cropRatioTabs button[data-value="2:3"]');
        const ratioBox = await ratio.boundingBox();
        assert.ok(ratioBox.x + ratioBox.width < 375);
        await ratio.click();
        await close.click();
        const confirmation = studio.locator('#imageStudioDiscardChanges[open]');
        await confirmation.getByRole('button',{name:copy.discard,exact:true}).click({trial:true});
        assert.equal(await confirmation.getAttribute('label'),copy.unsaved);
        await confirmation.getByRole('button',{name:copy.keep,exact:true}).click();
        assert.equal(await crop.getAttribute('aria-selected'),'true');
        assert.equal(await ratio.getAttribute('aria-checked'),'true');
    });
}
