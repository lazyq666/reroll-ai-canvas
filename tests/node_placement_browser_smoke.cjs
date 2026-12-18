const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {test} = require('node:test');
const {pathToFileURL} = require('node:url');
const {chromium} = require('playwright');
const {clickIcButton,makeTestPngBuffer} = require('./e2e/helpers.cjs');

const root = path.resolve(__dirname,'..');
const origin = 'http://node-placement.local';
const canvasEntry = `${origin}/static/smart-canvas.html?componentReview=nodes&id=component-review-nodes`;
const sampleImage = makeTestPngBuffer(1600,800,[66,102,114]);
// These pinned Web Awesome stylesheet imports are absent in the starting commit.
// Retain their errors in the report, and fail the test on any other console error.
const missingVendorStyles = new Set([
    ...['fouce','visually-hidden','scroll-lock','placeholder','align-items','justify-content',
        'flex-wrap','border-radius','gap','text','layout','prose','size','variants'].map(name=>`utilities/${name}.css`),
    'color/palettes/base.css'
].map(path=>`${origin}/static/vendor/webawesome/3.10.0/package/dist-cdn/styles/${path}`));
const evidence = [];
let browserVersion;
test.after(() => {
    if(process.env.PLACEMENT_REPORT) fs.writeFileSync(process.env.PLACEMENT_REPORT,JSON.stringify({
        entry:canvasEntry,browser:browserVersion,checks:evidence
    },null,2)+'\n');
});

async function openBrowser(t) {
    const browser = await chromium.launch({
        executablePath:process.env.SMART_CANVAS_BROWSER
            || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    });
    browserVersion = browser.version();
    t.after(()=>browser.close());
    return browser;
}

async function openCanvas(t,{respond=()=>null,width=1440,height=960}={}) {
    const browser = await openBrowser(t);
    const page = await browser.newPage({viewport:{width,height}});
    page.setDefaultTimeout(10000);
    const errors = [];
    const baselineStylesheet404s = [];
    page.on('pageerror',error=>errors.push(error.message));
    page.on('console',message=>{
        if(message.type()!=='error') return;
        const url = message.location().url;
        if(missingVendorStyles.has(url) && message.text().includes('404 (Not Found)')){
            baselineStylesheet404s.push(url);
        } else {
            errors.push(`${message.text()} ${url}`);
        }
    });
    await page.route('**/*', route=>{
        const url = new URL(route.request().url());
        if(url.origin !== origin) return route.abort();
        if(url.pathname.startsWith('/api/')) return respond(route,url) || route.fulfill({json:{}});
        if(url.pathname === '/favicon.ico') return route.fulfill({status:204});
        if(['/assets/source.png','/assets/crop.png','/assets/composite.png'].includes(url.pathname)) {
            return route.fulfill({contentType:'image/png',body:sampleImage});
        }
        if(url.pathname==='/static/images/test/fixture.mp4'){
            const body = fs.readFileSync(path.join(root,'static/images/test/fixture.mp4'));
            const range = route.request().headers().range?.match(/^bytes=(\d+)-(\d*)$/);
            const headers = {'accept-ranges':'bytes'};
            if(!range) return route.fulfill({contentType:'video/mp4',headers,body});
            const start = Number(range[1]);
            const end = Math.min(range[2] ? Number(range[2]) : body.length-1,body.length-1);
            return route.fulfill({
                status:206,contentType:'video/mp4',
                headers:{...headers,'content-range':`bytes ${start}-${end}/${body.length}`},
                body:body.subarray(start,end+1)
            });
        }
        const file = path.resolve(root,`.${url.pathname}`);
        if(file.startsWith(path.join(root,'static')+path.sep) && fs.existsSync(file)){
            return route.fulfill({path:file});
        }
        return route.fulfill({status:404,body:'Not found'});
    });
    await page.goto(canvasEntry);
    await page.waitForFunction(()=>document.documentElement.dataset.nodesStatus === 'ready');
    t.after(()=>{
        evidence.push({test:t.name,consoleErrors:errors,baselineStylesheet404s:[...new Set(baselineStylesheet404s)]});
        assert.deepEqual(errors,[]);
    });
    return page;
}

async function openMockGenerationCanvas(t,{width=1440,height=900}={}){
    const tasks = [];
    const page = await openCanvas(t,{width,height,respond(route,url){
        if(url.pathname === '/api/model-capabilities'){
            return route.fulfill({json:{
                catalog_revision:'fixture',support_state:'supported',
                inputs:{image:{minimum:0,maximum:4}},output:{count:{maximum:8}},
                parameters:{count:{type:'integer',minimum:1,maximum:8},aspect_ratio:{values:['1:1']},resolution_tier:{values:['1K']}},
                media_contract:{supports_binary_mask:true,aspect_ratios:['1:1'],resolution_tiers:['1K'],default_resolution_tier:'1K'}
            }});
        }
        if(url.pathname === '/api/ai/upload'){
            const names = [...route.request().postDataBuffer().toString('latin1').matchAll(/filename="([^"]+)"/g)];
            return route.fulfill({json:{files:names.map(([,name],index)=>({
                url:`/assets/crop.png?file=${encodeURIComponent(name)}`,name,kind:'image',
                natural_w:index%2 ? 800 : 1600,natural_h:800
            }))}});
        }
        if(url.pathname === '/api/canvas-image-tasks' && route.request().method() === 'POST'){
            const entry = {id:`fixture-${tasks.length+1}`,payload:route.request().postDataJSON(),finished:false};
            tasks.push(entry);
            return route.fulfill({json:{task_id:entry.id,status:'running'}});
        }
        const entry = tasks.find(task=>url.pathname === `/api/canvas-image-tasks/${task.id}`);
        if(entry){
            const repair = entry.payload.local_repair;
            const images = Array.from({length:entry.payload.n || 1},(_,index)=>({
                url:`/assets/composite.png?output=${entry.id}-${index}`,kind:'image',
                natural_w:repair?.width || (index%2 ? 800 : 1600),natural_h:repair?.height || 800,
                ...(repair ? {local_repair:{version:3,width:repair.width,height:repair.height}} : {})
            }));
            return route.fulfill({json:entry.finished
                ? {status:'succeeded',result:{image_items:images}}
                : {status:'running'}});
        }
        return null;
    }});
    await page.evaluate(startScene);
    await page.evaluate(enableFixtureModel);
    return {page,tasks};
}

function placementState(page){
    return page.evaluate(()=>{
        const box = window.SmartCanvasModules.viewportSelection.viewport.bounds();
        const host = shell.getBoundingClientRect();
        return {
            box,viewport:{...viewport},width:shell.clientWidth,height:shell.clientHeight,
            nodes:nodes.map(node=>{
                const element = world.querySelector(`[data-id="${CSS.escape(node.id)}"]`);
                const {left,top,right,bottom} = element?.getBoundingClientRect() || {};
                const screenMargin = element ? Math.min(left-host.left,top-host.top,host.right-right,host.bottom-bottom) : null;
                return {id:node.id,batch:node.generationBatchId,source:node.placementSourceNodeId,kind:node.type,
                    url:node.images?.[0]?.url,items:node.items,slot:node.loopSlotIndex,screenMargin,...nodeRect(node)};
            }),
            links:canvas.connections.map(({from,to,kind})=>({from,to,kind}))
        };
    });
}

const clearance = (a,b) => Math.max(a.x-b.x-b.width,b.x-a.x-a.width,a.y-b.y-b.height,b.y-a.y-a.height);
function assertClear(state,latest){
    for(const node of latest) for(const other of state.nodes){
        if(node.id!==other.id && !['smart-frame','smart-text','smart-brush'].includes(other.kind)){
            assert.ok(clearance(node,other)>=64-.01,`${node.id} does not clear ${other.id}: ${clearance(node,other)}`);
        }
    }
}
function assertFit(state,latest){
    for(const rect of latest){
        assert.ok(rect.x>=state.box.x-.1 && rect.y>=state.box.y-.1
            && rect.x+rect.width<=state.box.x+state.box.width+.1
            && rect.y+rect.height<=state.box.y+state.box.height+.1,`clipped: ${JSON.stringify(rect)}`);
        assert.ok(rect.screenMargin!==null && rect.screenMargin>=-1,`DOM clipped: ${JSON.stringify(rect)}`);
    }
}
function assertColumn(column,x,y){
    assert.deepEqual(column.map(node=>node.x),Array(column.length).fill(x));
    assert.equal(column[0].y,y);
    for(let row=1;row<column.length;row++){
        assert.equal(column[row].y,column[row-1].y+column[row-1].height+64);
    }
}

async function prepareRepair(page,count,{useToolbar=true}={}){
    if(useToolbar){
        await page.evaluate(()=>{
            const source = nodes.find(node=>node.id==='b');
            viewport = {x:100-source.x,y:160-source.y,scale:1};
            window.SmartCanvasModules.viewportSelection.viewport.apply({persist:false});
            selectedId='b';
            selectedIds=[];
            selectedImage={nodeId:'b',index:0};
            render();
        });
        await clickIcButton(page,'[data-smart-node-action="local-repair"][data-node-id="b"]');
    } else {
        await page.evaluate(()=>{void window.SmartCanvasModules.imageStudio.open({nodeId:'b',mode:'local-repair'});});
    }
    await page.waitForFunction(()=>document.getElementById('imageEditModal').dataset.motionState==='open');
    const crop = await page.locator('#imageRepairCanvas').boundingBox();
    await page.mouse.move(crop.x+crop.width*.43,crop.y+crop.height*.50);
    await page.mouse.down();
    await page.mouse.move(crop.x+crop.width*.58,crop.y+crop.height*.55,{steps:5});
    await page.mouse.up();
    await page.locator('#imageRepairPrompt').fill('Repair the selected area');
    const menu = page.locator('#imageRepairCount');
    if(await menu.evaluate(control=>Number(control.value))!==count){
        await menu.getByRole('combobox').click();
        await menu.locator(`wa-option[value="${count}"]`).click();
    }
    await page.waitForFunction(count=>!document.getElementById('imageRepairGenerate').disabled
        && Number(document.getElementById('imageRepairCount').value)===count,count);
}

for(const count of [1,2]) test(`a repair published during polling logs success once (count=${count})`,async t=>{
    const {page,tasks} = await openMockGenerationCanvas(t);
    const images = Array.from({length:count},(_,index)=>({
        url:`/assets/composite.png?output=${index}`,kind:'image',natural_w:1600,natural_h:800,
        local_repair:{version:3,width:1600,height:800}
    }));
    await page.route('**/api/canvas-image-tasks/fixture-1',async route=>{
        // The canvas snapshot reaches the page before the matching HTTP reply.
        await page.evaluate(images=>{
            images.forEach((image,index)=>{
                nodes[2+index] = {...nodes[2+index],images:[image],pending:0,running:false,pendingTasks:[]};
            });
            render();
        },images);
        await route.fulfill({json:{id:'fixture-1',status:'succeeded',result:{image_items:images}}});
    });
    await prepareRepair(page,count);
    await page.evaluate(()=>{canvas.logs=[];});
    await clickIcButton(page,'#imageRepairGenerate');
    await page.waitForFunction(()=>canvas.logs?.length);
    const state = await page.evaluate(()=>({
        logs:canvas.logs.map(log=>[log.status,log.error,log.outputs.map(item=>item.url)]),
        runId:canvas.logs[0].generationRunId,
        images:nodes.slice(2).map(node=>node.images.map(item=>item.url)),
        alerts:document.querySelectorAll('#generationFailureAlertQueue ic-alert').length,
    }));
    assert.equal(tasks.length,1);
    if(count===1) assert.equal(state.runId,'fixture-1');
    assert.deepEqual(state.images,images.map(item=>[item.url]));
    assert.deepEqual(state.logs,[['success','',images.map(item=>item.url)]]);
    assert.equal(state.alerts,0);
});

test('the live repair toolbar keeps 1+1+1, 4+4 and 4+1 in distinct columns through out-of-order returns',async t=>{
    const {page,tasks} = await openMockGenerationCanvas(t);
    const sizes = [1,1,1,4,4,4,1];
    const checkpoints = [];
    let total = 2;
    for(const [index,count] of sizes.entries()){
        await prepareRepair(page,count);
        const before = await placementState(page);
        const source = before.nodes.find(node=>node.id==='b');
        const edge = Math.max(source.x+source.width,...before.nodes.slice(2).map(node=>node.x+node.width));
        await clickIcButton(page,'#imageRepairGenerate');
        total += count;
        await page.waitForFunction(({total,index})=>nodes.length===total
            && document.getElementById('imageEditModal').dataset.motionState==='closed'
            && !world.getAnimations().length,{total,index});
        await page.waitForFunction(index=>nodes.slice(2).some(node=>node.generationOperationId)
            && document.getElementById('imageEditModal').dataset.motionState==='closed',index);
        const state = await placementState(page);
        const latest = state.nodes.slice(-count);
        assertColumn(latest,edge+64,source.y);
        assertClear(state,latest);
        assertFit(state,latest);
        assert.deepEqual(latest.map(node=>state.links.find(link=>link.to===node.id)?.from),Array(count).fill('b'));
        checkpoints.push({count,viewport:state.viewport,nodes:latest,links:state.links.filter(edge=>latest.some(node=>node.id===edge.to))});
    }
    assert.deepEqual(tasks.map(task=>task.payload.n),sizes);
    for(const task of tasks.slice().reverse()){
        task.finished = true;
        await page.waitForFunction(({id,count})=>nodes.filter(node=>node.images?.[0]?.url?.includes(`output=${id}-`)).length===count,
            {id:task.id,count:task.payload.n});
    }
    const complete = await placementState(page);
    assert.deepEqual(complete.nodes.slice(2).map(({id,x,y,width,height})=>[id,x,y,width,height]),
        checkpoints.flatMap(step=>step.nodes.map(({id,x,y,width,height})=>[id,x,y,width,height])));
    evidence.push({scenario:'Local repair via toolbar and Generate',checkpoints,complete});
});

test('an eight-result repair fits a narrow canvas as one column after fullscreen closes',async t=>{
    const {page,tasks} = await openMockGenerationCanvas(t,{width:390,height:780});
    await prepareRepair(page,8,{useToolbar:false});
    const before = await placementState(page);
    await clickIcButton(page,'#imageRepairGenerate');
    await page.waitForFunction(()=>nodes.length===10
        && document.getElementById('imageEditModal').dataset.motionState==='closed'
        && world.getAnimations().some(animation=>animation.playState==='running'));
    await page.waitForFunction(()=>!world.getAnimations().length);
    const state = await placementState(page);
    const outputs = state.nodes.slice(2);
    const source = state.nodes[1];
    assertColumn(outputs,source.x+source.width+64,source.y);
    assertClear(state,outputs);
    assertFit(state,outputs);
    assert.ok(state.viewport.scale<before.viewport.scale && state.viewport.scale>=.22);
    assert.deepEqual(tasks.map(task=>task.payload.n),[8]);
    evidence.push({scenario:'Narrow fullscreen repair',entry:'Editor module open, real count and Generate controls',before,state});
});

test('three live processor requests reserve independent 2/1/2 columns and avoid each other',async t=>{
    const {page,tasks} = await openMockGenerationCanvas(t,{width:900,height:700});
    await page.evaluate(()=>{
        const image = {...nodes[1].images[0],natural_h:1600};
        nodes = [['b',120,0],['c',56,180],['d',0,360]].map(([id,x,y])=>({
            id,type:'smart-image',x,y,w:100,h:100,images:[image]
        }));
        canvas.nodes = nodes;
        canvas.connections = [];
        render();
        for(const [nodeId,count] of [['b',2],['c',1],['d',2]]){
            void generationRun.processor({
                nodeId,input:image,width:1600,height:1600,prompt:`Different output for ${nodeId}`,
                runSettings:{engine:'api',apiKind:'image',provider_id:'fixture',model:'fixture',count,
                    ratio:'square',resolution:'1k'}
            });
        }
    });
    await page.waitForFunction(()=>nodes.length===8 && !world.getAnimations().length);
    await page.waitForFunction(()=>nodes.slice(3).every(node=>node.generationOperationId));
    const pending = await placementState(page);
    const sources = pending.nodes.slice(0,3);
    for(const [index,count] of [2,1,2].entries()){
        const source = sources[index];
        const column = pending.nodes.filter(node=>node.source===source.id);
        assert.equal(column.length,count);
        assertColumn(column,source.x+source.width+64,column[0].y);
        assert.deepEqual(column.map(node=>pending.links.find(edge=>edge.to===node.id)?.from),Array(count).fill(source.id));
    }
    assert.ok(pending.nodes.slice(3).some(node=>node.y!==sources.find(source=>source.id===node.source).y));
    assertClear(pending,pending.nodes.slice(3));
    const latestSource = pending.nodes.at(-1).source;
    assertFit(pending,pending.nodes.filter(node=>node.source===latestSource));
    tasks.forEach(task=>{task.finished=true;});
    await page.waitForFunction(()=>nodes.slice(3).every(node=>node.images?.[0]?.url?.includes('output=')));
    const finished = await placementState(page);
    assertClear(finished,finished.nodes.slice(3));
    assert.deepEqual(finished.nodes.slice(3).map(node=>[node.x,node.y]),pending.nodes.slice(3).map(node=>[node.x,node.y]));
    evidence.push({scenario:'Multi-source processor entry, simultaneous 2/1/2',pending,finished});
});

test('a parallel loop button reserves one column per run',async t=>{
    const {page,tasks} = await openMockGenerationCanvas(t,{width:1200,height:850});
    await page.evaluate(()=>{
        const root = nodes[1];
        root.promptDraftText = 'Paint a blue landscape';
        root.promptDraftHtml = root.promptDraftText;
        root.runSettings = {engine:'api',apiKind:'image',provider_id:'fixture',model:'fixture',ratio:'square',resolution:'1k',count:1};
        root.referenceGenerationKind = 'image';
        delete root.generationOutputNode;
        const loop = {id:'loop',type:'smart-loop',x:40,y:200,w:300,h:230,count:4,mode:'parallel',showPrompt:true,
            variablePrompt:'Scene {i}',loopStart:1};
        root.x = 450;
        nodes = [loop,root];
        canvas.nodes = nodes;
        canvas.connections = [{from:loop.id,to:root.id,kind:'input'}];
        render();
    });
    const checkpoints = [];
    for(const total of [6,10]){
        await page.evaluate(()=>{
            viewport={x:0,y:0,scale:1};
            window.SmartCanvasModules.viewportSelection.viewport.apply({persist:false});
            render();
        });
        await clickIcButton(page,'[data-loop-run="loop"]');
        await page.waitForFunction(count=>nodes.length===count && !world.getAnimations().length,total);
        const state = await placementState(page);
        const column = state.nodes.slice(-4);
        const previous = state.nodes.slice(1,-4);
        assertColumn(column,Math.max(...previous.map(node=>node.x+node.width))+64,state.nodes[1].y);
        assert.deepEqual(column.map(node=>node.slot),[0,1,2,3]);
        assertClear(state,column);
        assertFit(state,column);
        checkpoints.push(state);
        // Respond while the executor proceeds through its concurrency limit.
        const finish = setInterval(()=>tasks.forEach(task=>{task.finished=true;}),40);
        try {
            await page.waitForFunction(()=>!generationRun.status({nodeId:'loop'}).loopRunning);
        } finally {
            clearInterval(finish);
        }
        const completed = await placementState(page);
        assertClear(completed,completed.nodes.slice(2));
        assert.equal(completed.nodes[1].width,300,'finishing a loop must not enlarge the source into its results');
        assert.ok(completed.nodes.slice(-4).every(node=>node.url?.includes('output=')));
    }
    assert.equal(tasks.length,8);
    evidence.push({scenario:'Parallel loop Run button twice',checkpoints,complete:await placementState(page)});
});

test('video frame picker confirms multiple real frames, then follows them on leaving fullscreen',async t=>{
    const {page} = await openMockGenerationCanvas(t,{width:980,height:750});
    await page.evaluate(()=>{
        const media = {url:'/static/images/test/fixture.mp4',kind:'video',natural_w:736,natural_h:414,fps:24};
        nodes[1].images = [media];
        delete nodes[1].generationOutputNode;
        render();
        imageStudio.open({nodeId:'b',mode:'preview'});
    });
    await page.waitForFunction(()=>document.getElementById('imageEditModal').dataset.motionState==='open'
        && currentPreviewVideo()?.readyState>=2);
    await clickIcButton(page,'#previewFrameCaptureTrigger');
    await page.locator('#previewFrameCaptureMenu [value="custom"]').click();
    const picker = page.locator('.smart-frame-capture');
    const slider = picker.locator('input[type="range"]');
    for(const [index,key] of ['Home','ArrowRight','End'].entries()){
        await slider.press(key);
        await clickIcButton(page,index ? '.smart-frame-capture [data-add-capture]' : '.smart-frame-capture [data-capture]');
        await page.waitForFunction(count=>document.querySelectorAll('.smart-frame-rail [data-frame]').length===count,index+1)
            .catch(async error=>{
                const state = await picker.evaluate(panel=>({
                    message:panel.querySelector('.smart-frame-message').textContent,
                    frames:[...panel.querySelectorAll('[data-frame]')].map(item=>item.dataset.frame),
                    time:currentPreviewVideo().currentTime
                }));
                throw new Error(`Frame ${key}: ${JSON.stringify(state)}`,{cause:error});
            });
    }
    const frames = await picker.locator('[data-frame]').evaluateAll(items=>items.map(item=>Number(item.dataset.frame)));
    assert.deepEqual(frames,[1,2,72]);
    const before = await placementState(page);
    await clickIcButton(page,'.smart-frame-capture [data-confirm]');
    await picker.waitFor({state:'detached'});
    const pending = await placementState(page);
    assert.deepEqual(pending.viewport,before.viewport);
    await page.evaluate(()=>imageStudio.close());
    await page.waitForFunction(()=>document.getElementById('imageEditModal').dataset.motionState==='closed'
        && !world.getAnimations().length);
    const state = await placementState(page);
    const column = state.nodes.slice(2);
    assert.equal(column.length,3);
    assertColumn(column,state.nodes[1].x+state.nodes[1].width+64,state.nodes[1].y);
    assertClear(state,column);
    assertFit(state,column);
    evidence.push({scenario:'MP4 frame capture menu, timeline and Confirm',frames,before,state});
});

test('both group types ungroup from the live menu without covering surrounding nodes',async t=>{
    const page = await openCanvas(t,{width:1100,height:790});
    const cases = [];
    for(const kind of ['smart-image','smart-group']){
        await page.evaluate(startScene);
        await page.evaluate(kind=>{
            const group = nodes[1];
            delete group.generationOutputNode;
            group.type=kind;
            group.images = [...Array(2)].map((_,index)=>({...group.images[0],name:`piece-${index}`}));
            nodes[0].x=group.x+224;
            nodes[0].y=group.y+190;
            if(kind==='smart-group'){
                nodes.push({...nodes[0],id:'member',x:group.x,y:group.y});
                group.items = ['member'];
                canvas.connections = [{from:'a',to:'member',kind:'input'}];
            }
            render();
        },kind);
        await page.locator('#world .image-node[data-id="b"]').click({button:'right',position:{x:22,y:32}});
        await page.locator('#smartNodeContextMenu [value="ungroup"]').click();
        await page.waitForFunction(()=>!nodes.some(node=>node.id==='b') && !world.getAnimations().length);
        const state = await placementState(page);
        const parts = state.nodes.slice(1).toSorted((left,right)=>left.y-right.y);
        assert.equal(parts.length,kind==='smart-image' ? 2 : 3);
        assertColumn(parts,parts[0].x,240);
        assertClear(state,parts);
        assertFit(state,parts);
        if(kind==='smart-group') assert.deepEqual(state.links,[{from:'a',to:'member',kind:'input'}]);
        cases.push({kind,state});
    }
    evidence.push({scenario:'Context menu ungroup, both group types',cases});
});

test('same-point keyboard pastes, keyboard duplicates, and a Node Package preserve rigid geometry and links',async t=>{
    const page = await openCanvas(t);
    await page.evaluate(startScene);
    await page.evaluate(()=>{
        selectedId='';
        selectedIds=['a','b'];
        selectedImage={nodeId:'',index:-1};
        render();
    });
    const {nodes:[a,b]} = await placementState(page);
    const shape = [b.x-a.x,b.y-a.y];
    const checkpoints = [];
    await page.mouse.move(1050,455);
    await page.keyboard.press('ControlOrMeta+c');
    for(const total of [4,6,8]){
        await page.keyboard.press('ControlOrMeta+v');
        await page.waitForFunction(n=>nodes.length===n && !world.getAnimations().length,total);
        const state = await placementState(page);
        const pair = state.nodes.slice(-2);
        assert.deepEqual([pair[1].x-pair[0].x,pair[1].y-pair[0].y],shape);
        assert.deepEqual(state.links.find(link=>link.from===pair[0].id),{from:pair[0].id,to:pair[1].id,kind:'input'});
        if(checkpoints.length){
            const earlier = checkpoints.at(-1);
            assert.equal(pair[0].x,Math.max(...earlier.map(node=>node.x+node.width))+64);
            assert.equal(pair[0].y,earlier[0].y);
        }
        assertClear(state,pair);
        assertFit(state,pair);
        checkpoints.push(pair);
    }
    const duplicates = [];
    for(const total of [10,12]){
        await page.keyboard.press('ControlOrMeta+d');
        await page.waitForFunction(n=>nodes.length===n && !world.getAnimations().length,total);
        const state = await placementState(page);
        const pair = state.nodes.slice(-2);
        assert.deepEqual([pair[1].x-pair[0].x,pair[1].y-pair[0].y],shape);
        assert.deepEqual(state.links.find(link=>link.from===pair[0].id),{from:pair[0].id,to:pair[1].id,kind:'input'});
        assertClear(state,pair);
        assertFit(state,pair);
        duplicates.push(pair);
    }
    await page.evaluate(()=>{
        const [a,b] = nodes;
        const group = {id:'pack-group',type:'smart-group',x:a.x-20,y:a.y-20,w:a.w+40,h:a.h+40,items:[a.id],images:[]};
        const payload = {nodes:[group,a,b],connections:[{from:a.id,to:b.id,kind:'input'}]};
        for(let i=0;i<2;i++) insertSmartNodePackageIntoCanvas(payload,{center:{x:680,y:440}});
    });
    await page.waitForFunction(()=>nodes.length===18 && !world.getAnimations().length);
    const imported = await placementState(page);
    let previous;
    for(let offset=12;offset<18;offset+=3){
        const [group,one,two] = imported.nodes.slice(offset,offset+3);
        assert.deepEqual(group.items,[one.id]);
        assert.deepEqual([one.x-group.x,one.y-group.y],[20,20]);
        assert.deepEqual([two.x-one.x,two.y-one.y],shape);
        assert.ok(imported.links.some(link=>link.from===one.id && link.to===two.id && link.kind==='input'));
        if(previous){
            assert.equal(group.x,Math.max(...previous.map(node=>node.x+node.width))+64);
            assert.equal(group.y,previous[0].y);
        }
        previous = [group,one,two];
    }
    assertFit(imported,[previous[0],previous[2]]);
    evidence.push({scenario:'Real keyboard paste and duplicate, Node Package insertion function',checkpoints,duplicates,imported});
});

test('zero-coordinate context menu and a no-point file picker use their distinct anchors',async t=>{
    const {page} = await openMockGenerationCanvas(t,{width:920,height:710});
    await page.evaluate(()=>{
        nodes=[];
        canvas.nodes=nodes;
        canvas.connections=[];
        selectedId='';
        selectedIds=[];
        viewport={x:190,y:170,scale:1};
        // The Node Review fixture hides surrounding Canvas chrome by default.
        document.getElementById('createMenu').removeAttribute('data-node-review-hidden');
        window.SmartCanvasModules.viewportSelection.viewport.apply({persist:false});
        render();
    });
    const shellBox = await page.locator('#shell').boundingBox();
    assert.equal(await page.evaluate(({x,y})=>document.elementFromPoint(x+190,y+170)?.id,shellBox),'world');
    await page.mouse.click(shellBox.x+190,shellBox.y+170,{button:'right'});
    await page.locator('#createMenu [value="prompt"]').click();
    await page.waitForFunction(()=>nodes.length===1 && !world.getAnimations().length);
    const context = await placementState(page);
    const prompt = context.nodes[0];
    assert.deepEqual([prompt.x+prompt.width/2,prompt.y+prompt.height/2],[0,0]);
    assert.equal(await page.evaluate(()=>canvasMutation.placementIntent({nodeId:nodes[0].id}).mode),'exact');
    const beforeUpload = await page.evaluate(()=>window.SmartCanvasModules.viewportSelection.viewport.center());
    await page.locator('#fileInput input[type="file"]').setInputFiles(Array.from({length:4},(_,index)=>({
        name:`placement-${index}.png`,mimeType:'image/png',buffer:sampleImage
    })));
    await page.waitForFunction(()=>nodes.length===5 && !world.getAnimations().length);
    const state = await placementState(page);
    const column = state.nodes.slice(1);
    const height = column.at(-1).y+column.at(-1).height-column[0].y;
    assertColumn(column,column[0].x,beforeUpload.y-height/2);
    assertClear(state,column);
    assertFit(state,column);
    evidence.push({scenario:'Zero world coordinate via context menu and multi-file uploader at viewport center',beforeUpload,context,state});
});

test('an offline batch resumes in its reserved column from the saved source',async t=>{
    const {page,tasks} = await openMockGenerationCanvas(t);
    const targets = await page.evaluate(async ()=>{
        canvasPersistenceSocket = null;
        return generationRun.processor({
            nodeId:'b',input:nodes[1].images[0],width:1600,height:800,prompt:'Keep the queued batch',
            runSettings:{engine:'api',apiKind:'image',provider_id:'fixture',model:'fixture',count:4,ratio:'square',resolution:'1k'},
            onPrepared:({nodes:outputs})=>{ window.fixtureQueuedOutputIds=outputs.map(node=>node.id); }
        }).then(()=>window.fixtureQueuedOutputIds);
    });
    assert.equal(targets.length,4);
    assert.equal(tasks.length,0);
    const offline = await placementState(page);
    const column = offline.nodes.slice(2);
    assert.deepEqual(column.map(node=>node.id),targets);
    assertColumn(column,offline.nodes[1].x+offline.nodes[1].width+64,offline.nodes[1].y);
    assertClear(offline,column);
    // Exercise the real queue restoration path after discarding the live queue annotations.
    await page.evaluate(()=>{
        for(const node of nodes){
            delete node.queuedGenerationRun;
            node.queued=false;
        }
        canvasPersistenceSocket = {readyState:WebSocket.OPEN,send(){}};
        generationRun.resume();
    });
    await page.waitForFunction(()=>nodes.slice(2).every(node=>node.generationOperationId));
    assert.deepEqual(tasks.map(task=>task.payload.n),[4]);
    tasks[0].finished=true;
    await page.waitForFunction(()=>nodes.slice(2).every(node=>node.images?.[0]?.url?.includes('output=')));
    const finished = await placementState(page);
    assert.deepEqual(finished.nodes.slice(2).map(node=>[node.id,node.x,node.y]),column.map(node=>[node.id,node.x,node.y]));
    evidence.push({scenario:'Offline queue restoration via Generation Run',offline,finished});
});

test('old horizontal, vertical and absent preferences round-trip through the Canvas document',async t=>{
    const page = await openCanvas(t);
    const cases = [];
    for(const legacy of ['horizontal','vertical',null]){
        await page.evaluate(startScene);
        const state = await page.evaluate(legacy=>{
            const original = {
                ...canvas,
                nodes:nodes.map((node,index)=>({...node,x:node.x+.25,y:node.y+index*.5,
                    ...(legacy ? {generationBatchLayout:legacy} : {})})),
                settings:legacy ? {generationBatchLayout:legacy} : {}
            };
            canvasPersistenceAssignDocument(JSON.parse(JSON.stringify(original)));
            const saved = canvasForStorage();
            const sourceNode = nodes.find(node=>node.id==='b');
            const output = window.SmartCanvasModules.generationOutput.createPendingBatch({sourceNode,expectedCount:4});
            return {original,saved,source:nodeRect(sourceNode),output:output.map(nodeRect),
                control:document.getElementById('smartGenerationBatchLayoutControl')!==null};
        },legacy);
        assert.equal(state.control,false);
        assert.equal(state.saved.settings.generationBatchLayout,legacy || undefined);
        assert.equal(Object.hasOwn(state.saved.settings,'generationBatchLayout'),legacy!==null);
        assert.deepEqual(state.saved.nodes.map(({id,x,y,generationBatchLayout})=>[id,x,y,generationBatchLayout]),
            state.original.nodes.map(({id,x,y,generationBatchLayout})=>[id,x,y,generationBatchLayout]));
        assert.deepEqual(state.saved.connections,state.original.connections);
        assertColumn(state.output,state.source.x+state.source.width+64,state.source.y);
        cases.push({legacy,source:state.source,output:state.output});
    }
    evidence.push({scenario:'Production Canvas document reader and export, legacy JSON preferences',cases});
});

test('Alt-drag places the duplicate at world zero and stores an exact intent',async t=>{
    const page = await openCanvas(t);
    await page.evaluate(startScene);
    const card = await page.locator('#world .image-node[data-id="b"]').boundingBox();
    await page.keyboard.down('Alt');
    await page.mouse.move(card.x+39,card.y+62);
    await page.mouse.down();
    await page.mouse.move(39,62,{steps:6});
    await page.mouse.up();
    await page.keyboard.up('Alt');
    await page.waitForFunction(()=>nodes.length===3);
    const state = await placementState(page);
    const copy = state.nodes.at(-1);
    assert.deepEqual([copy.x,copy.y],[0,0]);
    assert.deepEqual([state.nodes[1].x,state.nodes[1].y],[340,240]);
    assert.equal(await page.evaluate(()=>canvasMutation.placementIntent({nodeId:nodes.at(-1).id}).mode),'exact');
    evidence.push({scenario:'Real Alt-drag, exact world zero',state});
});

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
                inputs:{image:{minimum:1,maximum:2}},output:{count:{maximum:1}},
                parameters:{count:{type:'integer'},aspect_ratio:{values:['1:1']},resolution_tier:{values:['1K']}},
                media_contract:{supports_binary_mask:true,aspect_ratios:['1:1'],resolution_tiers:['1K'],default_resolution_tier:'1K'}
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
                    local_repair:{version:3,width:1600,height:800}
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
    assert.equal(payload.local_repair.version,3);
    assert.equal(payload.local_repair.mask.url,'/assets/crop.png');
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
