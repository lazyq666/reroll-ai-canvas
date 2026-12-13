const assert = require('node:assert/strict');
const {test} = require('node:test');
const {startLiveApp,stopLiveApp,fillIcInput,clickIcButton,makeTestPngBuffer} = require('./e2e/helpers.cjs');
const h = require('./smart_canvas_batch_browser_helpers.cjs');

const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
const wait = (page,predicate,args) => page.waitForFunction(predicate,args,{timeout:15000});

async function workspace(t,title,viewport) {
    const app = await startLiveApp({extraEnv:{E2E_CANVAS_BATCH:'1'}});
    t.after(() => stopLiveApp(app));
    const page = await h.launch(t,viewport);
    page.setDefaultTimeout(18000);
    page.on('websocket',socket => socket.on('framereceived',({payload}) => {
        try {
            const message = JSON.parse(payload);
            if(message.type === 'mutation_rejected') t.diagnostic(JSON.stringify({code:message.code,message:message.message}));
        } catch {}
    }));
    await page.route('**/*',route => new URL(route.request().url()).origin === app.baseUrl ? route.continue() : route.abort());
    await page.goto(app.baseUrl+'/login');
    await fillIcInput(page,'#username',app.admin_username);
    await fillIcInput(page,'#password',app.admin_password);
    await clickIcButton(page,'#login-submit');
    await page.waitForURL(app.baseUrl+'/');
    await wait(page,()=>Boolean(document.querySelector('#frame-canvas')));
    return {page,app,...await openDocument(page,app,title)};
}

async function openDocument(page,app,title) {
    const response = await page.request.post(app.baseUrl+'/api/canvases',{
        data:{title,kind:'smart',project:'default'}
    });
    assert.ok(response.ok());
    const data = await response.json();
    const id = data.canvas?.id || data.id;
    const url = app.baseUrl+'/static/smart-canvas.html?id='+encodeURIComponent(id);
    await page.goto(url);
    await h.ready(page);
    await wait(page,()=>window.SmartCanvasModules.canvasBatchHost.catalog().length===2);
    return {id,url};
}

async function prompt(page,value,point) {
    const id = await h.create(page,'prompt',point);
    const editor = h.node(page,id).locator('.prompt-node-text');
    await editor.dblclick();
    await editor.fill(value);
    await page.locator('#shell').focus();
    return id;
}
async function image(page,name,rgb,point) {
    await page.mouse.click(point.x,point.y,{button:'right'});
    const picker = page.waitForEvent('filechooser');
    await page.locator('#createMenu [value="upload"]').click();
    await (await picker).setFiles({
        name,mimeType:'image/png',buffer:makeTestPngBuffer(160,90,rgb)
    });
    return page.evaluate(async filename => {
        for(let attempt=0;attempt<100;attempt++){
            const node = nodes.find(node=>node.images?.some(image=>image.name===filename));
            if(node) return node.id;
            await new Promise(resolve=>setTimeout(resolve,40));
        }
        throw new Error('The actual upload did not create an image node');
    },name);
}

async function toggleGoogle(page) {
    await h.toggleModel(page,'Google');
    await h.closeModel(page);
}
async function comparePickers(page,prefix='live-desktop') {
    const ordinary = page.locator('#dynamicParams ic-select[data-smart-select-param="modelChoice"]');
    const ordinarySize = page.locator('#dynamicParams ic-generation-settings-picker');
    await ordinary.locator('[part~="display-input"]').click();
    await ordinary.locator('.ic-mp-search-input').fill('OpenAI');
    await ordinary.locator('.ic-mp-row').filter({hasText:'OpenAI'}).waitFor();
    await h.shot(page,prefix+'-ordinary-models');
    await ordinary.locator('.ic-mp-search-input').press('Escape');
    await ordinary.locator('.ic-mp-search-input').press('Escape');
    await ordinarySize.locator('[part="trigger"]').click();
    await ordinarySize.locator('ic-aspect-ratio-picker').waitFor();
    const constructors = await page.evaluate(()=>{
        const model = document.querySelector('#dynamicParams [data-smart-select-param="modelChoice"]');
        const size = document.querySelector('#dynamicParams ic-generation-settings-picker');
        const ratio = size.shadowRoot.querySelector('ic-aspect-ratio-picker');
        return [model,size,ratio].map(element=>[element.localName,element.constructor===customElements.get(element.localName)]);
    });
    await h.shot(page,prefix+'-ordinary-size');
    await ordinarySize.locator('[part="trigger"]').click();
    return constructors;
}

async function verifyFailedRows(page, prefix) {
    const list = h.part(page,'failure-list');
    const reasons = list.locator('.canvas-batch-error');
    const measure = () => list.evaluate(element => {
        const frame = element.getBoundingClientRect();
        const rows = [...element.children].map(row=>row.getBoundingClientRect());
        return {
            top:frame.top,bottom:frame.bottom,rows:rows.map(({top,bottom})=>({top,bottom})),
            scroll:element.scrollTop,capacity:element.scrollHeight-element.clientHeight
        };
    });
    for (const [lang,reason] of [['en','Unsupported parameter'],['zh','参数不受支持']]) {
        await h.ready(page,lang);
        assert.deepEqual(await reasons.allTextContents(),Array(4).fill(reason));
        assert.doesNotMatch(await list.innerHTML(),/E2E batch retry fixture|HTTP 400|接口错误|upstream-fixture-payload/);
        const initial = await measure();
        assert.ok(initial.capacity > 0,JSON.stringify(initial));
        assert.ok(Math.abs(initial.rows[2].bottom-initial.bottom)<1 && initial.rows[3].top>=initial.bottom-1,JSON.stringify(initial));
        const view = await h.snapshot(page);
        await h.shot(page,prefix+'-failures-'+lang);
        const rect = await list.boundingBox();
        await page.mouse.move(rect.x+rect.width/2,rect.y+rect.height/2);
        await page.mouse.wheel(0,410);
        const element = await list.elementHandle();
        await page.waitForFunction(list=>list.scrollTop>=list.scrollHeight-list.clientHeight-1,element);
        const end = await measure();
        assert.ok(end.rows.at(-1).top >= end.top-1 && end.rows.at(-1).bottom <= end.bottom+1,JSON.stringify(end));
        assert.deepEqual((await h.snapshot(page)).view,view.view,'Wheel scrolls failures without moving the canvas');
        await list.locator('[data-batch-retry]').last().click({trial:true});
        await h.shot(page,prefix+'-failures-end-'+lang);
        await page.mouse.move(rect.x+rect.width/2,rect.y+rect.height/2);
        await page.mouse.wheel(0,-410);
        await page.waitForFunction(list=>list.scrollTop===0,element);
        await element.dispose();
        h.evidence(prefix+'-failures-measure-'+lang,{initial,end});
    }
    await h.ready(page);
}

for(const viewport of [{width:1440,height:900},{width:390,height:780}]){
test(`${viewport.width}px real SQLite preserves four mouse-wired inputs, same-name model partitions, retry, and two batches`, {timeout:160000}, async t => {
    const {page,app} = await workspace(t,'Ordinary Composer comparison',viewport);
    const mobile = viewport.width===390;
    const prefix = mobile ? 'live-mobile-wired' : 'live-desktop';
    let standard;
    if(!mobile){
        const normal = await h.create(page,'generate',{x:505,y:200});
        assert.equal(await h.node(page,normal).getAttribute('kind'),'generation');
        standard = await comparePickers(page);
    }
    const {id} = await openDocument(page,app,'Batch graph acceptance');
    const graphView = mobile ? {scale:.28,x:78,y:88} : {scale:.75,x:78,y:80};
    const point = async (x,y)=>{
        await h.setView(page,graphView);
        return {x:Math.round(graphView.x+x*graphView.scale),y:Math.round(graphView.y+y*graphView.scale)};
    };
    const imageA = await image(page,'reference-ocean.png',[57,113,151],await point(260,146));
    const imageB = await image(page,'reference-clay.png',[182,114,96],await point(260,514));
    const promptA = await prompt(page,'Sculptural light',await point(mobile?362:750,mobile?820:155));
    const promptB = await prompt(page,'Batch retry test',await point(mobile?362:750,mobile?1070:480));
    const batch = await h.create(page,'canvas-batch',await point(mobile?650:1090,mobile?478:140));
    await h.checkpoint(page);
    await h.setView(page,graphView);
    await h.node(page,batch).click({position:{x:16,y:16}});
    for(const from of [imageA,imageB,promptA,promptB]) await h.connect(page,from,batch);
    const focusNode = async () => {
        await h.placeInView(page,batch,{scale:mobile?.66:.85,left:mobile?76:560});
        await h.node(page,batch).locator('.canvas-batch-heading').click();
    };
    await focusNode();
    assert.equal(await h.action(page,'start').innerText(),'Generate 4');
    await h.toggleModel(page,'Google');
    assert.ok(await h.model(page).locator('.ic-mp-row-provider-icon[src]').count());
    await h.shot(page,prefix+'-batch-models');
    await h.closeModel(page);
    assert.equal(await h.action(page,'start').innerText(),'Generate 8');
    const selected = h.node(page,batch).locator('.canvas-batch-model');
    assert.deepEqual((await selected.locator('small').allTextContents()).sort(),['Google','OpenAI']);
    assert.equal(new Set(await selected.locator(':scope > span:not(.model-vendor-icon)').allTextContents()).size,1,'Both providers expose the same raw model');
    assert.equal(await selected.locator('.model-vendor-icon img[src]').count(),2);
    const collapsed = h.model(page).locator('[part~="display-input"]');
    assert.equal(await collapsed.inputValue(),'2 models');
    assert.ok(await h.model(page).locator(':scope > [slot="start"]').isHidden());
    await h.size(page).locator('[part="trigger"]').click();
    const shared = await page.evaluate(()=>{
        const model = document.querySelector('.batch-smart-node.selected [data-smart-select-param="batchModels"]');
        const size = document.querySelector('.batch-smart-node.selected ic-generation-settings-picker');
        return [model,size,size.shadowRoot.querySelector('ic-aspect-ratio-picker')]
            .map(element=>[element.localName,element.constructor===customElements.get(element.localName)]);
    });
    if(standard) assert.deepEqual(shared,standard);
    assert.ok(shared.every(([,same])=>same));
    await h.shot(page,prefix+'-batch-size');
    await h.size(page).locator('[part="trigger"]').click();
    await h.parameters(page);
    await h.setView(page,graphView);
    await h.disconnect(page,promptA,batch);
    assert.equal(await h.action(page,'start').innerText(),'Generate 4');
    await h.shot(page,prefix+'-cut-wire');
    await h.connect(page,promptA,batch);
    await h.node(page,batch).locator('.canvas-batch-heading').click();
    assert.equal(await h.action(page,'start').innerText(),'Generate 8');
    await h.shot(page,prefix+'-four-wires');
    await focusNode();
    await h.checkpoint(page);
    const requests = [];
    page.on('request',request=>{
        if(request.method()==='POST' && request.url()===app.baseUrl+'/api/canvas-image-tasks'){
            requests.push(request.postDataJSON());
        }
    });
    await h.start(page);
    try {
        await wait(page,id => !window.SmartCanvasModules.canvasBatchHost.state(nodes.find(node=>node.id===id))?.active,batch);
        await h.progress(page,'4/8 complete');
    } catch(error) {
        const stub = await (await page.request.get(app.stubUrl+'/__requests')).json();
        t.diagnostic(JSON.stringify({requests:requests.map(({provider_id,prompt})=>[provider_id,prompt]),
            provider:stub.requests.map(({path,body})=>[path,body.prompt])}));
        await h.shot(page,prefix+'-progress-failed');
        throw error;
    }
    assert.equal(requests.length,8);
    await h.checkpoint(page);
    await page.reload();
    await h.ready(page);
    await focusNode();
    await h.progress(page,'4/8 complete');
    assert.equal(requests.length,8);
    assert.ok((await page.request.post(app.stubUrl+'/__allow_batch_retry')).ok());
    await h.action(page,'failures').click();
    assert.equal(await h.part(page,'failure-list').locator('[data-batch-retry]').count(),4);
    await verifyFailedRows(page,prefix);
    const failed = (await h.snapshot(page)).nodes.find(node=>node.source===batch && node.type==='smart-image' && !node.output);
    await h.placeInView(page,failed.id,{scale:mobile?.5:.85,left:mobile?76:560});
    const failureCard = h.node(page,failed.id).locator('[data-node-generation-failure]');
    assert.equal(await failureCard.locator('.upload-node-title').innerText(),'Unsupported parameter');
    await failureCard.getByRole('button',{name:'View logs'}).click();
    await page.locator('#smartLogModal[open] .generation-log-dialog').waitFor();
    await h.shot(page,prefix+'-failure-logs');
    await page.keyboard.press('Escape');
    await page.locator('#smartLogModal:not([open])').waitFor({state:'attached'});
    await focusNode();
    if(!await h.part(page,'failure-list').isVisible()) await h.action(page,'failures').click();
    await h.part(page,'failure-list').locator('[data-batch-retry]').last().click();
    await h.progress(page,'5/8 complete');
    assert.equal(requests.length,9);
    await h.action(page,'retry-all').click();
    await h.progress(page,'8/8 complete');
    assert.equal(requests.length,12);
    assert.ok(requests.slice(8).every(request=>request.prompt==='Batch retry test' && request.n===1));
    const parameters = requests.map(request=>[request.target_aspect_ratio,request.resolution_tier,request.reference_images.length]);
    assert.deepEqual(parameters,Array(12).fill(['16:9','2K',1]));
    assert.deepEqual([...new Set(requests.map(request=>request.provider_id))].sort(),['e2e-google','e2e-openai']);
    const titles = ['OpenAI · e2e-image-v1','Google · e2e-image-v1'];
    const first = h.partitions(await h.snapshot(page),batch,titles,2,2);
    assert.ok(await h.part(page,'results').isHidden());
    await focusNode();
    await h.start(page);
    await wait(page,source=>nodes.filter(node=>node.generationBatchSourceNodeId===source && node.images?.length).length===16,batch);
    await wait(page,source=> !window.SmartCanvasModules.canvasBatchHost.state(nodes.find(node=>node.id===source)).active,batch);
    const complete = await h.snapshot(page);
    const second = h.partitions(complete,batch,titles,2,2);
    const secondOutput = second[0].items[0];
    assert.ok(second[0].box.x >= Math.max(...first.map(node=>node.box.x+node.box.width))+63.5);
    await h.shot(page,prefix+'-second-batch');

    await h.checkpoint(page);
    const saved = await (await page.request.get(app.baseUrl+'/api/canvases/'+id)).json();
    assert.ok((saved.canvas || saved).nodes.some(node=>node.id===batch && node.batchConfig.models.length===2));
    assert.equal((saved.canvas || saved).connections.filter(edge=>edge.to===batch&&edge.kind==='input').length,4);
    await page.reload();
    await h.ready(page);
    const restored = await h.snapshot(page);
    const byId = (left,right) => left.id.localeCompare(right.id);
    assert.deepEqual(restored.nodes.sort(byId),complete.nodes.sort(byId));
    assert.deepEqual(restored.connections,complete.connections);
    assert.equal(requests.length,20);
    await h.shot(page,prefix+'-refresh');
    const result = await h.node(page,secondOutput).boundingBox();
    assert.ok(result);
    await page.mouse.move(result.x + result.width/2,result.y + result.height/2);
    await page.keyboard.down(modifier);
    try {
        await page.mouse.wheel(0,-520);
        await wait(page,scale=>viewport.scale>scale,restored.view.scale);
    } finally {
        await page.keyboard.up(modifier);
    }
    await h.shot(page,prefix+'-output-detail');
    if(!mobile) await h.inspectResultBadges(page,secondOutput,'after-1440-result-label');

    const stub = await (await page.request.get(app.stubUrl+'/__requests')).json();
    const edits = stub.requests.filter(request=>request.path.endsWith('/images/edits'));
    assert.ok(edits.length>=20);
    assert.ok(edits.every(({body})=>body.has_image_field));

});
}

test('one Canvas undo removes a reserved batch and ignores its late provider responses', {timeout:70000}, async t => {
    const {page} = await workspace(t,'Undo a partitioned batch',{width:1440,height:900});
    const source = await h.create(page,'canvas-batch',{x:160,y:190});
    await h.part(page,'prompt').fill('Batch queued dawn\nBatch queued dusk');
    await toggleGoogle(page);
    await h.checkpoint(page);
    const waitForSubmission = () => page.waitForResponse(response=>response.request().method()==='POST'
        && new URL(response.url()).pathname==='/api/canvas-image-tasks' && response.ok());
    const running = waitForSubmission();
    await h.start(page);
    await running;
    const submitted = await h.snapshot(page);
    const run = submitted.nodes.find(node=>node.id===source).last.id;
    const reserved = submitted.nodes.filter(node=>node.batch===run).map(node=>node.id);
    assert.equal(reserved.length,6);
    await h.checkpoint(page);
    await page.keyboard.press(modifier+'+z');
    await wait(page,runId=>!nodes.some(node=>node.generationBatchId===runId),run);
    await wait(page,()=>!window.SmartCanvasModules.canvasBatchHost.running());
    const undone = await h.snapshot(page);
    assert.ok(!undone.nodes.some(node=>node.batch===run || node.last?.id===run));
    assert.ok(!undone.connections.some(edge=>reserved.includes(edge.to)));

    await h.placeInView(page,source,{scale:.9,left:100,top:115});
    await h.node(page,source).click({position:{x:16,y:16}});
    await h.start(page);
    await h.progress(page,'4/4 complete');
    await h.checkpoint(page);
    const completed = (await h.snapshot(page)).nodes.find(node=>node.id===source).last.id;
    await page.keyboard.press(modifier+'+z');
    await wait(page,runId=>!nodes.some(node=>node.generationBatchId===runId),completed);
    await h.placeInView(page,source,{scale:.9,left:100,top:115});
    await h.node(page,source).click({position:{x:16,y:16}});
    await h.part(page,'prompt').fill('Batch queued one\nBatch queued two\nBatch queued three');
    await h.start(page);
    const cancelled = (await h.snapshot(page)).nodes.find(node=>node.id===source).last.id;
    await h.action(page,'cancel').click();
    await h.progress(page,'3/6 complete · 3 cancelled');
    const remaining = (await h.snapshot(page)).nodes.filter(node=>node.batch===cancelled);
    assert.equal(remaining.filter(node=>node.type==='smart-image').length,3);
    assert.ok(remaining.filter(node=>node.type==='smart-frame').every(frame=>frame.items.length));
    await h.checkpoint(page);
    await page.keyboard.press(modifier+'+z');
    await wait(page,runId=>!nodes.some(node=>node.generationBatchId===runId),cancelled);
    await h.checkpoint(page);
    await page.reload();
    await h.ready(page);
    assert.equal((await h.snapshot(page)).nodes.some(node=>[completed,run,cancelled].includes(node.batch)),false);
});

test('real backend saves batch drag, frame, copy, delete and undo on a canvas usable at 390px', {timeout:115000}, async t => {
    const {page,app,id:canvasId} = await workspace(t,'Batch node authoring');
    const id = await h.create(page,'canvas-batch',{x:290,y:186});
    const batch = h.node(page,id);
    await h.part(page,'prompt').fill('First draft\nSecond draft');
    await toggleGoogle(page);
    await h.parameters(page,{ratio:'16:9',resolution:null});
    const bounds = await batch.boundingBox();
    await page.mouse.move(bounds.x+26,bounds.y+23);
    await page.mouse.down();
    await page.mouse.move(bounds.x+95,bounds.y+69,{steps:10});
    await page.mouse.up();
    await h.checkpoint(page);
    const moved = (await h.snapshot(page)).nodes.find(node=>node.id===id);
    assert.notEqual(moved.box.x,bounds.x);
    await page.reload();
    await h.ready(page);
    assert.deepEqual((await h.snapshot(page)).nodes.find(node=>node.id===id),moved);
    await page.mouse.click(320,195);
    await page.mouse.down();
    await page.mouse.move(710,440,{steps:14});
    await page.mouse.up();
    assert.ok(await batch.evaluate(node=>node.classList.contains('selected')));
    await page.locator('#shell').focus();
    await page.keyboard.press(modifier+'+c');
    await page.mouse.move(830,275);
    await page.keyboard.press(modifier+'+v');
    await wait(page,()=>nodes.filter(node=>node.type==='smart-batch').length===2);
    const copy = (await h.snapshot(page)).nodes.find(node=>node.type==='smart-batch' && node.id!==id);
    assert.deepEqual(copy.config,moved.config);
    await h.checkpoint(page);
    await page.locator('#shell').focus();
    await page.keyboard.press('Delete');
    await wait(page,copyId=>!nodes.some(node=>node.id===copyId),copy.id);
    await h.checkpoint(page);
    await page.keyboard.press(modifier+'+z');
    await wait(page,copyId=>nodes.some(node=>node.id===copyId),copy.id);
    await h.checkpoint(page);
    await page.keyboard.press(modifier+'+Shift+z');
    await wait(page,copyId=>!nodes.some(node=>node.id===copyId),copy.id);
    await h.checkpoint(page);

    const batchView = await batch.boundingBox();
    await page.locator('#smartFrameTool').click();
    await page.mouse.move(batchView.x-22,batchView.y-18);
    await page.mouse.down();
    await page.mouse.move(batchView.x+batchView.width+28,batchView.y+batchView.height+23,{steps:12});
    await page.mouse.up();
    const frameTitle = page.locator('.smart-frame-node .node-title[contenteditable="true"]');
    await frameTitle.press('Enter');
    await wait(page,member=>nodes.some(node=>node.type==='smart-frame' && node.items.includes(member)),id);
    await h.checkpoint(page);
    await page.setViewportSize({width:390,height:780});
    await page.locator('#smartResetView').click();
    await batch.click({position:{x:16,y:16}});
    assert.equal(await h.part(page,'prompt').inputValue(),'First draft\nSecond draft');
    await h.part(page,'prompt').fill('Batch queued dawn\nBatch queued dusk\nBatch queued rain');
    assert.equal(await h.action(page,'start').innerText(),'Generate 6');
    await page.locator('ic-toast').filter({hasText:'Nodes copied:'}).waitFor({state:'hidden'});
    await h.model(page).locator('[part~="display-input"]').click();
    await h.model(page).locator('.ic-mp-search-input').fill('Google');
    await h.model(page).locator('.ic-mp-row').filter({hasText:'Google'}).waitFor();
    await h.shot(page,'live-mobile-batch-models');
    await h.closeModel(page);
    await h.size(page).locator('[part="trigger"]').click();
    await h.shot(page,'live-mobile-batch-size');
    await h.size(page).locator('[part="trigger"]').click();
    await h.shot(page,'live-mobile-frame');
    await h.start(page);
    await h.action(page,'cancel').click();
    await h.progress(page,'3/6 complete · 3 cancelled');
    await h.shot(page,'live-mobile-results');
    await h.checkpoint(page);
    const after = await (await page.request.get(app.baseUrl+'/api/canvases/'+canvasId)).json();
    const saved = after.canvas || after;
    assert.equal(saved.nodes.filter(node=>node.generationBatchSourceNodeId===id && node.images?.length).length,3);
    assert.ok(saved.nodes.some(node=>node.type==='smart-frame' && node.items.includes(id)));
    await page.reload();
    await h.ready(page);
    assert.equal((await h.snapshot(page)).nodes.filter(node=>node.source===id && node.output).length,3);
    await h.shot(page,'live-mobile-refresh');

    await openDocument(page,app,'Narrow batch from the menu');
    const newBatch = await h.create(page,'canvas-batch',{x:74,y:112,menuShot:'live-mobile-menu'});
    assert.equal(await h.node(page,newBatch).getAttribute('kind'),'batch');
    await h.part(page,'prompt').fill('海边晨光\n\n');
    await toggleGoogle(page);
    await h.parameters(page);
    await h.ready(page,'zh');
    assert.equal(await h.action(page,'start').innerText(),'生成 2 张');
    await h.part(page,'prompt').fill('海边晨光');
    await h.shot(page,'live-mobile-new-batch-zh');
    await h.ready(page);
    const generated = [];
    page.on('request',request=>{
        if(request.method()==='POST' && request.url()===app.baseUrl+'/api/canvas-image-tasks') generated.push(request.postDataJSON());
    });
    await h.start(page);
    await h.progress(page,'2/2 complete');
    assert.equal(generated.length,2);
    assert.ok(generated.every(item=>item.prompt==='海边晨光' && item.target_aspect_ratio==='16:9'
        && item.resolution_tier==='2K' && item.reference_images.length===0));

    await openDocument(page,app,'Narrow ordinary Composer comparison');
    const ordinary = await h.create(page,'generate',{x:83,y:150});
    assert.equal(await h.node(page,ordinary).getAttribute('kind'),'generation');
    await page.locator('#composerFocusToggle').click();
    await page.locator('#composer.focused').waitFor();
    assert.ok((await comparePickers(page,'live-mobile')).every(([,same])=>same));
});
