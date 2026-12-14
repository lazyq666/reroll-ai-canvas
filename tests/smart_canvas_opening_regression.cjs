const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const host = readFileSync(path.join(__dirname, '../static/js/smart-canvas.js'), 'utf8');
const openingScript = readFileSync(path.join(__dirname, '../static/js/smart-canvas/canvas-opening.js'), 'utf8');
const canvasId = 'sample-id';
const openPath = `/api/canvases/${canvasId}/open`;
const completePath = `/api/canvases/${canvasId}`;
const canvas = {id:canvasId, revision:7, nodes:[{id:'fixture-node'}]};
const outline = {type:'canvas_outline', canvas_id:canvasId, revision:6, nodes:canvas.nodes};

function element(){
    return {
        dataset:{}, style:{}, handlers:{}, children:[],
        classList:{remove(){}}, setAttribute(){}, removeAttribute(){},
        addEventListener(type, handler){ this.handlers[type] = handler; },
        append(...children){ this.children.push(...children); },
        prepend(child){ this.children.unshift(child); child.parent = this; },
        remove(){ this.parent.children = this.parent.children.filter(child => child !== this); },
        get childElementCount(){ return this.children.length; },
    };
}

function harness(respond, {framed=false}={}){
    const requests = [], warnings = [], timers = new Map();
    const local = new Map(), session = new Map([['studio_canvas_route','stale-editor']]);
    const elements = Object.fromEntries(['world','canvasOpeningBack','shell'].map(id => [id,element()]));
    const events = {};
    const context = {
        document:{documentElement:element(), createElement:element, createDocumentFragment:element,
            getElementById:id => elements[id]},
        fetch:async (url, options) => {
            requests.push(url);
            return respond(url, options);
        },
        console:{warn:(...values) => warnings.push(values)},
        AbortController, DOMException, TextDecoder, URLSearchParams,
        location:{search:'?id=sample-id&project=source+project'},
        localStorage:{setItem:(key, value) => local.set(key,value)},
        sessionStorage:{setItem:(key,value) => session.set(key,value), removeItem:key => session.delete(key)},
        setTimeout(callback, delay){ const id = Symbol(); timers.set(id,{callback,delay}); return id; },
        clearTimeout(id){ timers.delete(id); },
        addEventListener(type, handler){ events[type] = handler; },
    };
    context.window = context;
    context.top = context.parent = framed ? {} : context;
    vm.createContext(context);
    vm.runInContext(openingScript, context);
    return {context, requests, warnings, elements, events, timers, local, session,
        opening:context.SmartCanvasModules.canvasOpening};
}

function streamed(...chunks){
    return {
        ok:true, status:200, headers:new Headers({'content-type':'application/x-ndjson'}),
        body:{getReader:() => ({
            async read(){
                const chunk = chunks.shift();
                if(chunk instanceof Error) throw chunk;
                if(chunk === undefined) return {done:true};
                return {done:false, value:new TextEncoder().encode(`${JSON.stringify(chunk)}\n`)};
            },
            async cancel(){}, releaseLock(){},
        })},
    };
}

function complete(document=canvas){
    return {ok:true, status:200, json:async () => ({canvas:document})};
}

function failed(status){
    return {ok:false,status,headers:new Headers()};
}

for(const [label, response] of [
    ['fetch rejects', () => { throw new TypeError('network unavailable'); }],
    ['server returns 503', () => failed(503)],
    ['stream ends early', () => streamed(outline)],
    ['stream stops after painting the outline', () => streamed(outline, new Error('stream interrupted'))],
]){
    test(`${label} falls back once to the complete canvas`, async () => {
        const h = harness(url => url === openPath ? response() : complete());
        assert.deepEqual(await h.opening.open({canvasId}), canvas);
        assert.deepEqual(h.requests, [openPath,completePath]);
        assert.equal(h.warnings.length, 1);
        assert.equal(h.elements.world.children.length, 0, 'the preview is removed before full rendering');
    });
}

test('a valid stream opens without requesting a second document', async () => {
    const h = harness(() => streamed({...outline,revision:7}, {type:'canvas_document',canvas}));
    assert.deepEqual(JSON.parse(JSON.stringify(await h.opening.open({canvasId}))),canvas);
    assert.deepEqual(h.requests,[openPath]);
    assert.equal(h.warnings.length,0);
});

test('an opening stream that stalls can still load the complete canvas', async () => {
    let streamSignal;
    const h = harness((url, {signal}) => {
        if(url === completePath) return complete();
        streamSignal = signal;
        return new Promise((_,reject) => {
            signal.addEventListener('abort',() => reject(signal.reason),{once:true});
        });
    });
    const pending = h.opening.open({canvasId});
    assert.equal(h.timers.size,1,'the opening request needs a deadline');
    for(const timer of h.timers.values()) timer.callback();
    assert.deepEqual(await pending,canvas);
    assert.equal(streamSignal.aborted,true);
    assert.deepEqual(h.requests,[openPath,completePath]);
});

test('both request failures propagate the final HTTP status', async () => {
    const h = harness(url => url === openPath ? streamed(outline) : failed(502));
    await assert.rejects(h.opening.open({canvasId}), {status:502});
    assert.deepEqual(h.requests,[openPath,completePath]);
    assert.equal(h.warnings.length,1);
});

for(const status of [401,403,404]){
    test(`opening HTTP ${status} never falls back`, async () => {
        const h = harness(() => failed(status));
        await assert.rejects(h.opening.open({canvasId}), {status});
        assert.deepEqual(h.requests,[openPath]);
    });
}

test('an explicit permission error in the stream clears the preview and stops', async () => {
    const h = harness(() => streamed(outline, {type:'error',status:403}));
    await assert.rejects(h.opening.open({canvasId}),{status:403});
    assert.deepEqual(h.requests,[openPath]);
    assert.equal(h.elements.world.children.length,0);
    assert.equal(h.warnings.length,0);
});

test('a superseded opening cannot return a late fallback document', async () => {
    let finishFallback;
    let fallbackSignal;
    const h = harness((url, options) => {
        if(url === openPath) return failed(500);
        if(url === completePath){
            fallbackSignal = options?.signal;
            return new Promise(resolve => { finishFallback = resolve; });
        }
        return streamed({...outline,canvas_id:'current',revision:7},
            {type:'canvas_document',canvas:{...canvas,id:'current'}});
    });
    const stale = h.opening.open({canvasId});
    await new Promise(setImmediate);
    assert.equal(typeof finishFallback,'function');
    const current = h.opening.open({canvasId:'current'});
    assert.equal((await current).id,'current');
    assert.equal(fallbackSignal?.aborted,true);
    finishFallback(complete());
    await assert.rejects(stale,{name:'AbortError'});
    assert.equal(h.elements.world.children.length,1);
    assert.equal(h.warnings.length,1);
});

test('leaving during a pending stream cancels it without a fallback fetch', async () => {
    let resolve;
    const h = harness(() => new Promise(finish => { resolve = finish; }));
    const pending = h.opening.open({canvasId});
    h.events.pagehide?.();
    resolve(failed(503));
    await assert.rejects(pending,{name:'AbortError'});
    assert.deepEqual(h.requests,[openPath]);
    assert.equal(h.warnings.length,0);
});

for(const framed of [false,true]){
    for(const failure of [false,true]){
        test(`${failure ? 'failed' : 'normal'} return in the ${framed ? 'iframe' : 'top-level page'} keeps the project`, () => {
            const h = harness(() => assert.fail('unexpected fetch'),{framed});
            const project = failure ? 'source project' : 'current project';
            let saved = 0;
            Object.assign(h.context, {
                CANVAS_LIST_PROJECT_KEY:'canvasListCurrentProjectId',
                sourceProjectId:'source project', canvas:{project},
                savePromptDraftForCurrent:() => ++saved,
            });
            const start = host.indexOf('function rememberCanvasListProject(');
            const end = host.indexOf('function promptPlainText(');
            const back = host.slice(host.indexOf('function backToCanvasList('),end);
            vm.runInContext(start === -1 ? back : host.slice(start,end),h.context);
            if(failure) h.elements.canvasOpeningBack.handlers.click();
            else h.context.backToCanvasList();
            assert.equal(saved,failure ? 0 : 1);
            assert.equal(h.local.get('canvasListCurrentProjectId'),project);
            if(framed){
                assert.match(h.context.location.href,new RegExp(`^/static/canvas-list.html\\?project=${encodeURIComponent(project)}(?:&|$)`));
                assert.equal(h.session.get('studio_canvas_route'),'stale-editor');
            } else {
                assert.equal(h.context.location.href,'/');
                assert.equal(h.session.has('studio_canvas_route'),false);
                assert.equal(h.session.get('studio_active_page'),'canvas');
            }
        });
    }
}

function startupHarness(){
    const h = harness(() => assert.fail('unexpected fetch'));
    const definitions = new Map();
    const failures = [];
    let initialized = 0;
    Object.assign(h.context,{
        smartCanvasNodeReviewMode:true, loadSmartCanvasNodeReview:() => ++initialized,
        customElements:{
            get:tag => definitions.get(tag)?.defined,
            whenDefined:tag => new Promise(resolve => definitions.set(tag,{resolve})),
        },
    });
    h.context.SmartCanvasModules.canvasOpening = {prepare(){},ready(){},fail:error => failures.push(error)};
    const start = host.lastIndexOf('\nfunction waitForSmartCanvasUi(');
    vm.runInContext(host.slice(start === -1 ? host.indexOf('window.onload = async') : start),h.context);
    return {...h,failures,initialized:() => initialized,
        define(tag){ const definition = definitions.get(tag); definition?.resolve(); },
        fire(delay){
            const [id,timer] = [...h.timers].find(([,item]) => item.delay === delay) || [];
            assert.ok(timer,`expected a ${delay}ms timer`);
            h.timers.delete(id);
            timer.callback();
        }};
}

test('startup waits for late tags and a renderer registered afterwards', async () => {
    const h = startupHarness();
    const loaded = h.context.onload();
    h.define('ic-menu');
    h.define('ic-canvas-node');
    await new Promise(setImmediate);
    assert.equal(h.initialized(),0);
    assert.deepEqual(h.failures,[]);
    h.define('ic-skeleton');
    await new Promise(setImmediate);
    assert.equal(h.initialized(),0);
    h.context.InfiniteCanvasUiNodeComponents = {render(){}};
    h.fire(50);
    await loaded;
    assert.equal(h.initialized(),1);
    assert.deepEqual(h.failures,[]);
    assert.equal(h.timers.size,0);
});

for(const allDefined of [false,true]){
    test(`startup times out while waiting for ${allDefined ? 'the renderer' : 'a tag'}`, async () => {
        const h = startupHarness();
        const loaded = h.context.onload();
        h.define('ic-menu');
        h.define('ic-canvas-node');
        if(allDefined) h.define('ic-skeleton');
        await new Promise(setImmediate);
        h.fire(10000);
        await loaded;
        assert.match(h.failures[0]?.message,/UI modules/);
        h.context.InfiniteCanvasUiNodeComponents = {render(){}};
        if(!allDefined) h.define('ic-skeleton');
        await new Promise(setImmediate);
        assert.equal(h.initialized(),0);
        assert.equal(h.failures.length,1);
        assert.equal(h.timers.size,0);
    });
}
