const assert = require('node:assert/strict');
const {test} = require('node:test');
const {plan, layout, summarize, createQueue} = require('../static/js/smart-canvas/canvas-batch.js');

const models = [{id:'one'}, {id:'two'}];
const images = [{url:'/a.png'}, {url:'/b.png'}, {url:'/c.png'}];
const prompts = ['First', 'Second'];

test('the preview and plan count pasted Chinese lines and ignore blanks', () => {
    const input = {mode:'each', images:images.slice(0,2),
        prompts:'  水彩\r\n\r\n炭笔 \n　\n',models,count:2};
    const preview = summarize(input);
    assert.deepEqual([preview.imageFactor,preview.promptFactor,preview.modelFactor,preview.total],[2,2,2,16]);
    assert.deepEqual([...new Set(plan(input).items.map(item => item.prompt))],['水彩','炭笔']);
    assert.equal(plan({...input,images:[]}).total,8);
    assert.equal(plan({...input,mode:'group'}).total,8);
});

test('each image has an independent combination for each prompt and model', () => {
    const batch = plan({mode:'each', images, prompts, models, count:2});

    assert.equal(batch.total, 24);
    assert.equal(batch.items.length, 12);
    assert.deepEqual(batch.items.filter(item => item.model.id === 'two' && item.prompt === 'Second')
        .map(item => item.refs.map(ref => ref.url)), [['/a.png'], ['/b.png'], ['/c.png']]);
});

test('a reference set and text-only input each count as one input', () => {
    const group = plan({mode:'group', images, prompts:[' First ', ' '], models:[models[0]], count:3});
    assert.equal(group.total, 3);
    assert.deepEqual(group.items.map(item => [item.prompt, item.refs.length]), [['First', 3]]);

    const noImages = plan({mode:'each', images:[], prompts, models, count:1});
    assert.equal(noImages.total, 4);
    assert.ok(noImages.items.every(item => item.refs.length === 0));

    const text = plan({mode:'none', images, prompts:['First'], models:[models[0]], count:1});
    assert.deepEqual(text.items.map(item => item.refs), [[]]);
    assert.equal(plan({prompts:[], models}).total, 0);
    assert.equal(plan({prompts, models:[]}).total, 0);
});

const measure = () => ({w:240,h:180});

test('zero or one varying input stays in an unframed vertical column', () => {
    const fixed = {prompts:['Fixed'],models:[models[0]]};
    assert.equal(layout(plan(fixed),measure).slots.length,1);
    assert.deepEqual(layout(plan({...fixed,prompts:[]}),measure),{frames:[],slots:[]});
    const copies = layout(plan({...fixed,count:3}),measure);
    assert.deepEqual(copies.frames,[]);
    assert.deepEqual(copies.slots.map(({x,y})=>[x,y]),[[0,0],[0,244],[0,488]]);
    const byImage = layout(plan({...fixed,images,mode:'each'}),measure);
    assert.deepEqual(byImage.slots.map(({x,y})=>[x,y]),[[0,0],[0,244],[0,488]]);
});

test('two varying inputs create native-frame drafts by column, ignoring a reference set', () => {
    const batch = plan({mode:'group',images,prompts,models:[models[0]],count:2});
    const {frames,slots} = layout(batch,(item,index)=>({w:index ? 360 : 240,h:item.id ? 120 : 200}));
    assert.deepEqual(frames.map(({factor,value,x,y,w,h})=>[factor,value,x,y,w,h]),[
        ['copy',1,0,0,284,424],['copy',2,324,0,404,424]
    ]);
    assert.deepEqual(slots.map(({itemId,index,x,y})=>[itemId,index,x,y]),[
        [0,0,22,54],[0,1,346,54],[1,0,22,282],[1,1,346,282]
    ]);
    const modelColumns = layout(plan({prompts,models}),measure);
    assert.deepEqual(modelColumns.frames.map(frame=>[frame.factor,frame.value.id]),[['model','one'],['model','two']]);
    const promptColumns = layout(plan({mode:'each',images,prompts,models:[models[0]]}),measure);
    assert.deepEqual(promptColumns.frames.map(frame=>[frame.factor,frame.value]),[['prompt','First'],['prompt','Second']]);
});

test('a third dimension makes sections with shared column widths and row centers', () => {
    const batch = plan({prompts,models,count:2});
    const {frames,slots} = layout(batch,(item,copy)=>({w:copy ? 300 : 240,h:item.modelIndex ? 120 : 200}));
    assert.deepEqual(frames.map(frame=>[frame.factor,frame.value,frame.w,frame.h]),[
        ['copy',1,672,504],['copy',2,672,504]
    ]);
    const a = slots.find(slot=>slot.itemId === 1 && slot.index === 0);
    const b = slots.find(slot=>slot.itemId === 1 && slot.index === 1);
    assert.equal(a.x - frames[0].x,b.x - frames[1].x + 30);
    assert.equal(a.y,b.y);
});

test('a fourth dimension puts copies side by side with a smaller gap than the next cell', () => {
    const batch = plan({mode:'each',images:images.slice(0,2),prompts,models,count:2});
    const {frames,slots} = layout(batch,measure);
    assert.equal(slots.length,16);
    assert.deepEqual(frames.map(frame=>[frame.factor,frame.value.id]),[['model','one'],['model','two']]);
    const [first,second] = slots.filter(slot=>slot.itemId===0);
    assert.equal(first.y,second.y);
    assert.equal(second.x-(first.x+240),12);
    assert.equal(slots.find(slot=>slot.itemId===2).x-(second.x+240),44);
    assert.deepEqual(frames.map(frame=>frame.members.length),[8,8]);
});

function waitFor(predicate) {
    return new Promise((resolve, reject) => {
        const deadline = Date.now() + 1000;
        function check() {
            if(predicate()) resolve();
            else if(Date.now() > deadline) reject(new Error('Queue did not advance'));
            else setImmediate(check);
        }
        check();
    });
}

test('a rejected combination frees capacity and successful peers still finish', async () => {
    const batch = plan({mode:'each', images, prompts, models, count:2});
    const pending = new Map();
    let peak = 0;
    const queue = createQueue(batch, {
        concurrency:2,
        execute:(item, indexes) => new Promise((resolve, reject) => {
            pending.set(item.id, () => {
                pending.delete(item.id);
                if(item.id === 1) reject(new Error('Provider unavailable'));
                else resolve(indexes.map(() => ({state:'succeeded'})));
            });
            peak = Math.max(peak, pending.size);
        })
    });
    const done = queue.start();
    await waitFor(() => pending.size === 2);
    pending.get(1)();
    await waitFor(() => pending.has(2));
    assert.ok(pending.has(0));
    while(queue.snapshot().active) {
        [...pending.values()].forEach(finish => finish());
        await new Promise(resolve => setImmediate(resolve));
    }
    await done;
    const final = queue.snapshot();
    assert.equal(peak, 2);
    assert.deepEqual([final.succeeded, final.failed, final.total], [22, 2, 24]);
    assert.equal(final.failures[0].error, 'Provider unavailable');
});

test('cancel stops queued combinations while the submitted one can finish', async () => {
    const batch = plan({mode:'each', images, prompts, models, count:2});
    const submitted = [];
    let finish;
    const queue = createQueue(batch, {
        concurrency:1,
        execute:(item,indexes) => new Promise(resolve => {
            submitted.push(item.id);
            finish = () => resolve(indexes.map(() => ({state:'succeeded'})));
        })
    });
    const done = queue.start();
    await waitFor(() => submitted.length === 1);
    queue.cancel();
    finish();
    await done;
    const final = queue.snapshot();
    assert.deepEqual(submitted,[0]);
    assert.deepEqual([final.succeeded, final.cancelled, final.failed], [2, 22, 0]);
});

test('individual and all-failed retries submit only the missing output slots', async () => {
    const batch = plan({prompts:['One','Two','Three'],models:[models[0]],count:2});
    const requests = [];
    const attempted = new Set();
    const queue = createQueue(batch, {
        execute:async (item,indexes) => {
            requests.push([item.id,indexes]);
            if(attempted.has(item.id)) return indexes.map(() => ({state:'succeeded'}));
            attempted.add(item.id);
            return indexes.map((index) => index === 1 && item.id !== 2
                ? {state:'failed',error:'Output missing'} : {state:'succeeded'});
        }
    });
    await queue.start();
    assert.equal(queue.snapshot().failed,2);
    await queue.retry(1);
    assert.deepEqual(requests.slice(3), [[1,[1]]]);
    assert.equal(queue.snapshot().failed,1);
    await queue.retry();
    await queue.retry();
    assert.deepEqual(requests.slice(3), [[1,[1]],[0,[1]]]);
    assert.equal(queue.snapshot().succeeded,6);
});

test('restored queues only retry stored failures and leave cancelled and recoverable slots alone', async () => {
    const batch = plan({prompts:['Restored'],models:[models[0]],count:4});
    const stored = [{state:'succeeded'},{state:'cancelled'},{state:'recoverable'},{state:'failed',error:'Try again'}];
    const requests = [];
    const queue = createQueue(batch,{
        initial:(_,index) => stored[index],
        async execute(item,indexes){
            requests.push([item.id,indexes]);
            return indexes.map(() => ({state:'succeeded'}));
        }
    });
    await queue.start();
    assert.deepEqual(requests,[]);
    await queue.retry();
    const {succeeded,failed,cancelled,recoverable} = queue.snapshot();
    assert.deepEqual([succeeded,failed,cancelled,recoverable],[2,0,1,1]);
    assert.deepEqual(requests,[[0,[3]]]);
});

test('unframed batch connects flow edges to every output node while framed batch connects to every frame', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const vm = require('node:vm');
    const hostSource = fs.readFileSync(path.resolve(__dirname, '../static/js/smart-canvas/canvas-batch-host.js'), 'utf8');
    const calls = [];
    let seq = 0;
    const hostSandbox = {
        window: {
            SmartCanvasModules: {
                canvasBatch: {plan, layout, summarize, createQueue},
                imageCapabilities: {
                    automatic: () => ({ratio:'1:1'}),
                    preferredResolution: () => '1K',
                    standardToRatioKey: ratio => ratio === '1:1' ? 'square' : ratio,
                },
                nodeGeometry: {nodeGap:64},
                viewportSelection: {viewport:{revealNodes:() => {}, center:() => ({x:0,y:0})}},
                generationRun: {submitImageSlots:async () => ({slotResults:[]})},
            },
        },
        nodes: [],
        canvas: {connections:[]},
        shell: {getBoundingClientRect:() => ({left:0,top:0,width:1440,height:900}), querySelector:() => null},
        smartCanvasDock: null,
        minimap: null,
        viewport: {x:0,y:0,scale:1},
        SMART_FRAME_MIN_WIDTH: 320,
        SMART_FRAME_MIN_HEIGHT: 240,
        SMART_FRAME_DEFAULT_COLOR: '#ffffff',
        MEDIA_NODE_DEFAULT_SCALE: 1,
        uid: prefix => `${prefix}_${++seq}`,
        tr: key => key,
        trf: (key, values) => `${key}:${JSON.stringify(values)}`,
        nowMs: () => 1000,
        escapeHtml: value => String(value),
        pendingBoxSize: () => ({w:260,h:260}),
        inputReferenceSnapshot: ref => ({...ref}),
        attachRunMeta: () => {},
        render: () => {},
        canvasPersistence: {online:() => true, editable:() => true, sealGeneration:() => {}, schedule:() => {}},
        canvasMutation: {
            createBatch(payload){
                calls.push(payload);
                hostSandbox.nodes.push(...payload.drafts);
                return payload.drafts;
            },
        },
    };
    vm.createContext(hostSandbox);
    vm.runInContext(hostSource, hostSandbox);
    const batchHost = hostSandbox.window.SmartCanvasModules.canvasBatchHost;
    const capsFor = list => ({
        byId: new Map(list.map(model => [model.id, {
            aspect_ratios:['1:1'],
            resolution_tiers:['1K'],
            model_capability:{parameters:{aspect_ratio:{default:'1:1'}}},
        }])),
    });

    // Unframed vertical batch: 3 images x 1 prompt x 1 model -> 3 outputs, 0 frames -> 3 flow connections
    const sourceUnframed = {id:'batch_unframed'};
    hostSandbox.nodes.push(sourceUnframed);
    batchHost.start(sourceUnframed, {
        images:[{url:'/a.png',name:'a.png'},{url:'/b.png',name:'b.png'},{url:'/c.png',name:'c.png'}],
        prompts:['Make T-pose'],
        models:[models[0]],
        mode:'each',
        count:1,
    }, capsFor([models[0]]), {ratio:'1:1',resolution:'1K'});
    const unframedCall = calls.at(-1);
    assert.equal(unframedCall.intent.arrangement, 'vertical-batch');
    assert.equal(unframedCall.drafts.length, 3);
    assert.deepEqual(
        Array.from(unframedCall.connections, edge => [edge.fromId, edge.toId, edge.kind]),
        Array.from(unframedCall.drafts, node => ['batch_unframed', node.id, 'flow']),
    );

    // Framed partitioned batch: 2 images x 1 prompt x 2 models -> 2 frames -> 2 flow connections to frames
    const sourceFramed = {id:'batch_framed'};
    hostSandbox.nodes.push(sourceFramed);
    batchHost.start(sourceFramed, {
        images:[{url:'/a.png',name:'a.png'},{url:'/b.png',name:'b.png'}],
        prompts:['Make T-pose'],
        models,
        mode:'each',
        count:1,
    }, capsFor(models), {ratio:'1:1',resolution:'1K'});
    const framedCall = calls.at(-1);
    const frameDrafts = framedCall.drafts.filter(node => node.type === 'smart-frame');
    assert.equal(framedCall.intent.arrangement, 'partitioned-batch');
    assert.equal(frameDrafts.length, 2);
    assert.deepEqual(
        Array.from(framedCall.connections, edge => [edge.fromId, edge.toId, edge.kind]),
        Array.from(frameDrafts, frame => ['batch_framed', frame.id, 'flow']),
    );
});
