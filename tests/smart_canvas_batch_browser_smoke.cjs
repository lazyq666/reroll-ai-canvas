const assert = require('node:assert/strict');
const {test} = require('node:test');
const h = require('./smart_canvas_batch_browser_helpers.cjs');

const nodeFor = (state,id) => state.nodes.find(node => node.id === id);
const resultsFor = (state,id) => state.nodes.filter(node => node.source === id && node.batch && node.type==='smart-image');
const expectedModels = ['google-mock','openai-mock'];
const twoModels = async page => {
    await h.toggleModel(page,'Mock Image 2');
    await h.closeModel(page);
};

async function batchLayout(page) {
    return page.evaluate(() => {
        const rect = selector => {
            const element = document.querySelector(selector);
            const {left,right,top,bottom,width,height} = element.getBoundingClientRect();
            return {left,right,top,bottom,width,height};
        };
        return {
            node:rect('.batch-smart-node.selected'),body:rect('.batch-smart-node.selected .node-body'),
            card:rect('.batch-smart-node.selected .canvas-batch-node'),
            prompt:rect('[data-batch-prompt]'),formula:rect('[data-batch-formula]'),
            params:rect('[data-batch-size-picker]'),start:rect('[data-batch-action="start"]'),
            picker:rect('[data-batch-picker]'),add:rect('[data-batch-action="pick"]'),
        };
    });
}

for(const viewport of [{width:1440,height:900},{width:390,height:780}]){
    test(`${viewport.width}px reference picker leaves the prompt and generation controls clear`,{timeout:45000},async t=>{
        const page = await h.manual(t,{viewport});
        await h.groupBatch(page);
        await page.waitForFunction(()=>!world.getAnimations().some(animation=>animation.playState==='running'));
        assert.deepEqual(await h.part(page,'terms').locator('.canvas-batch-term').allTextContents(),['Watercolor','Graphite']);
        await twoModels(page);
        await h.parameters(page);
        const closed = await batchLayout(page);
        assert.ok(closed.node.top>=0,JSON.stringify(closed));
        await h.shot(page,`after-${viewport.width}-group`);
        await h.action(page,'pick').click();
        await page.waitForFunction(()=>!world.getAnimations().some(animation=>animation.playState==='running'));
        const opened = await batchLayout(page);
        assert.ok(opened.node.top>=0,JSON.stringify(opened));
        assert.ok(opened.picker.bottom <= opened.prompt.top+0.5,JSON.stringify(opened));
        assert.ok(opened.prompt.bottom <= opened.params.top+0.5,JSON.stringify(opened));
        assert.ok(opened.prompt.bottom <= opened.start.top+0.5,JSON.stringify(opened));
        assert.ok(await page.locator('#composer.open').count() === 0);
        assert.ok(opened.node.height/opened.node.width > (closed.node.height+10)/closed.node.width);
        assert.ok(Math.abs(opened.body.width-opened.card.width)<0.5 && Math.abs(opened.body.height-opened.card.height)<0.5);
        assert.ok(opened.start.bottom <= opened.node.bottom+0.5,JSON.stringify(opened));
        assert.ok(Math.abs(opened.add.width-opened.node.width*45/440)<0.5,JSON.stringify(opened));
        await h.part(page,'search').click();
        await h.part(page,'search').fill('Extra');
        assert.equal(await h.part(page,'choices').getByRole('button').count(),1);
        await h.part(page,'choices').locator('img[data-media-state="ready"]').waitFor();
        await h.shot(page,`after-${viewport.width}-picker-expanded`);
        await h.part(page,'prompt').click();
        await h.action(page,'start').click({trial:true});
        await h.size(page).locator('[part="trigger"]').click();
        await h.size(page).locator('[part="trigger"]').click();
        await h.action(page,'pick').click();
        assert.ok(await h.part(page,'picker').isHidden());
        h.evidence(`after-${viewport.width}-group-measures`,{closed,opened,collapsed:await batchLayout(page)});
        await h.shot(page,`after-${viewport.width}-picker-collapsed`);
        await h.action(page,'pick').click();
        const chooser = page.waitForEvent('filechooser');
        await h.action(page,'upload').click();
        await (await chooser).setFiles('static/images/test/fixture.svg');
        await h.part(page,'remove').waitFor();
        assert.equal(await h.part(page,'images').locator('img').count(),3);
        await h.shot(page,`after-${viewport.width}-uploaded-reference`);
        await h.part(page,'remove').click();
        assert.equal(await h.part(page,'images').locator('img').count(),2);
    });

    test(`${viewport.width}px inline pickers are clickable at 75%, 100%, and 125%, even with neighboring nodes`,{timeout:65000},async t=>{
        const page = await h.manual(t,{viewport});
        const id = await h.groupBatch(page);
        const batch = h.node(page,id);
        const observations = [];
        for(const scale of [.75,1,1.25]){
            const prefix = `after-${viewport.width}-${scale*100}`;
            await h.placeInView(page,id,{scale,left:viewport.width===390 ? 64 : 530});
            const picker = h.model(page);
            await picker.locator('[part~="display-input"]').click();
            const rows = picker.locator('.ic-mp-row');
            await rows.last().waitFor();
            assert.equal(await rows.count(),2);
            assert.ok(await batch.getAttribute('data-batch-overlay') !== null);
            assert.ok(Number(await batch.evaluate(node=>getComputedStyle(node).zIndex))>0);
            const popup = await picker.locator('.ic-mp-root').boundingBox();
            assert.ok(popup && popup.x>=0 && popup.y>=0 && popup.x+popup.width<=viewport.width+0.5 && popup.y+popup.height<=viewport.height+0.5,JSON.stringify(popup));
            const openai = rows.filter({hasText:'OpenAI'});
            if(await openai.getAttribute('aria-selected')==='true') await openai.click();
            await openai.click();
            assert.equal(await rows.locator('.ic-mp-check').count(),2);
            await h.shot(page,prefix+'-models');
            await h.closeModel(page);
            await page.waitForFunction(id=>!document.querySelector(`[data-id="${id}"]`).hasAttribute('data-batch-overlay'),id);
            assert.equal(await picker.locator('[part~="display-input"]').inputValue(),'2 models');

            const size = h.size(page);
            await size.locator('[part="trigger"]').click();
            await size.locator('ic-aspect-ratio-picker button[data-value="16:9"]').click();
            await size.locator('[data-resolution="2K"]').click();
            await h.shot(page,prefix+'-size');
            const sizePanel = await size.locator('[part="panel"]').boundingBox();
            await size.locator('[part="trigger"]').click();
            await page.waitForFunction(id=>!document.querySelector(`[data-id="${id}"]`).hasAttribute('data-batch-overlay'),id);
            if(viewport.width===390 && scale>.75) await h.placeInView(page,id,{scale,left:viewport.width-13-440*scale});
            await h.action(page,'start').click({trial:true});
            assert.equal(await h.action(page,'start').innerText(),'Generate 8');
            if(viewport.width===390 && scale>.75) await h.shot(page,prefix+'-generate');
            observations.push({scale,popup,sizePanel,start:await h.action(page,'start').boundingBox()});
        }
        h.evidence(`after-${viewport.width}-zoom-measures`,observations);
    });

    test(`${viewport.width}px inline prompt keeps its editing session through Chrome IME and UI refresh`,{timeout:45000},async t=>{
        const page = await h.manual(t,{viewport,id:'canvas-batch-wiring-mock'});
        const id = await h.create(page,'canvas-batch',viewport.width===390 ? {x:72,y:78} : {x:765,y:105});
        const prompt = h.part(page,'prompt');
        await prompt.fill('前后');
        await prompt.press('Home');
        await prompt.press('ArrowRight');
        const original = await prompt.elementHandle();
        const cdp = await page.context().newCDPSession(page);
        await cdp.send('Input.imeSetComposition',{text:'海',selectionStart:1,selectionEnd:1});
        assert.equal(await prompt.inputValue(),'前海后');
        assert.equal(nodeFor(await h.snapshot(page),id).config.prompt,'前后');
        const selection = await prompt.evaluate(element=>[element.selectionStart,element.selectionEnd]);
        await h.ready(page,'zh');
        assert.ok(await original.evaluate(element=>document.activeElement===element));
        assert.deepEqual(await prompt.evaluate(element=>[element.selectionStart,element.selectionEnd]),selection);
        await cdp.send('Input.insertText',{text:'海边'});
        assert.equal(await prompt.inputValue(),'前海边后');
        assert.equal(nodeFor(await h.snapshot(page),id).config.prompt,'前海边后');
        const before = await h.snapshot(page);
        const box = await prompt.boundingBox();
        await page.mouse.move(box.x+box.width/2,box.y+box.height/2);
        await page.mouse.wheel(0,140);
        await prompt.press('h');
        assert.equal(await prompt.inputValue(),'前海边h后');
        assert.deepEqual((await h.snapshot(page)).view,before.view);
        assert.deepEqual(nodeFor(await h.snapshot(page),id).box,before.nodes.find(node=>node.id===id).box);
        await h.shot(page,`after-${viewport.width}-ime`);
    });
}

test('batch model picker shows all providers immediately and keeps multiple choices open', {timeout:45000}, async t=>{
    const page = await h.manual(t);
    const id = await h.groupBatch(page);
    const picker = h.model(page);
    await picker.locator('[part~="display-input"]').click();
    const rows = picker.locator('.ic-mp-row');
    assert.equal(await rows.count(),2);
    const google = rows.filter({hasText:'Google'});
    const openai = rows.filter({hasText:'OpenAI'});
    assert.match(await google.locator('.ic-mp-row-provider-icon').getAttribute('src'), /\/gemini\.svg/);
    assert.match(await openai.locator('.ic-mp-row-provider-icon').getAttribute('src'), /\/chatgpt\.svg/);
    await openai.click();
    assert.equal(await picker.locator('.ic-mp-row[aria-selected="true"] .ic-mp-check').count(),2);
    assert.ok(await picker.locator('.ic-mp-search-input').isVisible());
    await h.closeModel(page);
    assert.equal(await picker.locator('[part~="display-input"]').inputValue(),'2 models');
    assert.ok(await picker.locator(':scope > [slot="start"]').isHidden());
    assert.equal(await h.node(page,id).locator('.canvas-batch-model').count(),2);
});

async function mockGeneration(page,responseFor=()=>null) {
    const requests = [];
    const tasks = new Map();
    const released = new Set();
    let allowFinish = false;
    await page.route(/\/api\/canvas-image-tasks(?:\/[^?]*)?$/,async route => {
        const request = route.request();
        if(request.method() === 'POST'){
            const payload = request.postDataJSON();
            requests.push(payload);
            const id = 'mock-' + requests.length;
            const response = responseFor(payload,requests) || {};
            const [width,height] = response.dimensions || [1024,576];
            const images = Array.from({length:response.count ?? payload.n},(_,index) => ({
                url:`/api/storage-files/batch-mock/${width}x${height}/${id}-${index}.svg`,
                kind:'image',natural_w:width,natural_h:height
            }));
            tasks.set(id,response.error ? {status:'failed',error:response.error}
                : {status:'succeeded',result:{image_items:images}});
            return route.fulfill({json:{task_id:id,actor_id:'manual-test',status:'running'}});
        }
        const id = new URL(request.url()).pathname.split('/').pop();
        assert.ok(tasks.has(id),'Unknown mock task ' + id);
        return route.fulfill({json:allowFinish || released.has(id) ? tasks.get(id) : {status:'running'}});
    });
    return {requests,release(number){released.add('mock-'+number);},finish(){allowFinish = true;}};
}

function requestsOn(page,requests,count) {
    if(requests.length >= count) return Promise.resolve();
    return new Promise((resolve,reject) => {
        const timer = setTimeout(()=>{
            page.off('requestfinished',check);
            reject(new Error('Expected ' + count + ' submissions, observed ' + requests.length));
        },12000);
        function check(){
            if(requests.length < count) return;
            page.off('requestfinished',check);
            clearTimeout(timer);
            resolve();
        }
        page.on('requestfinished',check);
    });
}

for(const viewport of [{width:1440,height:900},{width:390,height:780}]){
test(`${viewport.width}px right-click creates a batch at the clicked point and saves a real header drag`, {timeout:60000}, async t => {
    const page = await h.manual(t,{viewport,id:'canvas-batch-wiring-mock'});
    const mobile = viewport.width===390;
    const point = mobile ? {x:72,y:78} : {x:1040,y:640};
    const id = await h.create(page,'canvas-batch',{...point,menuShot:`after-${viewport.width}-context-menu`});
    const batch = h.node(page,id);
    assert.equal(await batch.getAttribute('kind'),'batch');
    assert.equal(await h.batchId(page),id);
    assert.equal(await page.locator('#smartCanvasBatch').count(),0);
    const {box} = nodeFor(await h.snapshot(page),id);
    assert.deepEqual({x:box.x,y:box.y},point);
    await h.placeInView(page,id,{scale:mobile?.63:1,left:mobile?76:580,top:112});
    await h.shot(page,`after-${viewport.width}-new`);
    await h.part(page,'prompt').fill('First line\n中文第二行');
    const rect = await batch.locator('.canvas-batch-heading').boundingBox();
    await page.mouse.move(rect.x + 20,rect.y + rect.height/2);
    await page.mouse.down();
    await page.mouse.move(rect.x + 4,rect.y + rect.height/2 + 61,{steps:10});
    await page.mouse.up();
    const moved = nodeFor(await h.snapshot(page),id);
    assert.notDeepEqual([moved.box.x,moved.box.y],[box.x,box.y]);
    await h.shot(page,`after-${viewport.width}-dragged`);
    await h.checkpoint(page);
    await page.reload();
    await h.ready(page);
    assert.deepEqual(nodeFor(await h.snapshot(page),id),moved);
    await h.placeInView(page,id,{scale:mobile?.63:1,left:mobile?76:580,top:112});
    await batch.click({position:{x:14,y:14}});
    assert.equal(await h.part(page,'prompt').inputValue(),'First line\n中文第二行');
    await h.shot(page,`after-${viewport.width}-drag-refresh`);
});
}

test('a grouped batch keeps a compact slot and restores its full card when dragged out', {timeout:45000}, async t => {
    const page = await h.manual(t);
    const id = await h.groupBatch(page);
    const batch = h.node(page,id);
    await h.part(page,'prompt').fill('Keep the batch settings');
    await page.waitForFunction(()=>!world.getAnimations().some(animation=>animation.playState==='running'));
    const card = await batch.boundingBox();
    await h.node(page,'batch-extra-prompt').click({position:{x:13,y:13},modifiers:['Shift']});
    await page.locator('#smartMultiSelectionBox').click({button:'right'});
    await page.locator('[value="group-selection"]').click();
    const group = (await h.snapshot(page)).nodes.find(node=>node.type==='smart-group' && node.items?.includes(id));
    assert.ok(group);
    const tile = batch.locator('.canvas-batch-heading');
    assert.ok(await batch.locator('[data-batch-prompt]').isHidden());
    assert.ok((await batch.boundingBox()).height < card.height/2);
    await h.checkpoint(page);
    await page.reload();
    await h.ready(page);
    assert.ok(nodeFor(await h.snapshot(page),group.id).items.includes(id));
    await h.setView(page,{scale:.82,x:80,y:125});
    await h.shot(page,'after-1440-grouped-batch');
    const slot = await tile.boundingBox();
    const origin = {x:slot.x+slot.width/2,y:slot.y+slot.height/2};
    const target = await page.evaluate(({x,y})=>document.elementFromPoint(x,y)?.closest('ic-canvas-node')?.dataset.id,origin);
    assert.equal(target,id,JSON.stringify({origin,slot}));
    await page.mouse.move(origin.x,origin.y);
    await page.mouse.down();
    assert.equal(await page.evaluate(()=>canvasInteraction.active()?.kind),'detach-member');
    await page.mouse.move(1300,620,{steps:20});
    await page.mouse.up();
    assert.ok(!nodeFor(await h.snapshot(page),group.id).items.includes(id));
    await h.placeInView(page,id,{scale:1,left:740,top:110});
    assert.equal(await h.part(page,'prompt').inputValue(),'Keep the batch settings');
    assert.equal(await batch.locator('[data-port="in"],[data-port="out"]').count(),2);
    await h.shot(page,'after-1440-detached-batch');
});

test('the four real source ports, prompt edits and cut wire drive the formula and generation', {timeout:90000}, async t => {
    const page = await h.manual(t,{id:'canvas-batch-wiring-mock'});
    const id = await h.create(page,'canvas-batch',{x:775,y:160,menuShot:'fixture-desktop-menu'});
    const batch = h.node(page,id);
    assert.equal(await batch.locator('[data-port="in"],[data-port="out"]').count(),2);
    for(const source of ['batch-a','batch-b','batch-prompt-a','batch-prompt-b']) await h.connect(page,source,id);
    await page.waitForFunction(id=>document.querySelector(`[data-id="${id}"] [data-batch-images]`).querySelectorAll('img').length===2,id);
    await batch.locator('.canvas-batch-heading').click();
    assert.equal(await h.part(page,'images').locator('img').count(),2);
    await twoModels(page);
    assert.equal(await h.action(page,'start').innerText(),'Generate 8');
    assert.equal(await batch.locator('.canvas-batch-model').count(),2);
    assert.deepEqual(await batch.locator('.canvas-batch-model small').allTextContents(),['Google','OpenAI']);
    assert.equal(await batch.locator('.canvas-batch-model .model-vendor-icon img').count(),2);
    await h.shot(page,'fixture-desktop-wires');
    await h.disconnect(page,'batch-prompt-b',id);
    assert.equal(await h.action(page,'start').innerText(),'Generate 4');
    await h.connect(page,'batch-prompt-b',id);
    const prompt = h.node(page,'batch-prompt-b').locator('.prompt-node-text');
    await prompt.dblclick();
    await prompt.fill('Edited graphite');
    await batch.click({position:{x:15,y:18}});
    assert.equal(await h.action(page,'start').innerText(),'Generate 8');
    const consumer = await h.create(page,'generate',{x:1300,y:485});
    await page.waitForFunction(()=>!world.getAnimations().some(animation=>animation.playState==='running'));
    await batch.click({position:{x:15,y:18}});
    await h.connect(page,id,consumer);
    await batch.click({position:{x:15,y:18}});
    await h.parameters(page);
    await h.ready(page,'zh');
    assert.equal(await h.action(page,'start').innerText(),'生成 8 张');
    await h.shot(page,'fixture-desktop-composer-zh');
    await h.ready(page);
    await h.checkpoint(page);
    const requests = [];
    await page.route(/\/api\/canvas-image-tasks(?:\/[^?]*)?$/,async route => {
        if(route.request().method() === 'POST') requests.push(route.request().postDataJSON());
        await route.continue();
    });
    await h.start(page);
    await h.progress(page,'8/8 complete');
    h.partitions(await h.snapshot(page),id,['Mock Image 1','Mock Image 2'],2,2);
    assert.equal(requests.length,8);
    assert.deepEqual([...new Set(requests.map(item=>item.prompt))].sort(),['Edited graphite','Watercolor']);
    assert.deepEqual([...new Set(requests.map(item=>item.provider_id))].sort(),expectedModels);
    assert.ok(requests.every(item=>item.target_aspect_ratio==='16:9' && item.resolution_tier==='2K' && item.reference_images.length===1));
    const graph = await page.evaluate(({source,target}) => {
        const result = nodes.find(node=>node.generationBatchSourceNodeId===source);
        return [inputImagesFor(nodes.find(node=>node.id===target)).length,workflowInputImagesFor(result).length];
    },{source:id,target:consumer});
    assert.deepEqual(graph,[8,0]);
    await h.checkpoint(page);
    const complete = await h.snapshot(page);
    await page.reload();
    await h.ready(page);
    const reloaded = await h.snapshot(page);
    assert.deepEqual(resultsFor(reloaded,id),resultsFor(complete,id));
    assert.deepEqual(reloaded.connections,complete.connections);
    assert.equal(requests.length,8);
    await h.shot(page,'fixture-desktop-refresh');
    await page.locator('#smartResetView').click();
    await h.node(page,'batch-a').click({position:{x:18,y:24}});
    await page.locator('#shell').focus();
    await page.keyboard.press('Delete');
    await h.edge(page,'batch-a',id,false);
    await batch.click({position:{x:15,y:18}});
    assert.equal(await h.action(page,'start').innerText(),'Generate 4');
});

test('group and mixed selection create graph edges and preserve merge generation', {timeout:60000}, async t => {
    const page = await h.manual(t);
    const group = await h.groupBatch(page);
    await h.edge(page,'batch-group',group);
    assert.equal(await h.part(page,'images').locator('img').count(),2);
    assert.equal(await h.action(page,'start').innerText(),'Generate 4');
    await h.node(page,'batch-extra').click({position:{x:12,y:16}});
    await h.node(page,'batch-extra-prompt').click({position:{x:12,y:16},modifiers:['Shift']});
    await page.locator('[data-smart-multi-action="generate"]').waitFor();
    await page.locator('[data-smart-multi-action="batch"]').click();
    const multi = await h.batchId(page);
    assert.notEqual(multi,group);
    await h.edge(page,'batch-extra',multi);
    await h.edge(page,'batch-extra-prompt',multi);
    assert.equal(await h.part(page,'images').locator('img').count(),1);
    assert.equal(await h.action(page,'start').innerText(),'Generate 1');
    await h.part(page,'prompt').fill('水彩\n\n铅笔');
    assert.equal(await h.action(page,'start').innerText(),'Generate 3');
    await h.action(page,'pick').click();
    await h.part(page,'search').fill('Reference B');
    await h.part(page,'choices').getByText('Reference B',{exact:true}).click();
    await h.edge(page,'batch-b',multi);
    assert.equal(await h.action(page,'start').innerText(),'Generate 6');
    await h.part(page,'files').setInputFiles(['static/images/test/fixture.svg','static/images/test/fixture.svg']);
    await h.part(page,'remove').first().waitFor();
    assert.equal(await h.part(page,'remove').count(),2);
    assert.equal(await h.action(page,'start').innerText(),'Generate 12');
    await h.part(page,'remove').first().click();
    assert.equal(await h.action(page,'start').innerText(),'Generate 9');
});

test('group runs reserve two copy partitions, retry only missing slots, and add a new batch to the right', {timeout:110000}, async t => {
    const page = await h.manual(t);
    const mock = await mockGeneration(page,(item,requests)=>{
        const first = requests.filter(request=>request.prompt===item.prompt && request.model===item.model).length === 1;
        if(!first || item.model!=='mock-image-2') return null;
        return item.prompt === 'Watercolor' ? {count:1} : {error:'Mock failure'};
    });
    const id = await h.groupBatch(page);
    await twoModels(page);
    await h.part(page,'mode').filter({hasText:'Together'}).click();
    await h.parameters(page);
    await h.copies(page,2);
    await h.start(page);
    await requestsOn(page,mock.requests,3);
    assert.equal(mock.requests.length,3);
    const reserved = await h.snapshot(page);
    const first = resultsFor(reserved,id);
    assert.equal(first.length,8);
    const frames = h.partitions(reserved,id,['Copy 1','Copy 2'],2,2);
    assert.ok(mock.requests.every(item=>item.n===2 && item.reference_images.length===2 && item.target_aspect_ratio==='16:9'));
    mock.finish();
    await h.progress(page,'5/8 complete');
    await page.waitForFunction(id=>!window.SmartCanvasModules.canvasBatchHost.state(nodes.find(node=>node.id===id))?.active,id);
    await h.action(page,'failures').click();
    const graphiteFailure = h.part(page,'failure-list').getByRole('listitem').filter({hasText:'Graphite'});
    assert.equal(await graphiteFailure.locator('.canvas-batch-error').innerText(),'Generation failed');
    assert.doesNotMatch(await graphiteFailure.innerHTML(),/Mock failure/);
    await h.part(page,'failure-list').getByRole('listitem').filter({hasText:'Watercolor'}).locator('[data-batch-retry]').click();
    await h.progress(page,'6/8 complete');
    assert.deepEqual(mock.requests.slice(4).map(item=>[item.prompt,item.n]),[['Watercolor',1]]);
    await h.action(page,'retry-all').click();
    await h.progress(page,'8/8 complete');
    assert.deepEqual(mock.requests.slice(5).map(item=>[item.prompt,item.n]),[['Graphite',2]]);
    const one = resultsFor(await h.snapshot(page),id);
    assert.ok(one.every(output=>output.output));
    assert.deepEqual(one.map(output=>[output.id,output.box]),first.map(output=>[output.id,output.box]));
    await h.start(page);
    await page.waitForFunction(source=>nodes.filter(n=>n.generationBatchSourceNodeId===source&&n.images?.length).length===16,id);
    const after = resultsFor(await h.snapshot(page),id);
    const later = h.partitions(await h.snapshot(page),id,['Copy 1','Copy 2'],2,2);
    assert.equal(after.length,16);
    assert.ok(later[0].box.x >= Math.max(...frames.map(frame=>frame.box.x + frame.box.width)) + 63.5);
    assert.equal((await h.snapshot(page)).connections.filter(edge=>edge.from===id && edge.kind==='flow').length,4);
    await h.shot(page,'fixture-desktop-two-batches');
});

test('four varying inputs cluster copies and keep moved content in place after mixed, out-of-order returns', {timeout:90000}, async t => {
    const page = await h.manual(t,{viewport:{width:1440,height:900}});
    const mock = await mockGeneration(page,item=>({dimensions:item.provider_id==='google-mock' ? [512,1024] : [1024,576]}));
    const source = await h.groupBatch(page);
    await twoModels(page);
    await h.parameters(page);
    await h.copies(page,2);
    assert.equal(await h.action(page,'start').innerText(),'Generate 16');
    await h.start(page);
    await requestsOn(page,mock.requests,3);
    await page.waitForFunction(()=>!world.getAnimations().some(animation=>animation.playState==='running'));
    const reserved = await h.snapshot(page);
    const frames = h.partitions(reserved,source,['Mock Image 1','Mock Image 2'],2,4);
    const firstRow = frames[0].items.map(id=>nodeFor(reserved,id)).filter(node=>node.box.y === nodeFor(reserved,frames[0].items[0]).box.y);
    const gaps = firstRow.slice(1).map((node,index)=>node.box.x-firstRow[index].box.x-firstRow[index].box.width);
    assert.deepEqual(gaps,[12,44,12]);
    await h.shot(page,'fixture-desktop-4d-pending');
    mock.release(2);
    await h.progress(page,'2/16 complete');
    const partial = resultsFor(await h.snapshot(page),source).filter(node=>node.output);
    assert.ok(partial.every(node=>node.output.includes('mock-2-')));
    const movable = partial[0].id;
    await h.placeInView(page,movable,{scale:.65,left:360,top:240});
    const bounds = await h.node(page,movable).boundingBox();
    await page.mouse.move(bounds.x+20,bounds.y+20);
    await page.mouse.down();
    await page.mouse.move(bounds.x+84,bounds.y+510,{steps:16});
    await page.mouse.up();
    const moved = nodeFor(await h.snapshot(page),movable).box;
    assert.notDeepEqual(moved,nodeFor(reserved,movable).box);
    mock.finish();
    await page.waitForFunction(source=>nodes.filter(node=>node.generationBatchSourceNodeId===source && node.images?.length).length===16,source);
    await h.checkpoint(page);
    const complete = await h.snapshot(page);
    assert.deepEqual(nodeFor(complete,movable).box,moved);
    for(const node of resultsFor(complete,source).filter(node=>node.id!==movable)){
        assert.deepEqual(node.box,nodeFor(reserved,node.id).box);
    }
    assert.ok(resultsFor(complete,source).some(node=>node.output?.includes('/512x1024/')));
    await h.setView(page,reserved.view);
    await h.shot(page,'fixture-desktop-4d-mixed');
});

test('no-reference batch cancels queued work and another node keeps its own separate editor state', {timeout:90000}, async t => {
    const page = await h.manual(t);
    const mock = await mockGeneration(page);
    const id = await h.create(page,'canvas-batch',{x:1040,y:640});
    await h.part(page,'prompt').fill('One\nTwo\nThree');
    await twoModels(page);
    await h.parameters(page);
    assert.equal(await h.action(page,'start').innerText(),'Generate 6');
    await h.start(page);
    await requestsOn(page,mock.requests,3);
    await h.action(page,'cancel').click();
    await h.progress(page,'0/6 complete · 3 cancelled');
    await h.shot(page,'after-1440-cancelled');
    const second = await h.create(page,'canvas-batch',{x:1060,y:800});
    assert.notEqual(id,second);
    assert.equal(await h.part(page,'prompt').inputValue(),'');
    assert.ok(await h.part(page,'results').isHidden());
    await h.part(page,'prompt').fill('Different draft');
    mock.finish();
    await page.waitForFunction(source=>nodes.filter(n=>n.generationBatchSourceNodeId===source&&n.images?.length).length===3,id);
    assert.equal(mock.requests.length,3);
    assert.ok(mock.requests.every(request=>!request.reference_images.length && request.target_aspect_ratio==='16:9' && request.resolution_tier==='2K'));
    assert.equal(nodeFor(await h.snapshot(page),id).config.prompt,'One\nTwo\nThree');
    assert.equal(nodeFor(await h.snapshot(page),second).config.prompt,'Different draft');
});

test('390px batch uses the actual shared pickers and keeps the first result clear of the dock', {timeout:90000}, async t => {
    const page = await h.manual(t,{viewport:{width:390,height:780}});
    const mock = await mockGeneration(page);
    const id = await h.groupBatch(page);
    await h.toggleModel(page,'Mock Image 2');
    assert.equal(await h.model(page).locator('.ic-mp-row-provider-icon').count(),1);
    await h.shot(page,'fixture-mobile-models');
    await h.closeModel(page);
    await h.parameters(page);
    assert.equal(await h.size(page).locator('ic-aspect-ratio-picker').count(),1);
    for(const control of [h.model(page),h.size(page),h.action(page,'start')]){
        const box = await control.boundingBox();
        assert.ok(box && box.x >= 0 && box.x + box.width <= 390.5 && box.y + box.height <= 780);
    }
    await h.shot(page,'fixture-mobile-composer');
    await h.ready(page,'zh');
    assert.equal(await h.action(page,'start').innerText(),'生成 8 张');
    await h.shot(page,'fixture-mobile-composer-zh');
    await h.ready(page);
    await h.start(page);
    await requestsOn(page,mock.requests,3);
    await page.waitForFunction(()=>!world.getAnimations().some(animation=>animation.playState==='running'));
    const resultScene = await h.snapshot(page);
    const results = resultsFor(resultScene,id);
    const frames = h.partitions(resultScene,id,['Mock Image 1','Mock Image 2'],2,2);
    const first = h.node(page,results[0].id);
    const last = h.node(page,results.at(-1).id);
    const dock = await page.locator('#smartCanvasDock').boundingBox();
    const placeholder = await first.boundingBox();
    assert.ok(placeholder.x >= dock.x + dock.width + 7.5 && placeholder.x + placeholder.width <= 390.5,JSON.stringify({placeholder,dock}));
    const trailing = await last.boundingBox();
    assert.ok(trailing.y+trailing.height<=780,JSON.stringify(trailing));
    const minimap = await page.locator('#minimap').boundingBox();
    for(const frame of frames){
        const box = await h.node(page,frame.id).boundingBox();
        const title = await h.node(page,frame.id).locator('.smart-container-navigation-badge').boundingBox();
        assert.ok(box.x >= dock.x+dock.width+7.5 && box.x+box.width <= 390.5,JSON.stringify({box,dock}));
        assert.ok(!minimap || box.y+box.height <= minimap.y+0.5,JSON.stringify({box,minimap}));
        assert.ok(title && title.x+title.width <= box.x+box.width+1,JSON.stringify({box,title}));
    }
    mock.finish();
    await h.progress(page,'8/8 complete');
    const badge = await first.locator('.canvas-batch-result-badges .image-model-metadata-tag').boundingBox();
    assert.ok(badge && badge.x >= dock.x + dock.width + 7.5);
    await first.locator('.node-body img').first().evaluate(image=>image.decode());
    await h.shot(page,'fixture-mobile-results');
    await h.inspectResultBadges(page,results[0].id,'after-390-result-label');
});

test('a saved splitter and loop still run both historical prompts', {timeout:60000}, async t => {
    const page = await h.manual(t,{id:'canvas-batch-legacy-mock'});
    const prompts = await h.node(page,'legacy-splitter').locator('.prompt-node-segment p').allTextContents();
    assert.deepEqual(prompts,['Legacy one','Legacy two']);
    await page.locator('[data-loop-run="legacy-loop"]').click();
    await page.waitForFunction(()=>nodes.filter(node=>node.loopSourceId==='legacy-loop' && node.images?.length).length===2);
});

test('disjoint model capabilities use compatible settings for each request', {timeout:60000}, async t => {
    const page = await h.manual(t);
    const mock = await mockGeneration(page);
    await page.route('**/api/model-capabilities?*',async route => {
        const query = new URL(route.request().url()).searchParams;
        const model = query.get('model');
        if(query.get('operation')!=='image.edit') return route.continue();
        const original = await (await route.fetch()).json();
        const [ratio,resolution] = model==='mock-image-1' ? ['1:1','1K'] : ['16:9','2K'];
        original.parameters.aspect_ratio.values = [ratio];
        original.parameters.resolution_tier.values = [resolution];
        Object.assign(original.media_contract,{
            aspect_ratios:[ratio],resolution_tiers:[resolution],default_resolution_tier:resolution
        });
        return route.fulfill({json:original});
    });
    await h.groupBatch(page);
    await twoModels(page);
    await h.part(page,'mode').filter({hasText:'Together'}).click();
    await h.start(page);
    await requestsOn(page,mock.requests,3);
    mock.finish();
    await h.progress(page,'4/4 complete');
    assert.deepEqual([...new Set(mock.requests.map(item=>[item.model,item.target_aspect_ratio,item.resolution_tier].join('|')))].sort(),
        ['mock-image-1|1:1|1K','mock-image-2|16:9|2K']);
});

test('multi-selected image nodes can wire from the selection plus button onto a batch node', {timeout:60000}, async t => {
    const page = await h.manual(t,{id:'canvas-batch-wiring-mock'});
    const id = await h.create(page,'canvas-batch',{x:775,y:160});
    const batch = h.node(page,id);
    await h.node(page,'batch-a').click({position:{x:20,y:20}});
    await h.node(page,'batch-b').click({position:{x:20,y:20},modifiers:['Shift']});
    await page.waitForFunction(() => document.querySelector('#smartMultiSelectionBox')?.hasAttribute('quick-add-visible'));
    const trigger = await page.evaluate(() => {
        const rect = document.querySelector('#smartMultiSelectionBox').quickAddTrigger.getBoundingClientRect();
        return {x:rect.left + rect.width / 2, y:rect.top + rect.height / 2};
    });
    const box = await batch.boundingBox();
    const target = {x:box.x + 24, y:box.y + box.height / 2};
    await page.mouse.move(trigger.x, trigger.y);
    await page.mouse.down();
    await page.mouse.move(target.x, target.y, {steps:18});
    const hover = await page.evaluate(() => portDragState?.hoverTargetId || '');
    assert.equal(hover, id);
    await page.mouse.up();
    await h.edge(page,'batch-a',id);
    await h.edge(page,'batch-b',id);
    await page.waitForFunction(nodeId => document.querySelector(`[data-id="${nodeId}"] [data-batch-images]`)
        ?.querySelectorAll('img').length === 2, id);
    assert.equal(await h.part(page,'modes').isHidden(), false);
});
