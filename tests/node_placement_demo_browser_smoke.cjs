const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {test} = require('node:test');
const {pathToFileURL} = require('node:url');
const {chromium} = require('playwright');

const entry = pathToFileURL(path.resolve(__dirname,'../static/node-placement-demo.html')).href;
const gap = 64;
const defaultMode = 'down-right';
const modeLabels = {
    [defaultMode]:'Down in batch / Right across batches',right:'All right',down:'All down'
};
const sizes = [{width:1440,height:900},{width:900,height:700},{width:390,height:780}];
const cases = [
    {scenario:'repair',name:'Three single repairs',steps:Array(3).fill(['Generate repair',1]),parents:{b:1}},
    {scenario:'repair',name:'Parallel generation',steps:[['Generate 4',4],['Generate 6',6]],parents:{b:1}},
    {scenario:'repair',name:'Two batches',steps:[['Generate 4 + 4',4],[null,4]],parents:{b:1}},
    {scenario:'repair',name:'Four then one',steps:[['Generate 4',4],['Generate repair',1]],parents:{b:1}},
    {scenario:'sources',name:'Three sources',steps:[['Generate from all 3',5]],parents:{b:2,c:1,d:2}},
    {scenario:'layers',name:'Layer split',steps:[['Split into 4',4]],parents:{b:1}},
    {scenario:'obstacles',name:'Dense obstacles',steps:[['Generate repair',1],['Generate 4',4]],parents:{b:1}},
    {scenario:'frame',name:'Smart Frame',steps:[['Generate repair',1],['Generate 4',4]],parents:{b:1}},
    {scenario:'mixed',name:'Mixed aspect ratios',steps:[['Generate 6',6]],parents:{b:1}},
    {scenario:'paste',name:'Three single pastes',steps:Array(3).fill(['Paste node',1])},
    {scenario:'paste',name:'Three rigid pastes',steps:[['Paste 3',3],['ControlOrMeta+v',3],['ControlOrMeta+v',3]]},
    {scenario:'upload',name:'Upload from blank canvas',steps:[['Upload 5',5]]},
    {scenario:'zoomed',name:'Create while zoomed in',steps:[['Create 4',4],['Create 6',6]]}
];

function capture(page) {
    return page.evaluate(()=>{
        const box = element => {
            const {x,y,width,height} = element.getBoundingClientRect();
            return {x,y,width,height};
        };
        const worldBox = element => ({
            x:parseFloat(element.style.left),y:parseFloat(element.style.top),
            width:parseFloat(element.style.width),height:parseFloat(element.style.height)
        });
        const world = document.getElementById('world');
        const c = new DOMMatrixReadOnly(getComputedStyle(world).transform);
        const marker = document.getElementById('anchor');
        return {
            board:box(document.getElementById('board')),
            viewport:{x:c.e,y:c.f,scale:c.a},
            nodes:[...document.querySelectorAll('#nodes .node')].map(element=>{
                const screen = box(element);
                const top = document.elementFromPoint(screen.x+screen.width/2,screen.y+screen.height/2);
                return {
                    id:element.dataset.id,role:element.dataset.role,batch:Number(element.dataset.batch)||0,
                    title:element.querySelector('h2').textContent,image:element.querySelector('img')?.getAttribute('src')||'',
                    ...worldBox(element),screen,uncovered:top?.closest('.node')===element
                };
            }),
            frames:[...document.querySelectorAll('#frames .frame')].map(element=>({
                id:element.dataset.id,...worldBox(element),members:element.dataset.members.split(' ')
            })),
            links:[...document.querySelectorAll('path[data-from]')].map(element=>({
                from:element.dataset.from,to:element.dataset.to,path:element.getAttribute('d')
            })),
            anchor:marker.hidden ? null : worldBox(marker),
            pressed:document.querySelector('[data-direction][aria-pressed="true"]').dataset.direction
        };
    });
}

function cleared(a,b) {
    return Math.max(a.x-b.x-b.width,b.x-a.x-a.width,a.y-b.y-b.height,b.y-a.y-a.height);
}

function contains(outer,inner) {
    return inner.x>=outer.x && inner.y>=outer.y &&
        inner.x+inner.width<=outer.x+outer.width && inner.y+inner.height<=outer.y+outer.height;
}

function positions(nodes) {
    return nodes.map(({id,title,batch,x,y,width,height})=>({id,title,batch,x,y,width,height}));
}

function settle(page,count) {
    return page.waitForFunction(expected=>{
        const nodes = [...document.querySelectorAll('[data-result]')];
        return nodes.length===expected && !document.getElementById('world').getAnimations().length
            && !nodes.some(node=>node.querySelector('.pending'))
            && nodes.every(node=>node.querySelector('img')?.naturalWidth>0);
    },count);
}

function checkScene(state,initial,scenario,step,direction) {
    const results = state.nodes.filter(node=>node.batch);
    const batchNumber = step+1;
    const newBatch = results.filter(node=>node.batch===batchNumber);
    const expected = scenario.steps.slice(0,batchNumber).map(([,count])=>count);
    assert.deepEqual(expected.map((_,i)=>results.filter(node=>node.batch===i+1).length),expected);
    assert.equal(results.length,expected.reduce((a,b)=>a+b));
    assert.deepEqual(positions(state.nodes.filter(node=>!node.batch)),positions(initial.nodes));
    assert.equal(state.pressed,direction);
    assert.deepEqual(state.anchor,initial.anchor);
    let smallestGap = Infinity;
    for(const node of results) {
        for(const other of state.nodes) {
            if(other.id===node.id) continue;
            smallestGap = Math.min(smallestGap,cleared(node,other));
            assert.ok(cleared(node,other)>=gap-.01,`${node.id} overlaps the clearance around ${other.id}`);
        }
    }

    let smallestMargin = Infinity;
    for(const node of newBatch) {
        const rect = node.screen;
        const board = state.board;
        smallestMargin = Math.min(smallestMargin,rect.x-board.x,rect.y-board.y,
            board.x+board.width-rect.x-rect.width,board.y+board.height-rect.y-rect.height);
        assert.ok(smallestMargin>=-1,`${node.id} is cut off at the edge of the canvas`);
        assert.ok(node.uncovered,`${node.id} is covered by another element`);
    }

    const initialEdges = initial.links.map(({from,to})=>({from,to}));
    const allEdges = state.links.map(({from,to})=>({from,to}));
    assert.deepEqual(allEdges.slice(0,initialEdges.length),initialEdges);
    assert.ok(state.links.every(edge=>edge.path.startsWith('M ') && !edge.path.includes('NaN')));
    const outputSources = new Map(allEdges.map(edge=>[edge.to,edge.from]));
    for(let index=1;index<=batchNumber;index++) {
        const current = results.filter(node=>node.batch===index);
        if(scenario.parents) {
            for(const node of current) {
                const edges = state.links.filter(edge=>edge.to===node.id);
                assert.equal(edges.length,1,`${node.id} should have exactly one source`);
            }
            for(const [id,multiplicity] of Object.entries(scenario.parents)){
                const parent = state.nodes.find(node=>node.id===id);
                const group = current.filter(node=>outputSources.get(node.id)===id);
                assert.equal(group.length,scenario.scenario==='sources' ? multiplicity : current.length);
                const previous = results.filter(node=>node.batch<index && outputSources.get(node.id)===id);
                checkDirection(group,direction,parent,previous);
            }
        } else if(scenario.scenario==='paste') {
            const [first,second,third] = current;
            let expectedLinks = [];
            if(second) {
                assert.deepEqual([second.x-first.x,second.y-first.y,third.x-first.x,third.y-first.y],[208,0,208,168]);
                expectedLinks = [{from:first.id,to:second.id},{from:first.id,to:third.id}];
            }
            assert.deepEqual(allEdges.filter(edge=>current.some(node=>node.id===edge.to)),expectedLinks);
            const previous = results.filter(node=>node.batch===index-1);
            if(direction==='down'){
                assert.equal(first.x,state.anchor.x);
                assert.equal(first.y,previous.length ? Math.max(...previous.map(node=>node.y+node.height))+gap : state.anchor.y);
            } else {
                assert.equal(first.y,state.anchor.y);
                assert.equal(first.x,previous.length ? Math.max(...previous.map(node=>node.x+node.width))+gap : state.anchor.x);
            }
        } else {
            checkDirection(current,direction);
            assert.deepEqual(state.links,[]);
            if(direction===defaultMode) {
                const previous = results.filter(node=>node.batch===index-1);
                assert.equal(current[0].y,state.anchor.y);
                assert.equal(current[0].x,previous.length ? Math.max(...previous.map(node=>node.x+node.width))+gap : state.anchor.x);
            }
        }
    }
    const shiftedColumns = [];
    if(scenario.scenario==='sources' && direction===defaultMode) {
        for(const [sourceId, earlierSources] of [['c',['b']],['d',['b','c']]]) {
            const parent = state.nodes.find(node=>node.id===sourceId);
            const column = newBatch.filter(node=>outputSources.get(node.id)===sourceId);
            const earlierOutputs = newBatch.filter(node=>earlierSources.includes(outputSources.get(node.id)));
            assert.ok(column.some(node=>earlierOutputs.some(other=>
                cleared({...node,y:parent.y+node.y-column[0].y},other)<gap)),
                'the preferred column must collide with another source output');
            assert.notEqual(column[0].y,parent.y,'the entire column should move vertically');
            shiftedColumns.push({sourceId,x:column[0].x,fromY:parent.y,toY:column[0].y});
        }
    }
    if(scenario.scenario==='frame'){
        const [before] = initial.frames;
        const [after] = state.frames;
        assert.ok(after.width>before.width || after.height>before.height);
        assert.ok(results.every(node=>contains(after,node) && after.members.includes(node.id)));
        assert.ok(after.members.includes('b'));
    }
    if(scenario.scenario==='mixed') {
        assert.ok(results.some(node=>node.width>node.height));
        assert.ok(results.some(node=>node.width<node.height));
        assert.ok(results.some(node=>node.width===node.height));
    }
    if(scenario.scenario==='layers') {
        assert.deepEqual(results.map(node=>node.title),['Background','Subject','Lighting','Details']);
    }
    return {
        batch:batchNumber,count:newBatch.length,connections:allEdges,
        viewport:state.viewport,board:state.board,smallestGap,smallestMargin,
        nodes:positions(newBatch),frames:state.frames,shiftedColumns
    };
}

function checkDirection(group,direction,source,previous=[]) {
    const first = group[0];
    if(source) {
        const sourceRight = source.x+source.width;
        if(direction===defaultMode) {
            assert.equal(first.x,Math.max(sourceRight,...previous.map(node=>node.x+node.width))+gap);
        } else {
            assert.ok(first.x>=sourceRight+gap);
            assert.ok(first.y>=source.y);
            if(direction==='right') assert.equal(first.y,source.y);
            else assert.equal(first.x,sourceRight+gap);
        }
    }
    if(direction==='right'){
        assert.ok(group.every((node,i)=>node.y===first.y && (!i || node.x>group[i-1].x)));
    } else {
        assert.ok(group.every((node,i)=>node.x===first.x && (!i || node.y>group[i-1].y)));
    }
}

async function exercise(page,scenario,evidence) {
    const select = page.getByRole('combobox',{name:'Scenario'});
    await select.selectOption(scenario.scenario);
    const chooseMode = direction => page.getByRole('button',{name:modeLabels[direction],exact:true}).click();
    const reset = page.getByRole('button',{name:'Reset'});
    await settle(page,0);
    const initial = await capture(page);
    const recorded = {scenario:scenario.name,initialViewport:initial.viewport};
    assert.equal(initial.pressed,defaultMode);
    if(scenario.scenario==='zoomed') assert.ok(initial.viewport.scale>1.6);
    if(['paste','upload'].includes(scenario.scenario)) assert.equal(initial.nodes.length,0);
    if(scenario.scenario==='sources') assert.equal(new Set(initial.nodes.map(node=>node.image)).size,3);
    const total = scenario.steps.reduce((sum,[,count])=>sum+count,0);
    const runSteps = async direction => {
        const checkpoints = [];
        let created = 0;
        for(const [step,[action,count]] of scenario.steps.entries()){
            if(action==='ControlOrMeta+v') await page.keyboard.press(action);
            else if(action) await page.getByRole('button',{name:action,exact:true}).click();
            created += count;
            await settle(page,created);
            checkpoints.push(checkScene(await capture(page),initial,scenario,step,direction));
        }
        if(scenario.scenario==='zoomed') assert.ok(checkpoints[0].viewport.scale<initial.viewport.scale);
        return checkpoints;
    };
    const checkReset = async () => {
        await reset.click();
        await settle(page,0);
        const pristine = await capture(page);
        assert.deepEqual(positions(pristine.nodes),positions(initial.nodes));
        assert.deepEqual(pristine.frames,initial.frames);
        assert.deepEqual(pristine.links,initial.links);
        assert.deepEqual(pristine.viewport,initial.viewport);
        assert.equal(pristine.pressed,defaultMode);
    };

    recorded[defaultMode] = await runSteps(defaultMode);
    const defaultLayout = await capture(page);
    const renderedInputs = state => state.nodes.map(({id,title,batch,image,width,height})=>({id,title,batch,image,width,height}));
    const links = state => state.links.map(({from,to})=>({from,to}));
    const replays = new Map();
    for(const direction of ['right','down']){
        await chooseMode(direction);
        await settle(page,total);
        const replay = await capture(page);
        checkScene(replay,initial,scenario,scenario.steps.length-1,direction);
        assert.deepEqual(renderedInputs(replay),renderedInputs(defaultLayout));
        assert.deepEqual(links(replay),links(defaultLayout));
        replays.set(direction,positions(replay.nodes));
    }
    await chooseMode(defaultMode);
    await settle(page,total);
    assert.deepEqual(positions((await capture(page)).nodes),positions(defaultLayout.nodes));
    for(const direction of ['right','down']){
        await checkReset();
        await chooseMode(direction);
        recorded[direction] = await runSteps(direction);
        assert.deepEqual(positions((await capture(page)).nodes),replays.get(direction));
    }
    await checkReset();
    evidence.push(recorded);
}

async function interruptMotion(page) {
    await page.getByRole('combobox',{name:'Scenario'}).selectOption('repair');
    const state = await page.evaluate(()=>{
        const world = document.getElementById('world');
        const scale = () => new DOMMatrixReadOnly(getComputedStyle(world).transform).a;
        const button = label => [...document.querySelectorAll('#actions button')].find(node=>node.textContent===label);
        const nextFrame = () => new Promise(resolve=>requestAnimationFrame(resolve));
        return (async ()=>{
            button('Generate 4 + 4').click();
            button('Generate 4 + 4').click();
            await nextFrame();
            await nextFrame();
            const animation = world.getAnimations()[0];
            const visibleTransform = getComputedStyle(world).transform;
            const scaleDuring = scale();
            document.querySelector('[data-direction="down"]').click();
            const redirected = world.getAnimations()[0];
            return {interrupted:animation?.playState==='idle' && redirected?.playState==='running',
                fromVisible:redirected?.effect.getKeyframes()[0].transform===visibleTransform,scaleDuring};
        })();
    });
    assert.ok(state.interrupted,'direction switch should replace an active animation');
    assert.ok(state.fromVisible,'the next animation should start from the displayed transform');
    await settle(page,16);
    const finished = await capture(page);
    assert.equal(finished.pressed,'down');
    const nodeGroups = [1,2,3,4].map(batch=>finished.nodes.filter(node=>node.batch===batch));
    assert.ok(nodeGroups.every(group=>group.length===4));
    for(const [index,group] of nodeGroups.entries()){
        checkDirection(group,'down',finished.nodes.find(node=>node.id==='b'));
        assert.ok(group.every(node=>nodeGroups.slice(0,index).flat().every(other=>cleared(node,other)>=gap)));
    }
    assert.ok(nodeGroups[3].every(node=>node.uncovered && contains(finished.board,node.screen)));
    await page.getByRole('button',{name:modeLabels[defaultMode],exact:true}).click();
    await settle(page,16);
    const columns = await capture(page);
    const latest = columns.nodes.filter(node=>node.batch===4);
    checkDirection(latest,defaultMode,columns.nodes.find(node=>node.id==='b'),
        columns.nodes.filter(node=>node.batch>0 && node.batch<4));
    assert.ok(latest.every(node=>node.uncovered && contains(columns.board,node.screen)));
    await page.getByRole('button',{name:'Generate 4 + 4',exact:true}).click();
    await page.getByRole('button',{name:'Reset'}).click();
    await settle(page,0);
    await page.waitForTimeout(450);
    assert.equal(await page.locator('[data-result]').count(),0,'Reset cancels the delayed second batch');
    return {...state,batches:nodeGroups.map(group=>group.length),finalViewport:columns.viewport};
}

test('file URL placement scenarios retain their batches and fit the latest result at three window sizes',async t=>{
    const browser = await chromium.launch({
        executablePath:process.env.SMART_CANVAS_BROWSER || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    });
    t.after(()=>browser.close());
    const report = {entry,browser:browser.version(),windows:[]};
    for(const size of sizes){
        await t.test(`${size.width} × ${size.height}`,async ()=>{
            const page = await browser.newPage({viewport:size});
            const errors = [];
            page.on('pageerror',error=>errors.push(error.message));
            page.on('console',message=>{if(message.type()==='error') errors.push(message.text());});
            page.on('requestfailed',request=>errors.push(request.url()));
            page.on('request',request=>{if(!request.url().startsWith('file:')) errors.push(request.url());});
            try {
                await page.goto(entry);
                const windowReport = {...size,cases:[]};
                for(const scenario of cases) {
                    await exercise(page,scenario,windowReport.cases).catch(error=>{
                        throw new Error(scenario.name+': '+error.message,{cause:error});
                    });
                }
                if(size.width===390) {
                    for(const name of ['Two batches','Parallel generation']){
                        const comparison = windowReport.cases.find(item=>item.scenario===name);
                        const scale = comparison[defaultMode].at(-1).viewport.scale;
                        assert.ok(scale >= .3 && scale > comparison.right.at(-1).viewport.scale,
                            `${name} should use a larger scale than All right on a narrow canvas`);
                    }
                }
                if(size.width===900) windowReport.interruption = await interruptMotion(page);
                assert.deepEqual(errors,[]);
                assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),size.width);
                report.windows.push(windowReport);
            } finally {
                await page.close();
            }
        });
    }
    if(process.env.PLACEMENT_REPORT){
        fs.writeFileSync(process.env.PLACEMENT_REPORT,JSON.stringify(report,null,2)+'\n');
    }
});
