const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {test} = require('node:test');
const {pathToFileURL} = require('node:url');
const {chromium} = require('playwright');
const {makeTestPngBuffer} = require('./e2e/helpers.cjs');

const root = path.resolve(__dirname,'..');
const origin = 'http://node-placement.local';
const sampleImage = makeTestPngBuffer(1600,800,[66,102,114]);

async function openBrowser(t) {
    const browser = await chromium.launch({
        executablePath:process.env.SMART_CANVAS_BROWSER
            || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    });
    t.after(()=>browser.close());
    return browser;
}

async function openCanvas(t,{respond=()=>null,width=1440,height=960}={}) {
    const browser = await openBrowser(t);
    const page = await browser.newPage({viewport:{width,height}});
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror',error=>errors.push(error.message));
    await page.route('**/*', route=>{
        const url = new URL(route.request().url());
        if(url.origin !== origin) return route.abort();
        if(url.pathname.startsWith('/api/')) return respond(route,url) || route.fulfill({json:{}});
        if(url.pathname === '/favicon.ico') return route.fulfill({status:204});
        if(['/assets/source.png','/assets/composite.png'].includes(url.pathname)) {
            return route.fulfill({contentType:'image/png',body:sampleImage});
        }
        const file = path.resolve(root,`.${url.pathname}`);
        if(file.startsWith(path.join(root,'static')+path.sep) && fs.existsSync(file)){
            return route.fulfill({path:file});
        }
        return route.fulfill({status:404,body:'Not found'});
    });
    await page.goto(`${origin}/static/smart-canvas.html?componentReview=nodes`);
    await page.waitForFunction(()=>document.documentElement.dataset.nodesStatus === 'ready');
    t.after(()=>assert.deepEqual(errors,[]));
    return page;
}

function startScene() {
    const image = {kind:'image',url:'/assets/source.png',natural_w:1600,natural_h:800};
    nodes = [
        {id:'a',type:'smart-image',title:'A',x:60,y:180,w:180,h:90,images:[image]},
        {id:'b',type:'smart-image',title:'B',x:340,y:240,w:300,h:150,images:[image],generationOutputNode:true},
    ];
    canvas.nodes = nodes;
    canvas.connections = [{from:'a',to:'b',kind:'input'}];
    canvasPersistence.startTransientSession({document:canvas});
    selectedId = 'b';
    selectedIds = [];
    selectedImage = {nodeId:'',index:-1};
    viewport = {x:0,y:0,scale:1};
    window.SmartCanvasModules.viewportSelection.viewport.apply({persist:false});
    render();
    shell.focus();
}

test('Smart Canvas keeps repeated keyboard pastes and media copies clear of existing nodes',async t=>{
    const page = await openCanvas(t);
    await page.evaluate(startScene);
    await page.mouse.move(1100,500);
    await page.keyboard.press('ControlOrMeta+c');
    await page.keyboard.press('ControlOrMeta+v');
    await page.waitForFunction(()=>nodes.length===3);
    await page.keyboard.press('ControlOrMeta+v');
    await page.waitForFunction(()=>nodes.length===4);
    const copies = await page.evaluate(()=>nodes.slice(2).map(nodeRect));
    assert.deepEqual([copies[0].x+copies[0].width/2,copies[0].y+copies[0].height/2],[1100,500]);
    assert.equal(overlaps(copies[0],copies[1]),false,'repeat paste should clear the previous copy');

    await page.evaluate(startScene);
    const media = await page.evaluate(()=>{
        const source = nodes[1];
        duplicateSmartNodeMediaToCanvas(source,0);
        duplicateSmartNodeMediaToCanvas(source,0);
        return nodes.map(nodeRect);
    });
    for(const copy of media.slice(2)) assert.ok(copy.x >= media[1].x+media[1].width+64);
    assert.equal(overlaps(media[2],media[3]),false,'repeat media copy should clear the previous copy');
});

test('Smart Canvas reveals an entire pasted selection from a zoomed-in canvas',async t=>{
    const page = await openCanvas(t,{width:860,height:660});
    await page.evaluate(startScene);
    await page.evaluate(()=>{
        nodes[1].x = 640;
        selectedId = '';
        selectedIds = ['a','b'];
        viewport = {x:-140,y:0,scale:1.25};
        window.SmartCanvasModules.viewportSelection.viewport.apply({persist:false});
        render();
    });
    await page.mouse.move(710,450);
    await page.keyboard.press('ControlOrMeta+c');
    for(const count of [4,6]){
        await page.keyboard.press('ControlOrMeta+v');
        await page.waitForFunction(expected=>nodes.length===expected,count);
        await page.waitForFunction(()=>!world.getAnimations().length);
        const pasted = await page.evaluate(()=>{
            const camera = window.SmartCanvasModules.viewportSelection.viewport;
            return {box:camera.bounds(),scale:viewport.scale,copies:nodes.slice(-2).map(nodeRect)};
        });
        assert.ok(pasted.scale<1.25);
        for(const copy of pasted.copies){
            assert.ok(copy.x>=pasted.box.x && copy.x+copy.width<=pasted.box.x+pasted.box.width);
            assert.ok(copy.y>=pasted.box.y && copy.y+copy.height<=pasted.box.y+pasted.box.height);
        }
    }
    const [first,second] = await page.evaluate(()=>[nodes.slice(2,4).map(nodeRect),nodes.slice(4).map(nodeRect)]);
    assert.ok(first.every(node=>second.every(copy=>!overlaps(node,copy))));
});

test('panorama exports use the source anchor and avoid earlier exports',async t=>{
    const page = await openCanvas(t,{respond(route,url){
        if(url.pathname === '/api/ai/upload'){
            return route.fulfill({json:{files:[{url:'/assets/composite.png',name:'frame.png'}]}});
        }
        return null;
    }});
    await page.evaluate(startScene);
    await page.evaluate(()=>window.SmartCanvasModules.imageStudio.open({nodeId:'b',mode:'preview'}));
    await page.locator('#panoramaToggleBtn').click();
    await page.waitForFunction(()=>panoramaState.image && document.getElementById('panoramaStage').classList.contains('ready'));
    for(const count of [3,4]){
        await page.locator('#panoramaExportBtn').click();
        await page.waitForFunction(expected=>nodes.length===expected,count);
    }
    const [source,...copies] = await page.evaluate(()=>nodes.slice(1).map(nodeRect));
    assert.ok(copies.every(copy=>copy.x>=source.x+source.width+64));
    assert.equal(overlaps(copies[0],copies[1]),false);
});

function overlaps(a,b) {
    return a.x < b.x+b.width && a.x+a.width > b.x && a.y < b.y+b.height && a.y+a.height > b.y;
}

function enableFixtureModel() {
    availableModels = {...availableModels,image:[{id:'fixture|fixture',provider_id:'fixture',model:'fixture',name:'Fixture'}]};
    apiProviders = [...apiProviders,{id:'fixture',name:'Fixture',enabled:true,image_models:['fixture']}];
    // Transient sessions never open a real collaboration socket.
    canvasPersistenceSocket = {readyState:WebSocket.OPEN,send(){}};
}

test('submitting a fullscreen repair reveals the pending node after the editor closes',async t=>{
    let payload;
    let finish = false;
    const page = await openCanvas(t,{width:1060,height:820,respond(route,url){
        if(url.pathname === '/api/model-capabilities'){
            return route.fulfill({json:{
                catalog_revision:'fixture',support_state:'supported',
                inputs:{image:{minimum:1,maximum:1}},output:{count:{maximum:1}},
                parameters:{count:{type:'integer'},aspect_ratio:{values:['1:1']},resolution_tier:{values:['1K']}},
                media_contract:{aspect_ratios:['1:1'],resolution_tiers:['1K'],default_resolution_tier:'1K'}
            }});
        }
        if(url.pathname === '/api/ai/upload'){
            return route.fulfill({json:{files:[{url:'/assets/crop.png',name:'crop.png'}]}});
        }
        if(url.pathname === '/api/canvas-image-tasks' && route.request().method() === 'POST'){
            payload = route.request().postDataJSON();
            return route.fulfill({json:{task_id:'repair-fixture',status:'running'}});
        }
        if(url.pathname === '/api/canvas-image-tasks/repair-fixture'){
            return route.fulfill({json:finish ? {
                status:'succeeded',result:{image_items:[{
                    url:'/assets/composite.png',kind:'image',natural_w:1600,natural_h:800,
                    local_repair:{version:2,width:1600,height:800}
                }]}
            } : {status:'running'}});
        }
        return null;
    }});
    await page.evaluate(startScene);
    await page.evaluate(enableFixtureModel);
    const originalViewport = await page.evaluate(()=>{
        nodes[1].x = 568;
        viewport = {x:-120,y:0,scale:1.25};
        window.SmartCanvasModules.viewportSelection.viewport.apply({persist:false});
        render();
        return viewport;
    });
    await page.evaluate(()=>{void window.SmartCanvasModules.imageStudio.open({nodeId:'b',mode:'local-repair'});});
    await page.waitForFunction(()=>document.getElementById('imageEditModal').dataset.motionState==='open');
    const crop = await page.locator('#imageRepairCanvas').boundingBox();
    await page.mouse.move(crop.x+crop.width*.43,crop.y+crop.height*.50);
    await page.mouse.down();
    await page.mouse.move(crop.x+crop.width*.58,crop.y+crop.height*.55,{steps:5});
    await page.mouse.up();
    await page.locator('#imageRepairPrompt').fill('Repair the selected area');
    await page.waitForFunction(()=>!document.getElementById('imageRepairGenerate').disabled);
    await page.locator('#imageRepairGenerate').click();
    await page.waitForFunction(()=>nodes.length===3);
    assert.deepEqual(await page.evaluate(()=>viewport),originalViewport,'keep the camera still while the editor is hiding');
    await page.waitForFunction(()=>document.getElementById('imageEditModal').dataset.motionState==='closed'
        && world.getAnimations().some(animation=>animation.playState==='running'));
    await page.waitForFunction(()=>!world.getAnimations().length);
    const pending = await page.evaluate(()=>{
        const output = nodes[2];
        const view = window.SmartCanvasModules.viewportSelection.viewport.bounds();
        return {
            id:output.id,rect:nodeRect(output),source:nodeRect(nodes[1]),view,scale:viewport.scale,
            edge:canvas.connections.find(edge=>edge.to===output.id)
        };
    });
    assert.equal(pending.edge.from,'b');
    assert.equal(pending.edge.kind,'input');
    assert.ok(pending.scale<originalViewport.scale);
    assert.ok(pending.rect.x>=pending.source.x+pending.source.width+64);
    for(const rect of [pending.source,pending.rect]){
        assert.ok(rect.x>=pending.view.x && rect.x+rect.width<=pending.view.x+pending.view.width);
        assert.ok(rect.y>=pending.view.y && rect.y+rect.height<=pending.view.y+pending.view.height);
    }
    assert.deepEqual([pending.rect.width,pending.rect.height],[520,260]);
    assert.equal(payload.node_id,pending.id);
    assert.equal(payload.local_repair.crop.width,payload.local_repair.crop.height);
    assert.deepEqual([payload.local_repair.width,payload.local_repair.height],[1600,800]);
    finish = true;
    await page.waitForFunction(()=>nodes[2]?.images?.[0]?.url==='/assets/composite.png');
    assert.deepEqual(await page.evaluate(()=>{
        const node = nodes[2];
        const rect = nodeRect(node);
        return [rect.width,rect.height,node.generationMediaW,node.generationMediaH,node.generationStableOuterSize];
    }),[520,260,undefined,undefined,undefined]);
});

test('the layer-splitting dialog reveals the result beside B and leaves room for its composition',async t=>{
    let finish = false;
    const page = await openCanvas(t,{width:940,height:820,respond(route,url){
        if(url.pathname === '/api/model-capabilities'){
            return route.fulfill({json:{
                catalog_revision:'fixture',support_state:'supported',
                inputs:{image:{minimum:1,maximum:1}},
                parameters:{count:{type:'integer'},resolution_tier:{values:['2K'],default:'2K'}}
            }});
        }
        if(url.pathname === '/api/canvas-layer-decomposition-tasks'){
            return route.fulfill({json:{task_id:'layers-fixture',status:'running'}});
        }
        if(url.pathname === '/api/canvas-layer-decomposition-tasks/layers-fixture'){
            return route.fulfill({json:finish ? {
                status:'succeeded',result:{
                    manifest:{canvas_width:1600,canvas_height:800},
                    base:{url:'/assets/composite.png'},
                    layers:[{url:'/assets/source.png',z_index:0,absolute_bbox:[0,0,1600,800]}]
                }
            } : {status:'running'}});
        }
        return null;
    }});
    await page.evaluate(startScene);
    await page.evaluate(enableFixtureModel);
    await page.evaluate(()=>{void openAiProcessorForSmartImage('layer-decomposition','b',0);});
    const dialog = page.locator('ic-ai-processor-dialog');
    await dialog.locator('[data-ic-ai-processor-owned="confirm"]').click();
    await page.waitForFunction(()=>document.querySelector('ic-ai-processor-dialog').dataset.motionState==='closed'
        && world.getAnimations().some(animation=>animation.playState==='running'));
    await page.waitForFunction(()=>!world.getAnimations().length);
    const state = ()=>page.evaluate(()=>{
        const source = nodeRect(nodes[1]);
        const result = nodeRect(nodes[2]);
        const view = window.SmartCanvasModules.viewportSelection.viewport.bounds();
        return {
            result,source,view,
            from:canvas.connections.find(edge=>edge.to===nodes[2].id)?.from
        };
    });
    const pending = await state();
    assert.equal(pending.from,'b');
    assert.ok(pending.result.x>=pending.source.x+pending.source.width+64);
    finish = true;
    await page.waitForFunction(()=>nodes[2]?.type==='smart-layer-decomposition');
    const completed = await state();
    assert.deepEqual([completed.result.width,completed.result.height],[560,280]);
    assert.ok(completed.result.x+completed.result.width<=completed.view.x+completed.view.width,
        'the composition must fit in the view revealed on submit');
});

test('standalone demo switches the same repairs with smooth viewport follow',async t=>{
    const browser = await openBrowser(t);
    const page = await browser.newPage({viewport:{width:1120,height:700}});
    const errors = [];
    page.on('pageerror',error=>errors.push(error.message));
    page.on('requestfailed',request=>errors.push(request.url()));
    const demoUrl = pathToFileURL(path.join(root,'static/node-placement-demo.html')).href;
    await page.goto(demoUrl);
    await page.waitForFunction(()=>document.querySelector('[data-id="b"] img')?.naturalWidth);
    const generate = page.getByRole('button',{name:'Generate repair'});
    const right = page.getByRole('button',{name:'All right',exact:true});
    const down = page.getByRole('button',{name:'All down',exact:true});
    const reset = page.getByRole('button',{name:'Reset'});
    const scene = () => page.locator('#nodes .node').evaluateAll(cards=>cards.map(card=>({
        id:card.dataset.id,x:parseFloat(card.style.left),y:parseFloat(card.style.top)
    })));
    const camera = () => page.locator('#world').evaluate(world=>{
        const matrix = new DOMMatrixReadOnly(getComputedStyle(world).transform);
        return {x:matrix.e,y:matrix.f,scale:matrix.a};
    });
    const settled = () => page.waitForFunction(()=>!document.getElementById('world').getAnimations().length);
    const fullyVisible = id => page.locator(`[data-id="${id}"]`).evaluate(element=>{
        const item = element.getBoundingClientRect();
        const canvas = document.getElementById('board').getBoundingClientRect();
        return item.left>=canvas.left-1 && item.right<=canvas.right+1
            && item.top>=canvas.top-1 && item.bottom<=canvas.bottom+1;
    });

    const initial = await scene();
    const home = await camera();
    assert.deepEqual(initial.map(node=>node.id),['a','b']);
    assert.equal(await page.locator('path[data-from="a"][data-to="b"]').count(),1);
    assert.equal(await page.getByRole('button',{name:'Down in batch / Right across batches'}).getAttribute('aria-pressed'),'true');
    await right.click();
    await generate.click();
    await generate.click();
    await settled();
    const beforeZoom = await camera();
    assert.equal(beforeZoom.scale,home.scale);
    assert.ok(beforeZoom.x<home.x,'a fitting row should pan before it needs to zoom');
    await generate.click();
    await page.waitForFunction(()=>document.getElementById('world').getAnimations().some(animation=>animation.playState==='running'));
    await settled();
    assert.ok((await camera()).scale<beforeZoom.scale,'the third repair should zoom out');
    const row = (await scene()).slice(2);
    assert.ok(row.every(node=>node.y===initial[1].y));
    assert.ok(row[0].x<row[1].x && row[1].x<row[2].x);
    assert.ok(await fullyVisible('b'));
    assert.ok(await fullyVisible('repair-3'));
    assert.equal(await page.locator('path[data-from="b"]').count(),3);

    await down.click();
    await settled();
    assert.equal(await down.getAttribute('aria-pressed'),'true');
    const column = (await scene()).slice(2);
    assert.deepEqual(column.map(node=>node.id),row.map(node=>node.id));
    assert.ok(column.every(node=>node.x===row[0].x));
    assert.equal(column[0].y,initial[1].y);
    assert.ok(column[0].y<column[1].y && column[1].y<column[2].y);
    assert.ok(await fullyVisible('b'));
    assert.ok(await fullyVisible('repair-3'));
    await right.click();
    await settled();
    assert.deepEqual((await scene()).slice(2),row);

    await page.locator('#generate').evaluate(button=>{
        for(let i=0;i<12;i++) button.click();
    });
    await settled();
    assert.equal(await page.locator('[data-result]').count(),15);
    assert.ok((await camera()).scale>=.35);
    assert.ok(await fullyVisible('repair-15'));

    await reset.click();
    await settled();
    assert.deepEqual(await scene(),initial);
    assert.deepEqual(await camera(),home);
    assert.equal(await page.locator('.links path').count(),1);

    await page.setViewportSize({width:390,height:780});
    await page.emulateMedia({reducedMotion:'reduce'});
    await down.click();
    await generate.click();
    await generate.click();
    assert.ok(await fullyVisible('b'));
    assert.ok(await fullyVisible('repair-2'));
    assert.equal(await page.locator('#world').evaluate(world=>world.getAnimations().length),0);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),390);
    assert.deepEqual(errors,[]);
});
