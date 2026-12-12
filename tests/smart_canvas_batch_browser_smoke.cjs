const assert = require('node:assert/strict');
const {test} = require('node:test');
const h = require('./smart_canvas_batch_browser_helpers.cjs');

const nodeFor = (state,id) => state.nodes.find(node => node.id === id);
const resultsFor = (state,id) => state.nodes.filter(node => node.source === id && node.batch);
const expectedModels = ['google-mock','openai-mock'];
const twoModels = async page => {
    await h.toggleModel(page,'Mock Image 2');
    await h.closeModel(page);
};

async function mockGeneration(page,responseFor=()=>null) {
    const requests = [];
    const tasks = new Map();
    let allowFinish = false;
    await page.route(/\/api\/canvas-image-tasks(?:\/[^?]*)?$/,async route => {
        const request = route.request();
        if(request.method() === 'POST'){
            const payload = request.postDataJSON();
            requests.push(payload);
            const id = 'mock-' + requests.length;
            const response = responseFor(payload,requests) || {};
            const images = Array.from({length:response.count ?? payload.n},(_,index) => ({
                url:'/api/storage-files/batch-mock/1024x576/' + id + '-' + index + '.svg',kind:'image',natural_w:1024,natural_h:576
            }));
            tasks.set(id,response.error ? {status:'failed',error:response.error}
                : {status:'succeeded',result:{image_items:images}});
            return route.fulfill({json:{task_id:id,actor_id:'manual-test',status:'running'}});
        }
        const id = new URL(request.url()).pathname.split('/').pop();
        assert.ok(tasks.has(id),'Unknown mock task ' + id);
        return route.fulfill({json:allowFinish ? tasks.get(id) : {status:'running'}});
    });
    return {requests,finish(){allowFinish = true;}};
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

test('right-click creates a selected batch node at the clicked point and saves its position', {timeout:60000}, async t => {
    const page = await h.manual(t);
    const point = {x:1040,y:640};
    const id = await h.create(page,'canvas-batch',point);
    const batch = h.node(page,id);
    assert.equal(await batch.getAttribute('kind'),'batch');
    assert.equal(await h.batchId(page),id);
    assert.equal(await page.locator('#smartCanvasBatch').count(),0);
    const {box} = nodeFor(await h.snapshot(page),id);
    assert.deepEqual({x:box.x,y:box.y},point);
    await h.part(page,'prompt').fill('First line\n中文第二行');
    const rect = await batch.locator('.node-body').boundingBox();
    await page.mouse.move(rect.x + 18,rect.y + 18);
    await page.mouse.down();
    await page.mouse.move(rect.x - 62,rect.y - 30,{steps:7});
    await page.mouse.up();
    const moved = nodeFor(await h.snapshot(page),id);
    assert.notDeepEqual(moved.box,box);
    await h.checkpoint(page);
    await page.reload();
    await h.ready(page);
    assert.deepEqual(nodeFor(await h.snapshot(page),id),moved);
    await batch.click({position:{x:14,y:14}});
    assert.equal(await h.part(page,'prompt').inputValue(),'First line\n中文第二行');
});

test('the four real source ports, prompt edits and cut wire drive the formula and generation', {timeout:90000}, async t => {
    const page = await h.manual(t,{id:'canvas-batch-wiring-mock'});
    const id = await h.create(page,'canvas-batch',{x:775,y:160,menuShot:'fixture-desktop-menu'});
    const batch = h.node(page,id);
    assert.equal(await batch.locator('[data-port="in"],[data-port="out"]').count(),2);
    for(const source of ['batch-a','batch-b','batch-prompt-a','batch-prompt-b']) await h.connect(page,source,id);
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
    const consumer = await h.create(page,'generate',{x:1280,y:415});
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
    h.column(resultsFor(await h.snapshot(page),id));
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

test('group runs reserve one column, retry only missing slots, and add a new column to the right', {timeout:110000}, async t => {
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
    const first = resultsFor(await h.snapshot(page),id);
    assert.equal(first.length,8);
    h.column(first);
    assert.ok(mock.requests.every(item=>item.n===2 && item.reference_images.length===2 && item.target_aspect_ratio==='16:9'));
    mock.finish();
    await h.progress(page,'5/8 complete');
    await h.action(page,'failures').click();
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
    const two = after.filter(output=>output.batch!==one[0].batch);
    h.column(two);
    assert.ok(two[0].box.x >= Math.max(...one.map(output=>output.box.x + output.box.width)) + 63.5);
    assert.equal((await h.snapshot(page)).connections.filter(edge=>edge.from===id && edge.kind==='flow').length,16);
    await h.shot(page,'fixture-desktop-two-columns');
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
    const second = await h.create(page,'canvas-batch',{x:1050,y:118});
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
    const results = resultsFor(await h.snapshot(page),id);
    h.column(results);
    const first = h.node(page,results[0].id);
    const dock = await page.locator('#smartCanvasDock').boundingBox();
    const placeholder = await first.boundingBox();
    assert.ok(placeholder.x >= dock.x + dock.width + 7.5 && placeholder.x + placeholder.width <= 390.5);
    mock.finish();
    await h.progress(page,'8/8 complete');
    const badge = await first.locator('.canvas-batch-result-badges .image-model-metadata-name').boundingBox();
    assert.ok(badge && badge.x >= dock.x + dock.width + 7.5);
    await first.locator('.node-body img').first().evaluate(image=>image.decode());
    await h.shot(page,'fixture-mobile-results');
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
