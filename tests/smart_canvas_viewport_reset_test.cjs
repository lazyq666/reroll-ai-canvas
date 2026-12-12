const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const host = fs.readFileSync(path.join(root, 'static/js/smart-canvas.js'), 'utf8');
const classes = new Set(['zoom-preview']);
const sandbox = {
    window:{SmartCanvasModules:{}, addEventListener(){}},
    nodes:[{id:'a', x:1000, y:2000, w:400, h:300}],
    selectedId:'a', selectedIds:['a'], selectedImage:{nodeId:'', index:-1},
    viewport:{x:0, y:0, scale:1}, zoomPreviewState:null,
    shell:{clientWidth:1200, clientHeight:800, style:{},
        classList:{remove(name){classes.delete(name);}},
        getBoundingClientRect(){return {left:0, top:0};}},
    world:{style:{setProperty(){}}, classList:{toggle(){}}},
    smartAnnotationStroke:null, minimap:null,
    nodeRect(node){return {x:node.x, y:node.y, width:node.w, height:node.h};},
    positionCanvasFloatingOverlays(){}, scheduleSmartAdaptiveImageResolution(){},
    console, Set,
};
vm.createContext(sandbox);
for(const name of ['viewport-reveal','viewport-selection']){
    vm.runInContext(fs.readFileSync(path.join(root,`static/js/smart-canvas/${name}.js`),'utf8'),sandbox);
}
vm.runInContext(
    host.slice(host.indexOf('function safeScale('), host.indexOf('function nodeScale('))
    + host.slice(host.indexOf('function applySmartCanvasViewportZoom('), host.indexOf('function smartCanvasKeyboardZoomDirection(')), sandbox);
const camera = sandbox.window.SmartCanvasModules.viewportSelection.viewport;
for (let i=0; i<1000; i++) sandbox.applySmartCanvasViewportZoom(1.4);
assert.equal(sandbox.viewport.scale, 8, 'Repeated zoom in stops at 800%');
sandbox.applySmartCanvasViewportZoom(1/1.4);
assert.ok(sandbox.viewport.scale < 8, 'Zoom reverses immediately at maximum');
const anchorX = (600 - sandbox.viewport.x) / sandbox.viewport.scale;
for (let i=0; i<1000; i++) sandbox.applySmartCanvasViewportZoom(1/1.4);
assert.equal(sandbox.viewport.scale, .02, 'Repeated zoom out stops at 2%');
assert.ok(Math.abs((600-sandbox.viewport.x)/sandbox.viewport.scale-anchorX)<1e-6, 'Clamping preserves zoom anchor');
sandbox.applySmartCanvasViewportZoom(1.4);
assert.ok(sandbox.viewport.scale > .02, 'Zoom reverses immediately at minimum');
sandbox.viewport = {x:1e148, y:1e148, scale:1e-148};
camera.apply();
assert.deepEqual({...sandbox.viewport}, {x:600, y:400, scale:.02}, 'Recover corrupt offsets before spatial queries');
const originalNodes = JSON.stringify(sandbox.nodes);
sandbox.viewport = {x:1e148, y:1e148, scale:1e148};
sandbox.zoomPreviewState = {x:1e148, y:1e148, scale:1e148};
sandbox.shell.scrollLeft = 200;
sandbox.shell.scrollTop = 290;
camera.reset();
assert.equal(sandbox.shell.scrollLeft, 0);
assert.equal(sandbox.shell.scrollTop, 0);
assert.equal(sandbox.zoomPreviewState, null);
assert.equal(classes.has('zoom-preview'), false);
assert.ok(sandbox.viewport.scale > .2 && sandbox.viewport.scale <= .82);
assert.equal(sandbox.viewport.x + 1200*sandbox.viewport.scale, 600);
assert.equal(sandbox.viewport.y + 2150*sandbox.viewport.scale, 400);
assert.equal(JSON.stringify(sandbox.nodes), originalNodes, 'Reset does not edit nodes');
assert.equal(sandbox.selectedId, 'a', 'Reset preserves selection');
const resetState = JSON.stringify(sandbox.viewport);
camera.reset();
assert.equal(JSON.stringify(sandbox.viewport), resetState, 'Reset is repeatable');
sandbox.nodes = [];
camera.reset();
assert.deepEqual({...sandbox.viewport}, {x:600, y:400, scale:.45});

sandbox.nodes = [{id:'source',x:150,y:100,w:320,h:160},{id:'result',x:1100,y:100,w:360,h:180}];
sandbox.viewport = {x:0,y:0,scale:1};
assert.equal(camera.reveal({x:100,y:100,width:100,height:100},{smooth:false}),false,
    'keep an already visible node in place');
assert.equal(camera.reveal({x:1110,y:100,width:100,height:100},{smooth:false}),true);
assert.deepEqual({...sandbox.viewport},{x:-34,y:0,scale:1},'pan only far enough to reveal the node and inset');
sandbox.viewport = {x:0,y:0,scale:1};
assert.equal(camera.revealNodes({nodeIds:['result'],sourceNodeId:'source',smooth:false}),true);
const fittedScale = sandbox.viewport.scale;
assert.ok(fittedScale > .8 && fittedScale < 1,'zoom out only enough to show the source and result');
const visible = ({x,y,w,h}) =>
    sandbox.viewport.x+x*sandbox.viewport.scale >= -1e-8 &&
    sandbox.viewport.y+y*sandbox.viewport.scale >= -1e-8 &&
    sandbox.viewport.x+(x+w)*sandbox.viewport.scale <= 1200+1e-8 &&
    sandbox.viewport.y+(y+h)*sandbox.viewport.scale <= 800+1e-8;
assert.ok(sandbox.nodes.every(visible));
assert.equal(camera.revealNodes({nodeIds:['result'],sourceNodeId:'source',smooth:false}),false);

sandbox.nodes[1].x = 9000;
assert.equal(camera.revealNodes({nodeIds:['result'],sourceNodeId:'source',smooth:false}),true);
assert.equal(sandbox.viewport.scale,fittedScale,'keep the result readable when the source is far away');
assert.ok(visible(sandbox.nodes[1]));

sandbox.nodes = [
    {id:'source',x:-5000,y:100,w:320,h:160},
    {id:'first',x:400,y:100,w:280,h:180},
    {id:'second',x:1200,y:100,w:360,h:180},
    {id:'third',x:2000,y:100,w:260,h:180}
];
sandbox.viewport = {x:0,y:0,scale:1};
assert.equal(camera.revealNodes({nodeIds:['first','second','third'],sourceNodeId:'source',smooth:false}),true);
assert.ok(sandbox.nodes.slice(1).every(visible),'keep every result visible when the source is outside the fit');
assert.ok(sandbox.viewport.scale > .5 && sandbox.viewport.scale < .65,'fit the batch with minimal zoom change');
console.log('PASS: zoom bounds, camera reset, and revealing every result with its source when they fit');
