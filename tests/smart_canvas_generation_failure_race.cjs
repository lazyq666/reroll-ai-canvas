const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {test} = require('node:test');

async function settleImage({publish, onSave, onResponse, outputs, images=[]} = {}) {
    const target = {id:'repair', type:'smart-image', generationOperationId:'op', images, pending:1};
    const alerts = [], logs = [], requests = [];
    const modules = {
        generationSettings:{}, canvasMutation:{},
        canvasPersistence:{schedule(){}, async save(){
            if(onSave) sandbox.nodes = onSave(sandbox.nodes[0]);
        }},
    };
    const sandbox = {
        window:{SmartCanvasModules:modules}, nodes:[target],
        isSmartImageNode:node=>node.type==='smart-image', mediaNodeDefaultScale:()=>1,
        stripImageGenerationMeta:item=>item, copyMediaSizeFields:(_,item)=>item,
        nowMs:()=>2000, render(){}, tr:key=>key, trf:key=>key,
        toast:(message, options)=>alerts.push({message, ...options}),
        addSmartGenerationLog:log=>{ logs.push(log); return {id:'log'}; },
        setTimeout(resolve){
            // The server publishes a new canvas snapshot between two status checks.
            if(publish) sandbox.nodes = publish(sandbox.nodes[0]);
            resolve();
        },
        fetch:async url=>{
            requests.push(url);
            if(onResponse) sandbox.nodes = onResponse(sandbox.nodes[0]);
            if(outputs) return {ok:true, json:async()=>({
                id:'run-repair',status:'succeeded',result:{image_items:outputs}
            })};
            return {ok:true, json:async()=>({
                id:'run-repair',status:'failed',status_code:400,provider_id:'gemini',error:'Bad Request',
                diagnostics:{generation_run_id:'run-repair',http_status:400,tasks:[]},
            })};
        },
    };
    vm.createContext(sandbox);
    const host = fs.readFileSync(path.join(__dirname,'../static/js/smart-canvas.js'),'utf8');
    vm.runInContext(host.slice(host.indexOf('function resultMediaUrls('),host.indexOf('function mediaKindForUrls(')),sandbox);
    for(const name of ['generation-pending','generation-output','generation-failure-feedback','generation-recovery']){
        vm.runInContext(fs.readFileSync(path.join(__dirname,'../static/js/smart-canvas',name+'.js'),'utf8'), sandbox);
    }
    const result = await modules.generationRecovery.settle({
        node:target, submission:{state:'pending',kind:'image',tasks:[{taskId:'run-repair',kind:'image'}]},
        logContext:{run:{generationRunId:'client-run',nodeId:'source',kind:'image'}},
    }).catch(error=>{ if(!error.smartGenerationLogged) throw error; return {logged:true}; });
    return {node:sandbox.nodes[0],alerts,logs,requests,result};
}

test('a repair published during polling still returns its image once for the success log', async()=>{
    const output = {url:'ready.png',kind:'image',local_repair:{version:3}};
    for(const keepPending of [false,true]){
        const {node,alerts,requests,result} = await settleImage({
            outputs:[output],
            onResponse:node=>[{
                ...node, images:[{...output,outputId:'published',name:'repair.png'}],
                ...(keepPending ? {} : {pending:0,pendingTasks:[]})
            }],
        });
        assert.deepEqual(requests,['/api/canvas-image-tasks/run-repair']);
        assert.deepEqual(alerts,[]);
        assert.equal(result.state,'completed');
        assert.deepEqual(Array.from(result.urls,item=>item.url),['ready.png']);
        assert.equal(result.urls[0].outputId,'published');
        assert.equal(node.images.length,1);
        assert.equal(node.images[0].name,'repair.png');
        assert.equal(node.pending,0);
        assert.equal(node.pendingTasks?.length || 0,0);
    }
});

test('a repair completed during the save is read from the live snapshot of that operation', async()=>{
    const {result,requests} = await settleImage({
        onSave:node=>[{...node,images:[{url:'saved.png',kind:'image'}],pending:0,pendingTasks:[]}],
    });
    assert.deepEqual(requests,[]);
    assert.deepEqual(Array.from(result.urls,item=>item.url),['saved.png']);
    assert.equal(result.state,'completed');
});

test('a previous image cannot stand in for a missing result or a replaced task', async()=>{
    const previous = {url:'previous.png',kind:'image'};
    for(const outputs of [[],[previous]]){
        const {result} = await settleImage({images:[previous],outputs});
        assert.equal(result.urls.length,0);
        assert.equal(result.deferred,false);
    }
    for(const replace of [node=>({...node}),node=>node]){
        const {result,node} = await settleImage({
            outputs:[{url:'old-run.png',kind:'image'}],
            onResponse:node=>[Object.assign(replace(node),{generationOperationId:'other',images:[previous]})],
        });
        assert.equal(result.deferred,true);
        assert.equal(result.urls.length,0);
        assert.equal(node.images[0].url,previous.url);
    }
});

test('a failed repair still shows one persistent alert when the server clears pending tasks first', async()=>{
    const {alerts,node,requests} = await settleImage({
        publish:node=>[{...node,pending:0,running:false,pendingTasks:undefined}],
    });
    assert.equal(alerts.length,1,'expected one failure alert after realtime publication');
    assert.equal(alerts[0].persistent,true);
    assert.equal(alerts[0].detailRunId,'run-repair');
    assert.deepEqual(requests,['/api/canvas-image-tasks/run-repair']);
    assert.equal(node.generationRunFeedback?.failedCount,1);
    assert.equal(node.generationRunFeedback.reasonCategories[0],'invalid_parameter');
    assert.equal(node.pending,0);
});

test('a terminal update during the submission save still resolves the accepted task', async()=>{
    const {alerts,node,requests} = await settleImage({
        onSave:node=>{ delete node.pendingTasks; node.pending=0; return [node]; },
    });
    assert.equal(alerts.length,1);
    assert.equal(node.generationRunFeedback.failedCount,1);
    assert.deepEqual(requests,['/api/canvas-image-tasks/run-repair']);
});

test('replacing a run in place during the save cannot attach the old poller to the new run', async()=>{
    const {alerts,logs,node,requests} = await settleImage({
        onSave:node=>[Object.assign(node,{generationOperationId:'next',pendingTasks:[{taskId:'new-task'}]})],
    });
    assert.deepEqual(requests,[]);
    assert.deepEqual(alerts,[]);
    assert.deepEqual(logs,[]);
    assert.equal(node.pendingTasks[0].taskId,'new-task');
});

test('a success arriving during the status request suppresses a stale failure', async()=>{
    const {alerts,logs,node} = await settleImage({
        onResponse:node=>[{...node,pending:0,pendingTasks:[],images:[{url:'ready.png'}]}],
    });
    assert.deepEqual(alerts,[]);
    assert.deepEqual(logs,[]);
    assert.equal(node.images[0].url,'ready.png');
    assert.equal(node.generationRunFeedback,undefined);
});

test('a replacement while the response is in flight cannot inherit the older failure', async()=>{
    const {alerts,logs,node} = await settleImage({
        onResponse:node=>[{...node,generationOperationId:'new-op',pendingTasks:[{taskId:'next'}]}],
    });
    assert.deepEqual(alerts,[]);
    assert.deepEqual(logs,[]);
    assert.equal(node.generationRunFeedback,undefined);
    assert.equal(node.pendingTasks[0].taskId,'next');
});

test('a failed repair reported by polling first links to its actual run and output', async()=>{
    const {alerts,logs,node} = await settleImage();
    assert.equal(alerts.length,1);
    assert.equal(logs.length,1);
    assert.equal(logs[0].run.generationRunId,'run-repair');
    assert.equal(logs[0].run.nodeId,'repair');
    assert.equal(node.generationRunId,'run-repair');
    assert.equal(alerts[0].detailRunId,'run-repair');
});

test('a deleted, replaced, or already successful target receives no late failure', async()=>{
    for(const publish of [
        ()=>[],
        node=>[{...node,generationOperationId:'replacement',pendingTasks:[]}],
        node=>[{...node,images:[{url:'done.png'}],pending:0,pendingTasks:[]}],
    ]){
        const {alerts,logs,requests} = await settleImage({publish});
        assert.deepEqual(alerts,[]);
        assert.deepEqual(logs,[]);
        assert.deepEqual(requests,[]);
    }
});
