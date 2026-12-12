const assert = require('node:assert/strict');
const {test} = require('node:test');
const {plan, summarize, createQueue} = require('../static/js/smart-canvas/canvas-batch.js');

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
