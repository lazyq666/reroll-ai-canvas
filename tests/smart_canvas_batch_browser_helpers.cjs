const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {existsSync,mkdirSync,writeFileSync} = require('node:fs');
const {join} = require('node:path');
const {chromium} = require('playwright');

const node = (page,id) => page.locator('ic-canvas-node[data-id="' + id + '"]');
const selectedBatch = 'ic-canvas-node[kind="batch"].selected';
const action = (page,name) => page.locator(selectedBatch + ' [data-batch-action="' + name + '"]');
const part = (page,name) => page.locator(selectedBatch + ' [data-batch-' + name + ']');
const model = page => page.locator(selectedBatch + ' [data-smart-select-param="batchModels"]');
const size = page => part(page,'size-picker');
const batchId = page => page.locator(selectedBatch).getAttribute('data-id');
const pointOf = async locator => {
    const box = await locator.boundingBox();
    assert.ok(box,'Expected a visible control: ' + locator);
    return {x:box.x + box.width / 2,y:box.y + box.height / 2};
};

async function launch(t,viewport={width:1440,height:900}) {
    const browser = await chromium.launch({
        executablePath:process.env.SMART_CANVAS_BROWSER
            || (existsSync(chromium.executablePath()) ? chromium.executablePath()
                : '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
        args:['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--no-proxy-server','--disable-background-networking']
    });
    t.after(() => browser.close());
    const page = await browser.newPage({viewport});
    const errors = [];
    page.on('pageerror',error => errors.push(error.message));
    t.after(() => assert.deepEqual(errors,[]));
    page.setDefaultTimeout(12000);
    return page;
}

async function manual(t,{viewport,id='canvas-batch-mock'}={}) {
    const server = spawn(process.env.PYTHON || 'python3.12',['tests/smart_canvas_manual_server.py'],{
        env:{...process.env,SMART_CANVAS_PORT:'0',SMART_CANVAS_BATCH_FIXTURE:'1'},stdio:['ignore','pipe','inherit']
    });
    t.after(() => server.kill());
    const [startup] = await once(server.stdout,'data');
    const url = new URL(startup.toString().match(/http:\/\/\S+/)?.[0]);
    url.searchParams.set('id',id);
    const page = await launch(t,viewport);
    await page.goto(url.href);
    await ready(page);
    return page;
}

async function ready(page,lang='en') {
    await page.waitForFunction(() => typeof nodes !== 'undefined' && canvasPersistence.online()
        && document.documentElement.dataset.canvasOpeningPhase === 'ready');
    await page.evaluate(value => { window.StudioI18n.set(value); window.StudioTheme.set('light'); },lang);
}

async function create(page,name,{x,y,menuShot}) {
    await page.mouse.click(x,y,{button:'right'});
    try {
        if(menuShot) await shot(page,menuShot);
        await page.locator('#createMenu [value="' + name + '"]').click();
    } catch(error) {
        const state = await page.evaluate(({x,y}) => ({
            hit:document.elementFromPoint(x,y)?.outerHTML.slice(0,180),
            selected:selectedId,view:{...viewport},scroll:[shell.scrollLeft,shell.scrollTop],
            nodes:nodes.map(node=>[node.id,node.type,nodeRect(node)])
        }),{x,y});
        await shot(page,'create-' + name + '-failed');
        throw new Error('Could not create ' + name + ' at ' + JSON.stringify({x,y,state}),{cause:error});
    }
    const selected = page.locator('ic-canvas-node.selected');
    await selected.waitFor();
    return selected.getAttribute('data-id');
}

async function groupBatch(page,id='batch-group') {
    await node(page,id).click({position:{x:12,y:16}});
    await page.locator('[data-smart-group-action="batch"]').click();
    await page.locator(selectedBatch + ' .canvas-batch-node').waitFor();
    return batchId(page);
}

async function toggleModel(page,label) {
    const picker = model(page);
    if(await picker.getAttribute('open') === null) await picker.locator('[part~="display-input"]').click();
    await picker.locator('.ic-mp-search-input').fill(label);
    await picker.locator('.ic-mp-row').filter({hasText:label}).click();
}

async function closeModel(page) {
    const picker = model(page);
    if(await picker.getAttribute('open') === null) return;
    await picker.locator('.ic-mp-search-input').press('Escape');
    if(await picker.getAttribute('open') !== null) await picker.locator('.ic-mp-search-input').press('Escape');
    await picker.locator('.ic-mp-search-input').waitFor({state:'hidden'});
}

async function parameters(page,{ratio='16:9',resolution='2K'}={}) {
    const picker = size(page);
    await picker.locator('[part="trigger"]').click();
    await picker.locator('ic-aspect-ratio-picker button[data-value="' + ratio + '"]').click();
    if(resolution) await picker.locator('[data-resolution="' + resolution + '"]').click();
    await picker.locator('[part="trigger"]').click();
    await picker.locator('[part="panel"]').waitFor({state:'hidden'});
}

async function copies(page,value) {
    const selector = page.locator(selectedBatch + ' [data-smart-select-param="count"]');
    await selector.locator('[part~="display-input"]').click();
    await selector.locator('wa-option[value="' + value + '"]').click();
}

async function start(page) {
    const button = action(page,'start');
    await page.waitForFunction(selector => document.querySelector(selector + ' [data-batch-action="start"]')?.disabled === false,selectedBatch);
    await button.evaluate(element => element.updateComplete);
    await button.click();
}

async function progress(page,expected) {
    try {
        await page.waitForFunction(({selector,value}) => document.querySelector(selector + ' [data-batch-status]')?.textContent === value,
            {selector:selectedBatch,value:expected});
    } catch(error) {
        const state = await page.evaluate(() => {
            const node = window.SmartCanvasModules.viewportSelection.selection.node();
            const progress = node?.type === 'smart-batch' && window.SmartCanvasModules.canvasBatchHost.state(node);
            return {status:document.querySelector('.batch-smart-node.selected [data-batch-status]')?.textContent,
                error:document.querySelector('.batch-smart-node.selected [data-batch-error]')?.textContent,
                counts:progress && [progress.succeeded,progress.failed,progress.recoverable,progress.cancelled],
                failures:progress?.failures?.map(({item,error}) => [item.model.provider_id,item.prompt,error])};
        });
        throw new Error('Expected ' + expected + ', observed ' + JSON.stringify(state),{cause:error});
    }
}

async function edge(page,from,to,exists=true){
    await page.waitForFunction(({from,to,exists}) => canvas.connections.some(edge=>edge.from===from && edge.to===to) === exists,
        {from,to,exists},{timeout:5000});
}
async function connect(page,from,to) {
    const outgoing = node(page,from).locator('[data-port="out"]');
    const target = node(page,to);
    const origin = await pointOf(outgoing);
    await page.mouse.move(origin.x-46,origin.y);
    await page.mouse.move(origin.x,origin.y,{steps:4});
    await page.waitForFunction(id => document.querySelector('ic-canvas-node[data-id="' + id + '"] .smart-node-quick-add-zone--out')
        ?.matches('.is-active,.is-preview'),from,{timeout:4000});
    const handle = await pointOf(outgoing);
    const box = await target.boundingBox();
    const end = {x:box.x + 2,y:box.y + box.height / 2};
    await page.mouse.move(handle.x,handle.y);
    await page.mouse.down();
    await page.mouse.move(end.x,end.y,{steps:18});
    const hover = await page.evaluate(()=>portDragState?.hoverTargetId || '');
    await page.mouse.up();
    try {
        await edge(page,from,to);
    } catch(error) {
        const at = await page.evaluate(({handle,end}) => [handle,end].map(({x,y}) => {
            const element = document.elementFromPoint(x,y);
            return [element?.localName,element?.closest('ic-canvas-node')?.dataset.id];
        }),{handle,end});
        throw new Error('Could not wire ' + JSON.stringify({from,to,hover,handle,end,at}),{cause:error});
    }
}

async function disconnect(page,from,to) {
    const link = page.locator('[data-connection-from="' + from + '"][data-connection-to="' + to + '"]');
    const center = await link.locator('.conn-hit').evaluate(path => {
        const p = path.getPointAtLength(path.getTotalLength() / 2).matrixTransform(path.getScreenCTM());
        return {x:p.x,y:p.y};
    });
    await page.mouse.click(center.x,center.y);
    await link.locator('.conn-cut').click();
    await edge(page,from,to,false);
    await node(page,to).click({position:{x:14,y:16}});
}

async function checkpoint(page) {
    try {
        await page.locator('#shell').focus();
        await page.evaluate(() => canvasPersistence.checkpoint({timeout:5000}));
    } catch(error) {
        const state = await page.evaluate(() => ({
            online:canvasPersistence.online(),revision:canvasPersistenceRevision,pending:canvasPersistencePendingSave,
            inFlight:canvasPersistenceInFlight?.operation?.operation_id,
            sealed:canvasPersistenceSealedOperations.length
        }));
        throw new Error('The canvas did not acknowledge the checkpoint ' + JSON.stringify(state),{cause:error});
    }
}

async function snapshot(page) {
    return page.evaluate(() => ({
        nodes:nodes.map(item => ({
            id:item.id,type:item.type,title:item.type==='smart-frame' ? item.title : undefined,
            box:nodeRect(item),config:item.batchConfig,last:item.batchLastRun,
            batch:item.generationBatchId,source:item.generationBatchSourceNodeId,output:item.batchImage && item.images?.[0]?.url,
            items:item.items,model:item.runSettings?.model,provider:item.runSettings?.provider_id,prompt:item.runPrompt
        })),
        connections:canvas.connections.map(({from,to,kind}) => ({from,to,kind})),
        view:{...viewport}
    }));
}

async function setView(page,{scale,x,y}){
    await page.waitForFunction(()=>!world.getAnimations().some(animation=>animation.playState==='running'));
    const emptyPoint = () => page.evaluate(()=>{
        const candidates = [[innerWidth-10,72],[175,69],[innerWidth-18,105],[185,97],[innerWidth-20,innerHeight-25]];
        const point = candidates.find(([x,y])=>!document.elementFromPoint(x,y)
            ?.closest('ic-canvas-node,#smartCanvasDock,.smart-back,.smart-minimap,#composer'));
        return point || candidates[0];
    });
    const initial = await page.evaluate(()=>({
        scale:viewport.scale,speed:smartCanvasZoomSpeed,mac:/^Mac/.test(navigator.platform)
    }));
    if(Math.abs(initial.scale-scale)>.003){
        await page.mouse.move(...await emptyPoint());
        const modifier = process.platform==='darwin' ? 'Meta' : 'Control';
        await page.keyboard.down(modifier);
        try {
            const delta = -Math.log(scale/initial.scale)/(.0016*(initial.mac ? 1.15 : 1)*initial.speed);
            await page.mouse.wheel(0,Math.round(delta));
            await page.waitForFunction(scale=>Math.abs(viewport.scale-scale)<.006,scale);
        } finally {
            await page.keyboard.up(modifier);
        }
    }
    await page.mouse.move(...await emptyPoint());
    const pan = await page.evaluate(({x,y})=>[(viewport.x-x)/smartCanvasPanSpeed,(viewport.y-y)/smartCanvasPanSpeed]
        .map(Math.round),{x,y});
    if(Math.abs(pan[0])>1 || Math.abs(pan[1])>1) await page.mouse.wheel(...pan);
    try {
        await page.waitForFunction(({x,y})=>Math.abs(viewport.x-x)<3 && Math.abs(viewport.y-y)<3,{x,y},{timeout:4000});
    } catch(error) {
        const actual = await page.evaluate(()=>({...viewport,scroll:[shell.scrollLeft,shell.scrollTop]}));
        throw new Error('Could not move canvas to '+JSON.stringify({x,y,scale,pan,actual}),{cause:error});
    }
}

async function placeInView(page,id,{scale,left,top=78}){
    const {box} = (await snapshot(page)).nodes.find(node=>node.id===id);
    await setView(page,{scale,x:left-box.x*scale,y:top-box.y*scale});
    await page.waitForFunction(({id,left,top})=>{
        const {x,y} = document.querySelector('ic-canvas-node[data-id="'+id+'"]').getBoundingClientRect();
        return Math.abs(x-left)<3 && Math.abs(y-top)<3;
    },{id,left,top});
}
function column(outputs){
    assert.ok(outputs.length > 1);
    assert.ok(outputs.every(node => Math.abs(node.box.x - outputs[0].box.x) < 0.5));
    const sorted = [...outputs].sort((a,b)=>a.box.y-b.box.y);
    sorted.slice(1).forEach((node,index) => assert.ok(node.box.y >= sorted[index].box.y + sorted[index].box.height + 63.5));
}

function partitions(snapshot,source,titles,expectedRows,expectedColumns) {
    const run = snapshot.nodes.find(node=>node.id===source).last.id;
    const frames = snapshot.nodes.filter(node=>node.type==='smart-frame' && node.batch===run)
        .sort((a,b)=>a.box.x-b.box.x);
    assert.deepEqual(frames.map(frame=>frame.title),titles);
    const rowCenters = [];
    for(const frame of frames){
        assert.equal(frame.box.y,frames[0].box.y);
        assert.equal(frame.box.height,frames[0].box.height);
        const members = frame.items.map(id=>snapshot.nodes.find(node=>node.id===id));
        assert.ok(members.every(member=>member?.type==='smart-image' && member.batch===run));
        assert.equal(members.length,expectedRows*expectedColumns);
        const centers = [...new Set(members.map(({box})=>box.y+box.height/2))].sort((a,b)=>a-b);
        assert.equal(centers.length,expectedRows);
        if(rowCenters.length) assert.deepEqual(centers,rowCenters);
        else rowCenters.push(...centers);
        assert.equal(snapshot.connections.filter(edge=>edge.kind==='flow' && edge.from===source && edge.to===frame.id).length,1);
    }
    return frames;
}

async function shot(page,name) {
    if(!process.env.SMART_BATCH_SCREENSHOTS) return;
    const root = process.env.SMART_BATCH_SCREENSHOTS;
    mkdirSync(root,{recursive:true});
    await page.mouse.move(4,4);
    await page.screenshot({path:join(root,name+'.png'),animations:'disabled'});
}

function evidence(name,value){
    const root = process.env.SMART_BATCH_SCREENSHOTS;
    if(!root) return;
    mkdirSync(root,{recursive:true});
    writeFileSync(join(root,name+'.json'),JSON.stringify(value,null,2)+'\n');
}

async function inspectResultBadges(page,id,prefix){
    const observations = [];
    for(const scale of [.18,.24,.30]){
        await placeInView(page,id,{scale,left:86,top:85});
        const result = node(page,id);
        const badge = result.locator('.canvas-batch-result-badges .image-model-metadata-badge');
        const provider = badge.locator('.image-model-metadata-tag');
        assert.match(await provider.innerText(),/Google|OpenAI/);
        assert.ok(await badge.locator('.image-model-metadata-name').isHidden());
        const [box,label] = await Promise.all([result.boundingBox(),badge.boundingBox()]);
        assert.ok(label && label.width <= box.width && label.height <= box.height*.35,JSON.stringify({box,label}));
        const title = await badge.getAttribute('title');
        assert.ok(title && title.includes(' · '));
        observations.push({scale,box,label,title});
        await shot(page,prefix+'-'+Math.round(scale*100));
    }
    evidence(prefix,observations);
}

module.exports = {node,action,part,model,size,batchId,launch,manual,ready,create,groupBatch,toggleModel,
    closeModel,parameters,copies,start,progress,edge,connect,disconnect,checkpoint,snapshot,setView,placeInView,column,partitions,shot,evidence,inspectResultBadges};
