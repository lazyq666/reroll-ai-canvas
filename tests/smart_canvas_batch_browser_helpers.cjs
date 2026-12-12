const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {existsSync,mkdirSync} = require('node:fs');
const {join} = require('node:path');
const {chromium} = require('playwright');

const node = (page,id) => page.locator('ic-canvas-node[data-id="' + id + '"]');
const action = (page,name) => page.locator('#composer [data-batch-action="' + name + '"]');
const part = (page,name) => page.locator('#composer [data-batch-' + name + ']');
const model = page => page.locator('#dynamicParams [data-smart-select-param="batchModels"]');
const size = page => part(page,'size-picker');
const batchId = page => page.locator('#composer').getAttribute('data-batch-node');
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
    await page.locator('#composer.open[data-batch-node]').waitFor();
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
    const selector = page.locator('#dynamicParams [data-smart-select-param="count"]');
    await selector.locator('[part~="display-input"]').click();
    await selector.locator('wa-option[value="' + value + '"]').click();
}

async function start(page) {
    const button = action(page,'start');
    await page.waitForFunction(() => document.querySelector('#composer [data-batch-action="start"]')?.disabled === false);
    await button.evaluate(element => element.updateComplete);
    await button.click();
}

async function progress(page,expected) {
    try {
        await page.waitForFunction(value => document.querySelector('#composer [data-batch-status]')?.textContent === value,expected);
    } catch(error) {
        const state = await page.evaluate(() => {
            const node = window.SmartCanvasModules.viewportSelection.selection.node();
            const progress = node?.type === 'smart-batch' && window.SmartCanvasModules.canvasBatchHost.state(node);
            return {status:document.querySelector('#composer [data-batch-status]')?.textContent,
                error:document.querySelector('#composer [data-batch-error]')?.textContent,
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
            id:item.id,type:item.type,box:nodeRect(item),config:item.batchConfig,last:item.batchLastRun,
            batch:item.generationBatchId,source:item.generationBatchSourceNodeId,output:item.batchImage && item.images?.[0]?.url,
            items:item.items,model:item.runSettings?.model,prompt:item.runPrompt
        })),
        connections:canvas.connections.map(({from,to,kind}) => ({from,to,kind})),
        view:{...viewport}
    }));
}
function column(outputs){
    assert.ok(outputs.length > 1);
    assert.ok(outputs.every(node => Math.abs(node.box.x - outputs[0].box.x) < 0.5));
    const sorted = [...outputs].sort((a,b)=>a.box.y-b.box.y);
    sorted.slice(1).forEach((node,index) => assert.ok(node.box.y >= sorted[index].box.y + sorted[index].box.height + 63.5));
}

async function shot(page,name) {
    if(!process.env.SMART_BATCH_SCREENSHOTS) return;
    const root = process.env.SMART_BATCH_SCREENSHOTS;
    mkdirSync(root,{recursive:true});
    await page.mouse.move(4,4);
    await page.screenshot({path:join(root,name+'.png'),animations:'disabled'});
}

module.exports = {node,action,part,model,size,batchId,launch,manual,ready,create,groupBatch,toggleModel,
    closeModel,parameters,copies,start,progress,edge,connect,disconnect,checkpoint,snapshot,column,shot};
