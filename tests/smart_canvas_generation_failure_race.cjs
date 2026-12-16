const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {test} = require('node:test');

async function settleImage({publish, onSave, onResponse} = {}) {
    const target = {id:'repair', type:'smart-image', generationOperationId:'op', images:[], pending:1};
    const alerts = [], logs = [], requests = [];
    const modules = {
        generationSettings:{}, generationOutput:{},
        canvasPersistence:{schedule(){}, async save(){
            if(onSave) sandbox.nodes = onSave(sandbox.nodes[0]);
        }},
    };
    const sandbox = {
        window:{SmartCanvasModules:modules}, nodes:[target],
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
            return {ok:true, json:async()=>({
                id:'run-repair',status:'failed',status_code:400,provider_id:'gemini',error:'Bad Request',
                diagnostics:{generation_run_id:'run-repair',http_status:400,tasks:[]},
            })};
        },
    };
    vm.createContext(sandbox);
    for(const name of ['generation-pending','generation-failure-feedback','generation-recovery']){
        vm.runInContext(fs.readFileSync(path.join(__dirname,'../static/js/smart-canvas',name+'.js'),'utf8'), sandbox);
    }
    const result = await modules.generationRecovery.settle({
        node:target, submission:{state:'pending',kind:'image',tasks:[{taskId:'run-repair',kind:'image'}]},
        logContext:{run:{generationRunId:'client-run',nodeId:'source',kind:'image'}},
    }).catch(error=>{ if(!error.smartGenerationLogged) throw error; return {logged:true}; });
    return {node:sandbox.nodes[0],alerts,logs,requests,result};
}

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
