const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const clone = value => JSON.parse(JSON.stringify(value));
const source = (id,x=0,y=0) => ({id,type:'smart-image',x,y,w:100,h:100,images:[{url:`${id}.png`} ]});
function load(context,name){
    vm.runInContext(fs.readFileSync(path.join(__dirname,'../static/js/smart-canvas',name+'.js'),'utf8'),context);
}
function context(nodes){
    const events = [];
    const sandbox = {
        nodes:clone(nodes),canvas:{title:'Canvas',connections:[],settings:{}},
        selectedId:'',selectedIds:nodes.map(node=>node.id),selectedImage:{nodeId:'',index:-1},
        activeComposerSubject:null,lastComposerNodeId:'',canvasDefaultSmartSettings:{},initialSmartSettings:{},
        SmartCanvasModules:{canvasPersistence:{schedule:()=>events.push('schedule'),save:()=>events.push('save')}},
        document:{activeElement:null,addEventListener:()=>{},getElementById:()=>null},
        addEventListener:()=>{},localStorage:{getItem:()=>null,setItem:()=>{},removeItem:()=>{}},
        setTimeout:()=>1,clearTimeout:()=>{},setInterval:()=>1,clearInterval:()=>{},
        canvasId:'test',smartClientId:'test-client',selectionState:null,
        render:()=>events.push('render'),toast:()=>{},tr:key=>key,
        nodeRect:node=>({x:node.x||0,y:node.y||0,width:node.w||100,height:node.h||100}),
        isSmartImageNode:node=>node.type==='smart-image',isEditableTarget:()=>false,
        savePromptDraftForCurrent:()=>{},stripImageGenerationMeta:clone,mediaItemForStorage:clone,
        settingsForStorage:value=>clone(value||{}),normalizeLegacySmartNode:clone,cloneSmartSettings:clone,
        events
    };
    sandbox.canvas.nodes=sandbox.nodes;
    sandbox.window=sandbox;
    vm.createContext(sandbox);
    return sandbox;
}
function mutation(nodes){
    const sandbox=context(nodes);
    for(const name of ['node-geometry','node-placement','canvas-mutation']) load(sandbox,name);
    return sandbox;
}
const geometry=require('../static/js/smart-canvas/node-geometry.js');
const placement=require('../static/js/smart-canvas/node-placement.js');
const arrange=require('../static/js/smart-canvas/selection-arrangement.js');
function plan(nodes,drafts,intent){return placement.plan({snapshot:{nodes},drafts,intent});}
const downstream={anchor:{kind:'source',sourceNodeIds:['p']},relation:'downstream',arrangement:'single'};
function projection(s){
    s.SmartCanvasModules.smartContainer={reconcileFrames:()=>{
        for(const frame of geometry.frameMembership(s.nodes)) s.nodes.find(n=>n.id===frame.id).items=frame.items;
    }};
}
test('G is 4rem at the 16px canvas baseline with one shared code authority',()=>{
    assert.equal(geometry.nodeGap,require('../static/js/smart-canvas/layout-constants.json').nodeGap);
    assert.equal(geometry.nodeGap,4 * 16);
    require('node:child_process').execFileSync('python3',['scripts/sync_smart_canvas_layout_constants.py','--check']);
});
test('explicit center and both port attachments preserve fractional occupied points, even upstream',()=>{
    const obstacle=source('obstacle',-400,-100), before=clone(obstacle);
    for(const [attachment,expected] of [['center',[-450.25,-125.5]],['left-middle',[-400.25,-125.5]],['right-middle',[-500.25,-125.5]]]){
        const result=plan([obstacle],[{...source('new'),h:50}],{...downstream,
            anchor:{kind:'point',x:-400.25,y:-100.5,attachment}});
        assert.equal(result.ok,true);
        assert.deepEqual([result.placements[0].x,result.placements[0].y],expected);
    }
    assert.deepEqual(obstacle,before);
});
test('viewport improves visibility within exactly one G; direction and source snapshot remain fixed',()=>{
    const p=source('p',0,450), draft=source('new');
    const intent={...downstream,viewport:{x:0,y:0,width:600,height:500}};
    let result=plan([p],[draft],intent);
    assert.deepEqual([result.placements[0].x,result.placements[0].y],[164,400]);
    p.y=550;
    result=plan([p],[draft],intent);
    assert.deepEqual([result.placements[0].x,result.placements[0].y],[164,486]);
    assert.equal(Math.hypot(result.placements[0].x-164,result.placements[0].y-550),64);
    // A viewport to the left cannot override downstream direction.
    result=plan([p],[draft],{...intent,viewport:{x:-1000,y:0,width:800,height:500}});
    assert.ok(result.placements[0].x>=164);
});
test('explicit comparison directions extend the row or column without jumping above the source',()=>{
    const nodes = [source('a',-400,-100),source('b',0,50),source('first',164,50)];
    const intent = {...downstream,anchor:{kind:'source',sourceNodeId:'b'}};
    assert.deepEqual(plan(nodes,[source('next')],{...intent,collisionDirection:'right'}).placements,
        [{id:'next',x:328,y:50}]);
    assert.deepEqual(plan(nodes,[source('next')],{...intent,collisionDirection:'down'}).placements,
        [{id:'next',x:164,y:214}]);
});
test('an explicit batch direction keeps the entire batch on one axis past occupied slots',()=>{
    const nodes = [source('p',0,100),source('blocker',164,100)];
    const drafts = [source('one'),source('two'),source('three')];
    const viewport = {x:0,y:0,width:455,height:370};
    const right = plan(nodes,drafts,{...downstream,arrangement:'horizontal-batch',collisionDirection:'right',viewport});
    const down = plan(nodes,drafts,{...downstream,arrangement:'vertical-batch',collisionDirection:'down',viewport});
    assert.deepEqual(right.placements.map(({x,y})=>[x,y]),[[328,100],[492,100],[656,100]]);
    assert.deepEqual(down.placements.map(({x,y})=>[x,y]),[[164,264],[164,428],[164,592]]);
});
test('a repeated paste clears the same pointer in its chosen direction and keeps its shape',()=>{
    const originals = [source('one'),source('two',164)];
    const drafts = [source('copy-1'),source('copy-2',164)];
    const intent = {anchor:{kind:'near-point',x:132,y:50},arrangement:'rigid'};
    const right = plan(originals,drafts,{...intent,collisionDirection:'right'});
    const down = plan(originals,drafts,{...intent,collisionDirection:'down'});
    assert.deepEqual(right.placements.map(({x,y})=>[x,y]),[[328,0],[492,0]]);
    assert.deepEqual(down.placements.map(({x,y})=>[x,y]),[[0,164],[164,164]]);
});
function columnBatch(nodes, sourceId, batchId, widths) {
    const drafts = widths.map((width,index)=>({
        ...source(`${sourceId}-${batchId}-${index}`),w:width,
        generationBatchId:batchId,generationBatchSourceNodeId:sourceId
    }));
    const result = plan(nodes,drafts,{
        anchor:{kind:'source',sourceNodeId:sourceId},relation:'downstream',
        batchPlacement:'down-right',viewport:{x:0,y:0,width:400,height:300}
    });
    assert.equal(result.ok,true);
    return drafts.map((draft,index)=>({...draft,...result.placements[index]}));
}
test('down-right uses one column per batch and starts the next at the actual right edge',()=>{
    const b = source('b',0,20);
    const upstream = source('a',-600,-400);
    const nodes = [upstream,b];
    const first = columnBatch(nodes,'b','first',[100,180,120,80]);
    assert.deepEqual(first.map(({x,y})=>[x,y]),[[164,20],[164,184],[164,348],[164,512]]);
    const second = columnBatch([...nodes,...first],'b','second',[100,100,100,100]);
    assert.deepEqual(second.map(({x,y})=>[x,y]),[[408,20],[408,184],[408,348],[408,512]]);
    const [third] = columnBatch([...nodes,...first,...second],'b','third',[100]);
    assert.deepEqual([third.x,third.y],[572,20]);
    const singleAfterFour = columnBatch([...nodes,...first],'b','single',[100]);
    assert.deepEqual(singleAfterFour.map(({x,y})=>[x,y]),[[408,20]]);
    const afterSingles = [1,2,3].reduce((created,id)=>[
        ...created,...columnBatch([...nodes,...created],'b','single-'+id,[100])
    ],[]);
    assert.deepEqual(afterSingles.map(({x,y})=>[x,y]),[[164,20],[328,20],[492,20]]);
});
test('down-right clears adjacent source output columns by moving whole columns vertically',()=>{
    const b = source('b',120,0), c = source('c',56,164), d = source('d',0,344);
    const nodes = [b,c,d];
    const first = columnBatch(nodes,'b','joint',[100,100]);
    assert.deepEqual(first.map(({x,y})=>[x,y]),[[284,0],[284,164]]);
    const second = columnBatch([...nodes,...first],'c','joint',[100]);
    assert.deepEqual(second.map(({x,y})=>[x,y]),[[220,328]]);
    const third = columnBatch([...nodes,...first,...second],'d','joint',[100,100]);
    assert.deepEqual(third.map(({x,y})=>[x,y]),[[164,492],[164,656]]);
    const obstruction = {...source('tall',164,60),h:400,
        generationBatchId:'other',generationBatchSourceNodeId:'different-source'};
    const above = columnBatch([source('b',0,100),obstruction],'b','upward',[100,100]);
    assert.deepEqual(above.map(({x,y})=>[x,y]),[[164,-268],[164,-104]]);
});
test('down-right moves a rigid paste to the right and preserves fractional offsets',()=>{
    const drafts = [source('one',.25,.75),source('two',164.75,35.25)];
    const intent = {anchor:{kind:'near-point',x:0,y:0,attachment:'top-left'},arrangement:'rigid',batchPlacement:'down-right'};
    const snapshot = [];
    for(let batch=0;batch<3;batch++){
        const copies = drafts.map(draft=>({...draft,id:draft.id+'-'+batch}));
        const {placements} = plan(snapshot,copies,intent);
        assert.deepEqual(placements.map(({x,y})=>[x,y]),[[328.5*batch,0],[328.5*batch+164.5,34.5]]);
        snapshot.push(...copies.map((node,index)=>({...node,...placements[index]})));
    }
});
test('without a batch placement option, the same draft collection wraps as before',()=>{
    const nodes = [source('p')];
    const drafts = ['a','b','c','d'].map(id=>source(id));
    const intent = {...downstream,arrangement:'horizontal-batch',viewport:{x:0,y:0,width:500,height:500}};
    assert.deepEqual(plan(nodes,drafts,intent).placements.map(({x,y})=>[x,y]),
        [[164,0],[328,0],[164,164],[328,164]]);
    assert.deepEqual(plan(nodes,drafts,{...intent,batchPlacement:'down-right'}).placements.map(({x,y})=>[x,y]),
        [[164,0],[164,164],[164,328],[164,492]]);
});
test('input order does not alter multi-parent bounds or deterministic placement',()=>{
    const nodes=[source('p',0),source('q',300,50)];
    const intent={...downstream,anchor:{kind:'source',sourceNodeIds:['p','q']}};
    const first=plan(nodes,[source('new')],intent);
    assert.deepEqual(first.placements,[{id:'new',x:464,y:0}]);
    assert.deepEqual(plan(nodes.toReversed(),[source('new')],intent).placements,first.placements);
});
test('previous batches far away do not pull new results away from the parent',()=>{
    for(const layout of ['horizontal','vertical']){
        const old={...source('old',5000,2000),generationBatchId:'old-batch',generationBatchLayout:layout,generationBatchSourceNodeId:'p'};
        const drafts=[source('a'),source('b')].map(n=>({...n,generationBatchId:'new-batch',generationBatchSourceNodeId:'p'}));
        const result=plan([source('p'),old],drafts,{...downstream,arrangement:layout+'-batch'});
        assert.deepEqual(result.placements[0],{id:'a',x:164,y:0});
        assert.equal(layout==='horizontal' ? result.placements[1].x-164-100 : result.placements[1].y-100,64);
        assert.deepEqual([old.x,old.y],[5000,2000]);
    }
});
test('only the direct Frame expands; spatial projection absorbs outsiders without moving or cascading',()=>{
    const parent={id:'parent',type:'smart-frame',x:-100,y:-100,w:700,h:500,items:['frame']};
    const frame={id:'frame',type:'smart-frame',x:0,y:0,w:300,h:250,items:['p']};
    const p=source('p',150,100), outsider=source('outside',450,100);
    const s=mutation([parent,frame,p,outsider]); projection(s);
    const before=clone(s.nodes);
    s.SmartCanvasModules.canvasMutation.createBatch({drafts:[source('new')],intent:downstream,options:{render:false,save:false}});
    assert.deepEqual([s.nodes[0].x,s.nodes[0].y,s.nodes[0].w,s.nodes[0].h],[-100,-100,700,500]);
    const enlarged=s.nodes.find(n=>n.id==='frame');
    assert.ok(enlarged.w>300 || enlarged.h>250);
    assert.deepEqual(s.nodes.find(n=>n.id==='outside'),outsider);
    assert.equal(s.SmartCanvasModules.canvasMutation.history({action:'undo'}),true);
    assert.deepEqual(clone(s.nodes),before);
});
test('equal Frame areas use stable IDs; cross-direct-frame sources do not inherit their ancestor',()=>{
    const frames=['z','a'].map(id=>({id,type:'smart-frame',x:0,y:0,w:400,h:400,items:[]}));
    assert.deepEqual(geometry.frameMembership([...frames,source('p',100,100)]).find(f=>f.id==='a').items,['p']);
    assert.deepEqual(geometry.frameMembership([...frames.toReversed(),source('p',100,100)]).find(f=>f.id==='a').items,['p']);
    const nodes=[{id:'outer',type:'smart-frame',x:-100,y:-100,w:1000,h:1000,items:['a','b']},
        {...frames[1],items:['p']},{...frames[0],id:'b',x:500,items:['q']},source('p'),source('q',500)];
    const result=plan(nodes,[source('new')],{...downstream,anchor:{kind:'source',sourceNodeIds:['p','q']}});
    assert.deepEqual(result.frameUpdates,[]);
});
test('group children are projected to owners for sources and do not enlarge rigid copy bounds',()=>{
    const group={...source('group',100,100),type:'smart-group',items:['child']};
    const child=source('child',-2000,-2000);
    const result=plan([group,child],[source('new')],{...downstream,anchor:{kind:'source',sourceNodeIds:['child']}});
    assert.deepEqual(result.placements,[{id:'new',x:264,y:100}]);
    const copied=plan([],[group,child],{anchor:{kind:'point',x:300,y:300},arrangement:'rigid'});
    assert.deepEqual(copied.bounds,{x:250,y:250,width:100,height:100});
    const byId=new Map(copied.placements.map(n=>[n.id,n]));
    assert.equal(byId.get('child').x-byId.get('group').x,-2100);
});
test('arranging preserves its anchor and allows an outsider to occupy a new slot',()=>{
    const nodes=[source('a',20,30),source('b',1000,30),source('outside',184,30)];
    const result=arrange.plan({nodes,selectedIds:['a','b'],mode:'horizontal'});
    assert.deepEqual(result.placements.map(n=>[n.id,n.x,n.y]),[['a',20,30],['b',184,30]]);
    assert.equal(nodes[2].x,184);
});
test('serialized exact intent survives rebuilding pending changes after reload',()=>{
    const s=context([]); load(s,'node-geometry');load(s,'node-placement');load(s,'canvas-persistence');
    s.before={nodes:[source('occupied',50,50)],connections:[]};
    s.pending={node_creates:[{node:source('new',50,50),placement:{mode:'exact',gap:64,collectionId:'new'}}]};
    const result=vm.runInContext(`(()=>{
        const after=canvasPersistenceApplyChanges(before,pending);
        const changes=canvasPersistenceDiff(before,after);
        canvasPersistenceReplanCreatedNodes(changes,before);
        return changes;
    })()`,s);
    assert.equal(result.node_creates[0].placement.mode,'exact');
    assert.deepEqual([result.node_creates[0].node.x,result.node_creates[0].node.y],[50,50]);
});
test('concurrent retry keeps exact coordinates, unions Frame expansions and recomputes membership once',()=>{
    const s=context([]); load(s,'node-geometry');load(s,'node-placement');load(s,'canvas-persistence');
    s.before={nodes:[{id:'frame',type:'smart-frame',x:-200,y:0,w:500,h:500,items:[]},source('outside',200,100)],connections:[]};
    s.pending={node_creates:[{node:source('new',300,100),placement:{mode:'exact',gap:64,intent:{frameId:'frame'}}}],
        node_updates:[{id:'frame',path:['x'],value:0},{id:'frame',path:['w'],value:450}]};
    const result=vm.runInContext(`(()=>{
        canvasPersistenceReplanCreatedNodes(pending,before);
        return canvasPersistenceApplyChanges(before,pending);
    })()`,s);
    const frame=result.nodes[0];
    assert.deepEqual([frame.x,frame.w],[-200,650]);
    assert.deepEqual(clone(frame.items),['outside','new']);
    assert.deepEqual([result.nodes.at(-1).x,result.nodes.at(-1).y],[300,100]);
});
test('automatic retry uses frozen viewport and keeps a reused seed fixed',()=>{
    const s=context([]); load(s,'node-geometry');load(s,'node-placement');load(s,'canvas-persistence');
    s.before={nodes:[source('p',0,450),source('seed',800,800),source('winner',164,400)],connections:[]};
    s.pending={node_creates:[{node:source('new',164,400),placement:{mode:'auto',gap:64,collectionId:'new',
        intent:{...downstream,viewport:{x:0,y:0,width:600,height:500},frameId:''}}}],connection_adds:[{from:'p',to:'new',kind:'input'}]};
    s.SmartCanvasModules.viewportSelection={viewport:{bounds:()=>({x:2000,y:2000,width:600,height:500})}};
    const result=vm.runInContext(`(()=>{
        canvasPersistenceReplanCreatedNodes(pending,before);
        return canvasPersistenceApplyChanges(before,pending);
    })()`,s);
    const seed=result.nodes.find(n=>n.id==='seed'),n=result.nodes.find(n=>n.id==='new');
    assert.deepEqual([seed.x,seed.y],[800,800]);
    assert.ok(n.x>=164 && n.y<550);
    assert.equal(s.pending.node_creates[0].placement.intent.viewport.x,0);
});
test('a conflict retry keeps two pending columns in their original batch order',()=>{
    const s=mutation([source('p')]);
    const api=s.SmartCanvasModules.canvasMutation;
    const intent={anchor:{kind:'source',sourceNodeId:'p'},relation:'downstream',arrangement:'vertical-batch'};
    api.createBatch({drafts:[source('a'),source('b')],intent});
    api.createBatch({drafts:[source('c'),source('d')],intent});
    s.before={nodes:[source('p'),source('competing',164,0)],connections:[]};
    s.pending={node_creates:s.nodes.slice(1).map(node=>({
        node,placement:api.placementIntent({nodeId:node.id})
    }))};
    load(s,'canvas-persistence');
    const result=vm.runInContext(`(()=>{
        canvasPersistenceReplanCreatedNodes(pending,before);
        return canvasPersistenceApplyChanges(before,pending);
    })()`,s);
    assert.deepEqual(clone(result.nodes.slice(2).map(({x,y})=>[x,y])),
        [[164,164],[164,328],[328,0],[328,164]]);
    assert.deepEqual(clone(result.nodes.slice(0,2)),s.before.nodes);
});
test('generation reserves every slot beside the authoring Node without converting it into a result',()=>{
    const s=mutation([source('p'),source('q',300),{...source('seed',900,700),images:[],referenceGenerationKind:'image'}]);
    s.canvas.connections=[{from:'p',to:'seed',kind:'input'},{from:'q',to:'seed',kind:'input'}];
    Object.assign(s,{pendingBoxSize:()=>({w:100,h:100}),MEDIA_NODE_DEFAULT_SCALE:2,nowMs:()=>100,
        attachRunMeta:()=>{},uid:(()=>{let i=0;return p=>p+'-'+(++i);})()});
    s.SmartCanvasModules.generationPending={};
    load(s,'generation-output');
    const seed=s.nodes.find(n=>n.id==='seed');
    const before=clone(seed);
    const outputs=s.SmartCanvasModules.generationOutput.createPendingBatch({
        sourceNode:seed,expectedCount:3,inheritSourceConnections:true
    });
    assert.deepEqual(clone(seed),before);
    assert.deepEqual(clone(outputs.map(({x,y})=>[x,y])),[[1064,700],[1064,864],[1064,1028]]);
    for(const output of outputs){
        assert.equal(s.SmartCanvasModules.canvasMutation.placementIntent({nodeId:output.id}).intent.anchor.sourceNodeId,'seed');
        assert.deepEqual(s.canvas.connections.filter(edge=>edge.to===output.id).map(edge=>edge.from),['p','q']);
    }
});
test('invalid batch endpoints and invalid explicit anchors leave the canvas and Undo untouched',()=>{
    const s=mutation([source('p')]), api=s.SmartCanvasModules.canvasMutation;
    const before=clone(s.nodes);
    assert.throws(()=>api.createBatch({drafts:[source('a')],intent:downstream,connections:[{fromId:'missing',toId:'a'}]}));
    assert.deepEqual(clone(s.nodes),before);
    assert.equal(api.history({action:'undo'}),false);
    const invalid=plan([],[source('new')],{anchor:{kind:'point',x:Infinity,y:1}});
    assert.equal(invalid.ok,false);
});
test('a failed initial multi-result placement leaves the source unchanged',()=>{
    const s=mutation([{...source('seed'),images:[],referenceGenerationKind:'image'}]);
    Object.assign(s,{pendingBoxSize:()=>({w:100,h:100}),MEDIA_NODE_DEFAULT_SCALE:2,nowMs:()=>100,attachRunMeta:()=>{},uid:p=>p+'-id'});
    s.SmartCanvasModules.generationPending={};load(s,'generation-output');
    const seed=s.nodes[0],before=clone(seed);
    s.SmartCanvasModules.nodePlacement={plan:()=>({ok:false})};
    assert.throws(()=>s.SmartCanvasModules.generationOutput.createPendingBatch({sourceNode:seed,expectedCount:2}));
    assert.deepEqual(clone(seed),before);
    assert.equal(s.nodes.length,1);
});
test('duplicate uses its original as an automatic source, retaining center alignment as a preference',()=>{
    const s=mutation([source('far',4000,4000)]);
    s.uid=()=> 'copy';s.clearSmartNodeTransientRunState=()=>{};s.clearDetachedRunInputRefs=()=>{};s.demoteHistoryGroupNode=()=>{};s.isHistoryGroupNode=()=>false;
    s.SmartCanvasModules.viewportSelection={viewport:{center:()=>({x:500,y:500})}};
    const result=s.SmartCanvasModules.canvasMutation.duplicate({nodeIds:['far'],mode:'offset'});
    assert.deepEqual([result.nodes[0].x,result.nodes[0].y],[4164,4000]);
    assert.equal(s.SmartCanvasModules.canvasMutation.placementIntent({nodeId:'copy'}).mode,'auto');
});
test('losing the source during a placement retry cancels the pending graph and finishes resync',()=>{
    const s=context([source('p'),source('new',164)]);
    s.canvas.connections=[{from:'p',to:'new',kind:'input'}];
    for(const name of ['node-geometry','node-placement','canvas-persistence'])load(s,name);
    s.SmartCanvasModules.canvasMutation={placementIntent:()=>({mode:'auto',gap:64,intent:downstream}),history:()=>{}};
    vm.runInContext(`
        canvasPersistenceConfirmedDocument={nodes:[nodes[0]],connections:[]};
        canvasPersistencePlacementRetryPending=true;
        canvasPersistencePendingSave=true;
        canvasPersistenceSetStatus=()=>{};
        canvasPersistenceGenerationRun=()=>({resume:()=>{}});
        canvasPersistenceSmartMatting=()=>({resume:()=>{}});
        canvasPersistenceReconcileTerminalGenerationState=()=>{};
        canvasPersistenceAssignDocument=value=>{canvas=value;nodes=value.nodes;};
        canvasPersistenceApplySnapshot({revision:2,canvas:{nodes:[],connections:[]}});
    `,s);
    assert.equal(s.nodes.length,0);
    assert.equal(vm.runInContext('canvasPersistencePlacementRetryPending',s),false);
    assert.equal(vm.runInContext('canvasPersistencePendingSave',s),false);
});

test('duplicate goes right and generated results shift vertically while both stay anchored to the source',()=>{
    for(const scenario of [
        {nodes:[source('p',10,20)],viewport:null,duplicate:[174,20],result:[174,20]},
        {nodes:[source('p',10,20),source('occupied',174,20)],viewport:null,duplicate:[338,20],result:[174,184]},
        {nodes:[source('p',10,450)],viewport:{x:0,y:0,width:800,height:500},duplicate:[174,450],result:[174,450]},
        {nodes:[source('p',10,450),source('occupied',174,400)],viewport:{x:0,y:0,width:800,height:500},duplicate:[338,450],result:[174,564]}
    ]){
        const s=mutation(scenario.nodes);
        s.uid=()=> 'copy';s.clearSmartNodeTransientRunState=()=>{};s.clearDetachedRunInputRefs=()=>{};s.demoteHistoryGroupNode=()=>{};s.isHistoryGroupNode=()=>false;
        s.SmartCanvasModules.viewportSelection={viewport:{bounds:()=>scenario.viewport}};
        const copy=s.SmartCanvasModules.canvasMutation.duplicate({nodeIds:['p']}).nodes[0];
        const metadata=clone(s.SmartCanvasModules.canvasMutation.placementIntent({nodeId:'copy'}));
        assert.equal(metadata.mode,'auto');
        assert.deepEqual(metadata.intent.anchor,{kind:'source',sourceNodeIds:['p']});
        const generated=plan(scenario.nodes,[source('result')],{
            ...downstream,batchPlacement:'down-right',viewport:scenario.viewport
        });
        assert.deepEqual([copy.x,copy.y],scenario.duplicate);
        assert.deepEqual([generated.placements[0].x,generated.placements[0].y],scenario.result);
        if(scenario.nodes[1])assert.ok(copy.x!==scenario.nodes[1].x || copy.y!==scenario.nodes[1].y);
    }
});
test('relative source center alignment is an initial preference for unequal heights',()=>{
    const result=plan([source('p',10,20)],[{...source('copy'),h:40}],{
        ...downstream,alignment:'center',arrangement:'rigid'});
    assert.deepEqual(result.placements,[{id:'copy',x:174,y:50}]);
});
test('multi-selection duplication moves the rigid collection beside the whole original bounds',()=>{
    const result=plan([source('a',10,20),source('b',50,60)],
        [source('a-copy',10,20),source('b-copy',50,60)],{
            alignment:'center',anchor:{kind:'source',sourceNodeIds:['a','b']},arrangement:'rigid'});
    assert.deepEqual(result.placements,[{id:'a-copy',x:214,y:20},{id:'b-copy',x:254,y:60}]);
});
test('duplicate expands the original direct Frame even when its destination starts outside it',()=>{
    const result=plan([source('p',100,100),{id:'f',type:'smart-frame',x:50,y:50,w:200,h:200,items:['p']}],
        [source('copy')],{alignment:'center',anchor:{kind:'source',sourceNodeIds:['p']},arrangement:'rigid'});
    assert.deepEqual(result.placements,[{id:'copy',x:264,y:100}]);
    assert.equal(result.frameId,'f');
    assert.equal(result.frameUpdates[0].w,338);
});

test('duplicate retries around a concurrent result using the original source, not inherited inputs',()=>{
    const s=mutation([source('q',-300,0),source('p',0,0)]);
    s.canvas.connections=[{from:'q',to:'p',kind:'input'}];s.nodes[1].inputNodeIds=['q'];
    s.uid=()=> 'copy';s.clearSmartNodeTransientRunState=()=>{};s.clearDetachedRunInputRefs=()=>{};s.demoteHistoryGroupNode=()=>{};s.isHistoryGroupNode=()=>false;
    const copy=s.SmartCanvasModules.canvasMutation.duplicate({nodeIds:['p'],preserveConnections:true}).nodes[0];
    const metadata=clone(s.SmartCanvasModules.canvasMutation.placementIntent({nodeId:'copy'}));
    assert.deepEqual(metadata.intent.anchor.sourceNodeIds,['p']);
    assert.deepEqual(clone(copy.inputNodeIds),['q']);
    load(s,'canvas-persistence');
    s.before={nodes:[source('q',-300,0),source('p',0,0),source('winner',copy.x,copy.y)],connections:[]};
    s.pending={node_creates:[{node:clone(copy),placement:metadata}]};
    const result=vm.runInContext(`(()=>{
        canvasPersistenceReplanCreatedNodes(pending,before);
        return canvasPersistenceApplyChanges(before,pending);
    })()`,s);
    const moved=result.nodes.find(n=>n.id==='copy'),winner=result.nodes.find(n=>n.id==='winner');
    assert.ok(moved.x>=164);
    assert.ok(Math.abs(moved.x-winner.x)>=164 || Math.abs(moved.y-winner.y)>=164);
    assert.deepEqual([winner.x,winner.y],[copy.x,copy.y]);
});

test('four generated images stay in their column even in an old document with a small viewport',()=>{
    for(const batchLayout of ['horizontal','vertical',undefined]){
    const s=mutation([{...source('p',0,100),w:300,h:300},
        {...source('seed',364,100),w:400,h:300,images:[],referenceGenerationKind:'image'}]);
    s.canvas.connections=[{from:'p',to:'seed',kind:'input'}];
    if(batchLayout) s.canvas.settings.generationBatchLayout=batchLayout;
    Object.assign(s,{pendingBoxSize:()=>({w:400,h:300}),MEDIA_NODE_DEFAULT_SCALE:2,nowMs:()=>100,
        attachRunMeta:()=>{},uid:(()=>{let i=0;return p=>p+'-'+(++i);})()});
    s.SmartCanvasModules.generationPending={};load(s,'generation-output');
    const seed=s.nodes[1],viewport={x:0,y:0,width:1300,height:800};
    const outputs=s.SmartCanvasModules.generationOutput.createPendingBatch({
        sourceNode:seed,expectedCount:4,placementViewport:viewport
    });
    assert.deepEqual([seed.x,seed.y],[364,100]);
    assert.equal(outputs.length,4);
    assert.deepEqual(clone(outputs.map(n=>[n.x,n.y])),[[828,100],[828,464],[828,828],[828,1192]]);
    assert.equal(s.SmartCanvasModules.canvasMutation.placementIntent({nodeId:outputs[1].id}).intent.batchPlacement,'down-right');
    load(s,'canvas-persistence');
    const saved=vm.runInContext('canvasPersistenceSharedDocument()',s);
    assert.equal(saved.settings.generationBatchLayout,batchLayout);
    assert.equal(Object.hasOwn(saved.settings,'generationBatchLayout'),Boolean(batchLayout));
    assert.deepEqual(clone(saved.nodes.slice(0,2).map(({x,y})=>[x,y])),[[0,100],[364,100]]);
    }
});

test('a partitioned batch avoids an obstacle between sections and continues right of the previous footprint',()=>{
    const intent = {...downstream,batchPlacement:'down-right',arrangement:'partitioned-batch'};
    const original = [source('p'),{...source('obstacle',418,2),w:30,h:70}];
    const makeFrame = (id,x,run) => ({id,type:'smart-frame',batchPartition:true,x,y:0,w:240,h:180,
        generationBatchSourceNodeId:'p',generationBatchId:run});
    const drafts = [makeFrame('first',0,'one'),makeFrame('second',280,'one'),source('output',22,54)];
    const placed = plan(original,drafts,intent);
    assert.equal(placed.ok,true);
    assert.deepEqual(placed.placements.map(({x})=>x),[164,444,186]);
    const top = placed.placements[0].y;
    assert.ok(top >= 136 || top <= -242,'The full span must clear the obstacle, including the space between frames');
    assert.deepEqual(placed.placements.map(({y})=>y-top),[0,0,54]);
    const occupied = drafts.map(draft=>({...draft,...placed.placements.find(({id})=>id===draft.id)}));
    const later = plan([...original,...occupied],[makeFrame('next',0,'two'),makeFrame('last',280,'two')],intent);
    assert.equal(later.placements[0].x,748);
    assert.equal(later.placements[1].x,1028);
});

test('fresh generated batches wrap in either direction',()=>{
    const snapshot=[{...source('p',0,100),w:300,h:300}];
    const drafts=Array.from({length:4},(_,i)=>({...source('new'+i),w:400,h:300}));
    const viewport={x:0,y:0,width:1300,height:800};
    for(const arrangement of ['horizontal-batch','vertical-batch']){
        const result=plan(snapshot,drafts,{...downstream,arrangement,viewport});
        assert.equal(result.ok,true);
        for(const n of result.placements) assert.ok(n.x+400<=1300 && n.y+300<=800);
    }
});
test('the fixed result owns frame expansion and stays fixed during a concurrent retry',()=>{
    const before={nodes:[source('p',-300,100),source('seed',100,100),
        {id:'frame',type:'smart-frame',x:50,y:40,w:180,h:180,items:['seed']}],connections:[]};
    const intent={...downstream,arrangement:'horizontal-batch',fixedNodeId:'seed',viewport:{x:0,y:0,width:600,height:500}};
    const first=plan(before.nodes,[source('new')],intent);
    assert.equal(first.frameId,'frame');
    assert.ok(first.frameUpdates[0].w>180);
    const s=context([]);for(const name of ['node-geometry','node-placement','canvas-persistence'])load(s,name);
    s.before={...before,nodes:[...before.nodes,source('winner',first.placements[0].x,first.placements[0].y)]};
    s.pending={node_creates:[{node:{...source('new'),...first.placements[0]},placement:{mode:'auto',gap:64,
        collectionId:'new',intent:{...intent,frameId:'frame'}}}]};
    const result=vm.runInContext(`(()=>{canvasPersistenceReplanCreatedNodes(pending,before);return canvasPersistenceApplyChanges(before,pending);})()`,s);
    const seed=result.nodes.find(n=>n.id==='seed'),n=result.nodes.find(n=>n.id==='new'),w=result.nodes.find(n=>n.id==='winner');
    assert.deepEqual([seed.x,seed.y],[100,100]);
    assert.ok(Math.abs(n.x-w.x)>=164 || Math.abs(n.y-w.y)>=164);
});

test('fully visible wrapped slots are not displaced by floating-point visibility scores',()=>{
    const sized=(id,x=0,y=0)=>({...source(id,x,y),w:440,h:440});
    const result=plan([{...source('p',0,100),w:300,h:300},sized('seed',364,100)],
        [sized('b'),sized('c'),sized('d')],{...downstream,arrangement:'horizontal-batch',fixedNodeId:'seed',
            viewport:{x:0,y:0,width:1338,height:1144}});
    assert.deepEqual(result.placements.map(n=>[n.x,n.y]),[[868,100],[364,604],[868,604]]);
});

test('new runs open columns at the actual source even when they inherit upstream inputs',()=>{
    const s = mutation([source('a'),source('b',600,200)]);
    s.canvas.connections = [{from:'a',to:'b',kind:'input'}];
    s.canvas.settings.generationBatchLayout = 'horizontal';
    Object.assign(s,{
        pendingBoxSize:()=>({w:100,h:100}),MEDIA_NODE_DEFAULT_SCALE:2,
        nowMs:()=>100,attachRunMeta:()=>{},uid:(()=>{let id=0;return prefix=>prefix+'-'+(++id);})()
    });
    s.SmartCanvasModules.generationPending = {};
    load(s,'generation-output');
    const api = s.SmartCanvasModules.generationOutput;
    const options = {sourceNode:s.nodes[1],inheritSourceConnections:true};
    for(const [index,count] of [1,1,1,4,4,1,8].entries()){
        const outputs = count === 1 ? [api.createPending(options)] : api.createPendingBatch({...options,expectedCount:count});
        assert.deepEqual(clone(outputs.map(({x,y})=>[x,y])),
            Array.from({length:count},(_,row)=>[764+index*164,200+row*164]));
        for(const output of outputs){
            assert.deepEqual(s.canvas.connections.filter(edge=>edge.to===output.id).map(edge=>edge.from),['a']);
        }
    }
});

test('single and batched derivative outputs start beside B and keep their edge from B',()=>{
    for(const count of [1,3]){
        for(const connectSource of [true,false]){
            const s = mutation([source('a'),source('b',600,200)]);
            s.canvas.connections = [{from:'a',to:'b',kind:'input'}];
            Object.assign(s,{
                pendingBoxSize:()=>({w:100,h:100}),MEDIA_NODE_DEFAULT_SCALE:2,
                nowMs:()=>100,attachRunMeta:()=>{},uid:(()=>{let id=0;return prefix=>prefix+'-'+(++id);})()
            });
            s.SmartCanvasModules.generationPending = {};
            load(s,'generation-output');
            const api = s.SmartCanvasModules.generationOutput;
            const options = {sourceNode:s.nodes[1],expectedCount:count,connectSource};
            const outputs = count === 1 ? [api.createPending(options)] : api.createPendingBatch(options);
            assert.deepEqual([outputs[0].x,outputs[0].y],[764,200]);
            for(const output of outputs){
                const incoming = s.canvas.connections.filter(connection=>connection.to===output.id);
                assert.deepEqual(incoming.map(edge=>[edge.from,edge.kind]),[['b',connectSource ? 'input' : 'flow']]);
            }
        }
    }
});

test('processed images link from the selected output, and repair reserves the full composite size',async()=>{
    for(const [processor,count] of [['angle-control',1],['local-repair',1],['local-repair',2]]){
        const s = mutation([source('a'),{...source('b',600,200),generationOutputNode:true}]);
        s.canvas.connections = [{from:'a',to:'b',kind:'input'}];
        const localRepair = processor === 'local-repair'
            ? {width:1600,height:800,crop:{width:480,height:480}}
            : null;
        Object.assign(s,{
            pendingBoxSize:()=>({w:440,h:440}),displayBoxFromNaturalSize:()=>({w:520,h:260}),
            MEDIA_NODE_DEFAULT_SCALE:2,nowMs:()=>100,attachRunMeta:()=>{},
            uid:(()=>{let id=0;return prefix=>prefix+'-'+(++id);})(),
            smartNodeInFlight:()=>false,snapshotRunMeta:()=>({}),escapeHtml:s=>s,
            isApiLikeEngine:()=>true,stripRunInputMeta:clone,smartRunSnapshot:()=>({}),
            syncRunButtonState:()=>{},clearPromptInput:()=>{}
        });
        Object.assign(s.SmartCanvasModules,{
            generationPending:{},promptAuthoring:{},generationProvider:{},smartContainer:{isGroup:()=>false},
            generationSettings:{forRun:()=>({settings:{engine:'api',apiKind:'image'},outputKind:'image',expectedCount:count}),remember:()=>{}}
        });
        s.SmartCanvasModules.canvasPersistence.online = ()=>true;
        load(s,'generation-output');
        load(s,'generation-run');
        vm.runInContext(`submitAndSettleGenerationProvider=async()=>({deferred:true});
            submitAndSettleGenerationProviderBatch=async()=>({deferred:true});`,s);
        await s.SmartCanvasModules.generationRun.processor({
            nodeId:'b',input:{url:'patch.png'},width:480,height:480,prompt:'Update the image',
            processorKind:processor,localRepair
        });
        const outputs = s.nodes.slice(2);
        assert.equal(outputs.length,count);
        for(const output of outputs){
            assert.deepEqual(s.canvas.connections.filter(edge=>edge.to===output.id).map(edge=>edge.from),['b']);
            assert.ok(output.x>=764);
            if(localRepair) assert.deepEqual([output.w,output.h],[520,260]);
        }
    }
});

test('completed repairs discard old crop bounds on direct or recovered completion',()=>{
    const image = {url:'composite.png',kind:'image',natural_w:1600,natural_h:800,local_repair:{version:2}};
    for(const strategy of ['pending','task']){
        const s = mutation([{
            ...source('repair'),images:[],pending:1,generationOutputNode:true,
            generationMediaW:100,generationMediaH:100,generationStableOuterSize:true,
            pendingTasks:strategy === 'task' ? [{taskId:'run-1',kind:'image'}] : []
        }]);
        Object.assign(s,{
            liveSmartNode:node=>node,markSmartNodeComplete:node=>{node.pending=0;},mediaNodeDefaultScale:()=>2,
            attachRunMeta:()=>{},clearSourceBusyStateIfDownstreamDone:()=>{},nowMs:()=>100,
            resultMediaUrls:urls=>urls,copyMediaSizeFields:(value,target)=>({...target,natural_w:value.natural_w,natural_h:value.natural_h})
        });
        load(s,'generation-pending');
        load(s,'generation-output');
        const node = s.nodes[0];
        s.SmartCanvasModules.generationOutput.apply({node,outputs:[image],strategy,taskId:'run-1'});
        for(const key of ['w','h','generationMediaW','generationMediaH','generationStableOuterSize']){
            assert.equal(node[key],undefined,`${strategy} must clear ${key}`);
        }
        const {width,height} = geometry.createSession({nodes:s.nodes}).measure(node.id).footprint;
        assert.deepEqual([width,height],[520,260]);
    }
});

test('previously saved repair results drop the old crop size while explicit resize still works',()=>{
    const legacy = {...source('old'),generationOutputNode:true,
        generationMediaW:100,generationMediaH:100,generationStableOuterSize:true,
        images:[{url:'composite.png',natural_w:1600,natural_h:800,local_repair:{version:2}}]};
    const resized = {...legacy,id:'resized',generationMediaW:undefined,generationMediaH:undefined,w:300,h:150};
    const session = geometry.createSession({nodes:[legacy,resized]});
    assert.deepEqual([session.measure('old').footprint.width,session.measure('old').footprint.height],[520,260]);
    assert.deepEqual([session.measure('resized').footprint.width,session.measure('resized').footprint.height],[300,150]);
});

test('Generate again places new image/video results beside the clicked node while retaining inputs',async()=>{
    for(const [kind,count] of [['image',1],['image',4],['video',1]]){
        const s=mutation([source('p'),source('q',200),source('clicked',600,200)]);
        s.canvas.connections=[{from:'p',to:'clicked',kind:'input'},{from:'q',to:'clicked',kind:'input'}];
        const before=clone(s.nodes);
        Object.assign(s,{pendingBoxSize:()=>({w:100,h:100}),MEDIA_NODE_DEFAULT_SCALE:2,nowMs:()=>100,
            attachRunMeta:()=>{},uid:(()=>{let i=0;return p=>p+'-'+(++i);})(),
            smartNodeHasRegenerationSnapshot:()=>true,isApiLikeEngine:()=>true,escapeHtml:s=>s,
            stripRunInputMeta:clone,smartRunSnapshot:()=>({})});
        Object.assign(s.SmartCanvasModules,{
            generationPending:{},promptAuthoring:{},generationProvider:{},smartContainer:{},
            generationSettings:{forRun:()=>({settings:{engine:'api',apiKind:kind},expectedCount:count})},
            viewportSelection:{viewport:{bounds:()=>({x:0,y:0,width:1100,height:800})}}
        });
        load(s,'generation-output');
        s.SmartCanvasModules.generationOutput={...s.SmartCanvasModules.generationOutput,submissionSnapshot:()=>({})};
        load(s,'generation-run');
        vm.runInContext(`submitAndSettleGenerationProvider=async()=>({deferred:true});
            submitAndSettleGenerationProviderBatch=async()=>({deferred:true});`,s);
        await vm.runInContext("regenerateGenerationRun('clicked')",s);
        const outputs=s.nodes.filter(n=>!before.some(old=>old.id===n.id));
        assert.equal(outputs.length,count);
        assert.deepEqual(clone(s.nodes.slice(0,3)),before);
        assert.deepEqual([outputs[0].x,outputs[0].y],[764,200]);
        for(const n of outputs){
            assert.ok(n.x>=764 && n.x+n.w<=1100 && n.y+n.h<=800);
            assert.equal(s.SmartCanvasModules.canvasMutation.placementIntent({nodeId:n.id}).intent.anchor.sourceNodeId,'clicked');
            assert.deepEqual(s.canvas.connections.filter(c=>c.to===n.id).map(c=>c.from).sort(),['p','q']);
        }
    }
});

test('Generate again stops before creating outputs if a saved input lost its URL',async()=>{
    const s=mutation([{...source('clicked'),generationInputSnapshot:{
        prompt:'Keep the character from image 2',refs:[{url:'first.png'},{kind:'image',url:''}]
    }}]);
    const notices=[];
    Object.assign(s,{smartNodeHasRegenerationSnapshot:()=>true,isApiLikeEngine:()=>true,
        toast:message=>notices.push(message),escapeHtml:text=>text,stripRunInputMeta:clone});
    Object.assign(s.SmartCanvasModules,{
        generationSettings:{forRun:()=>({settings:{apiKind:'image'},expectedCount:1})},
        promptAuthoring:{},generationProvider:{},smartContainer:{},
        generationOutput:{createPending:()=>assert.fail('must not start a partial edit')}
    });
    load(s,'generation-run');
    await vm.runInContext("regenerateGenerationRun('clicked')",s);
    assert.deepEqual(notices,['smart.referenceImageUnavailable']);
});

test('pasting an image beside small text annotations preserves valid annotation geometry',()=>{
    for(const [w,h] of [[36,23],[24,23],[24,36]]){
        const annotation={id:'label',type:'smart-text',x:184,y:-629,w,h,text:'Label',textSize:'small'};
        const s=mutation([annotation]);
        const created=s.SmartCanvasModules.canvasMutation.create({kind:'prepared',data:{node:source('pasted')},
            options:{placement:{anchor:{kind:'viewport',x:720,y:450},relation:'free',arrangement:'single'}}});
        assert.equal(created.id,'pasted');
        assert.equal(s.nodes.length,2);
        assert.deepEqual(clone(s.nodes[0]),annotation);
        const measurement=geometry.createSession({nodes:[annotation]}).measure('label');
        assert.deepEqual(measurement.diagnostics,[]);
        assert.equal(measurement.footprint.width,w);
        assert.equal(measurement.footprint.height,h);
    }
});

test('text annotations still reject nonpositive and nonfinite persisted dimensions',()=>{
    for(const h of [0,-1,Infinity,NaN]){
        const annotation={id:'label',type:'smart-text',x:0,y:0,w:36,h};
        assert.ok(geometry.createSession({nodes:[annotation]}).measure('label').diagnostics
            .some(item=>item.code==='invalid-persisted-dimensions'));
    }
});
