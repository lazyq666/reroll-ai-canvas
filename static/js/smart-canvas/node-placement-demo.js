(() => {
    const {nodeGeometry, nodePlacement, viewportReveal} = window.SmartCanvasModules;
    const DEFAULT_DIRECTION = 'down-right';
    const board = document.getElementById('board');
    const world = document.getElementById('world');
    const frames = document.getElementById('frames');
    const links = world.querySelector('.links');
    const cards = document.getElementById('nodes');
    const marker = document.getElementById('anchor');
    const scenario = document.getElementById('scenario');
    const actions = document.getElementById('actions');
    const summary = document.getElementById('summary');
    const zoom = document.getElementById('zoom');
    const directions = [...document.querySelectorAll('[data-direction]')];
    const photos = new Map([...document.getElementById('photos').content.querySelectorAll('img')]
        .map(image => [image.dataset.sample,image]));

    function image(id, title, x, y, w, h, role, photo='scene') {
        return {id,title,x,y,w,h,role,photo,type:'smart-image',images:[]};
    }

    const repairSources = [
        image('a','A · Input',0,86,176,124,'input'),
        image('b','B · Source image',240,64,248,168,'source')
    ];
    const repairEdges = [{from:'a',to:'b'}];
    const sourcePhotos = [
        image('b','B · Fox',120,0,168,132,'source','fox'),
        image('c','C · Owl',56,200,168,132,'source','owl'),
        image('d','D · Otter',0,400,168,132,'source','otter')
    ];
    const repair = {w:248,h:168,photo:'scene'};
    const mixedImages = [
        {w:220,h:112,photo:'scene',title:'Landscape'},
        {w:120,h:196,photo:'owl',title:'Portrait'},
        {w:152,h:152,photo:'fox',title:'Square'},
        {w:196,h:112,photo:'otter',title:'Landscape'},
        {w:112,h:174,photo:'frog',title:'Portrait'},
        {w:160,h:130,photo:'bear',title:'Photo'}
    ];
    const clipboard = [
        {x:0,y:0,w:144,h:104,photo:'fox',title:'Fox'},
        {x:208,y:0,w:144,h:104,photo:'owl',title:'Owl'},
        {x:208,y:168,w:144,h:104,photo:'otter',title:'Otter'}
    ];
    const batches = [
        {label:'Generate 4',count:4,primary:true},
        {label:'Generate 6',count:6},
        {label:'Generate 4 + 4',count:4,repeat:true}
    ];
    const single = {id:'generate',label:'Generate repair',count:1};
    const obstacle = (id,x,y,w,h) => image(id,'Existing node',x,y,w,h,'obstacle');
    const repeat = (count, size) => Array.from({length:count}, () => size);
    const repairFromB = count => [{source:'b',items:repeat(count,repair)}];

    const presets = {
        repair:{
            nodes:repairSources,edges:repairEdges,
            actions:[single,...batches],create:repairFromB, idPrefix:'repair'
        },
        sources:{
            nodes:sourcePhotos,actions:[{label:'Generate from all 3',primary:true}],
            create:() => sourcePhotos.map(({id,photo},index)=>({
                source:id,items:repeat(index===1 ? 1 : 2,{w:144,h:116,photo})
            }))
        },
        layers:{
            nodes:[image('b','B · Composition',48,72,248,168,'source')],
            actions:[{label:'Split into 4',primary:true}],
            create:() => [{source:'b',items:['Background','Subject','Lighting','Details']
                .map(title=>({title,w:176,h:128,photo:'scene'}))}]
        },
        obstacles:{
            nodes:[...repairSources,
                obstacle('obstacle-1',548,70,136,106),
                obstacle('obstacle-2',752,88,132,124),
                obstacle('obstacle-3',600,252,140,110),
                obstacle('obstacle-4',820,280,122,96)
            ],
            edges:repairEdges,actions:[single,batches[0]],create:repairFromB
        },
        frame:{
            nodes:[...repairSources,
                {id:'frame',type:'smart-frame',title:'Smart Frame',x:202,y:0,w:516,h:294},
                obstacle('obstacle-1',552,78,136,112)
            ],
            edges:repairEdges,actions:[single,batches[0]],create:repairFromB
        },
        mixed:{
            nodes:[image('b','B · Source image',48,64,248,168,'source')],
            actions:[{label:'Generate 6',count:6,primary:true}],
            create:() => [{source:'b',items:mixedImages}]
        },
        paste:{
            nodes:[],point:{x:240,y:180},
            actions:[{label:'Paste 3',count:3,primary:true},{label:'Paste node',count:1}],
            create:count => [{
                items:clipboard.slice(0,count),arrangement:'rigid',connections:count>1 ? [[0,1],[0,2]] : []
            }]
        },
        upload:{
            nodes:[],point:{x:240,y:180},
            actions:[{label:'Upload 5',primary:true}],
            create:() => [{items:mixedImages.slice(0,5)}]
        },
        zoomed:{
            nodes:[obstacle('obstacle-1',-36,112,200,160),obstacle('obstacle-2',86,370,156,128)],
            point:{x:340,y:210},scale:1.65,
            actions:[{label:'Create 4',count:4,primary:true},{label:'Create 6',count:6}],
            create:count => [{items:mixedImages.slice(0,count)}]
        }
    };

    const timers = new Set();
    let preset = presets.repair;
    let history = [];
    let scene;
    let direction = DEFAULT_DIRECTION;
    let viewport;
    let nextId = 0;

    function after(delay, callback) {
        const timer = setTimeout(() => {
            timers.delete(timer);
            callback();
        },delay);
        timers.add(timer);
    }

    function projectFrames(nodes) {
        if(!nodes.some(node=>node.type==='smart-frame')) return nodes;
        const membership = new Map(nodeGeometry.frameMembership(nodes).map(frame=>[frame.id,frame.items]));
        return nodes.map(node=>membership.has(node.id) ? {...node,items:membership.get(node.id)} : node);
    }

    function initialScene() {
        return {nodes:projectFrames(preset.nodes),edges:preset.edges || []};
    }

    function applyBatch(snapshot, batch) {
        let nodes = snapshot.nodes;
        const edges = snapshot.edges.slice();
        const layout = direction==='right' ? 'horizontal' : 'vertical';
        const placement = direction===DEFAULT_DIRECTION ? {batchPlacement:direction} : {collisionDirection:direction};
        for(const packet of batch.packets) {
            const drafts = packet.drafts.map(draft=>({...draft,generationBatchLayout:layout}));
            const arrangement = packet.arrangement || (drafts.length===1 ? 'single' : layout+'-batch');
            const planned = nodePlacement.plan({
                snapshot:{nodes},drafts,intent:{
                    anchor:packet.anchor,arrangement,...placement,viewport:batch.viewport,
                    relation:packet.source ? 'downstream' : 'free'
                }
            });
            if(!planned.ok) throw new Error('Could not place the batch: '+JSON.stringify(planned.diagnostics));
            const positions = new Map(planned.placements.map(position=>[position.id,position]));
            const updates = new Map(planned.frameUpdates.map(update=>[update.id,update]));
            nodes = projectFrames([
                ...nodes.map(node=>updates.has(node.id) ? {...node,...updates.get(node.id)} : node),
                ...drafts.map(draft=>({...draft,...positions.get(draft.id)}))
            ]);
            edges.push(...packet.edges);
        }
        return {nodes,edges};
    }

    function addBatch(action) {
        const number = history.length+1;
        const size = canvasSize();
        const worldView = {x:-viewport.x/viewport.scale,y:-viewport.y/viewport.scale,
            width:size.width/viewport.scale,height:size.height/viewport.scale};
        const packets = preset.create(action.count).map(({source,items,arrangement,connections=[]})=>{
            const drafts = items.map((item,index)=>{
                const id = `${preset.idPrefix || 'result'}-${++nextId}`;
                return {
                    ...image(id,item.title || `${scenario.value==='repair' ? 'Repair' : 'Result'} ${nextId}`,
                        item.x || 0,item.y || 0,item.w,item.h,'result',item.photo),
                    generationBatchId:`batch-${number}`,generationBatchSourceNodeId:source || '',
                    generationSlotIndex:index,generationSlotCount:items.length,created_at:number
                };
            });
            const edges = source
                ? drafts.map(draft=>({from:source,to:draft.id}))
                : connections.map(([from,to])=>({from:drafts[from].id,to:drafts[to].id}));
            const anchor = source ? {kind:'source',sourceNodeId:source}
                : {kind:'near-point',...preset.point,attachment:'top-left'};
            return {source,drafts,edges,anchor,arrangement};
        });
        const batch = {number,viewport:worldView,pending:true,packets,ids:packets.flatMap(packet=>packet.drafts.map(draft=>draft.id))};
        scene = applyBatch(scene,batch);
        history.push(batch);
        draw();
        showScene();
        after(320,()=>{
            batch.pending = false;
            draw();
        });
    }

    function runAction(action) {
        addBatch(action);
        if(action.repeat) after(420,()=>addBatch(action));
    }

    function connectionPath(from, to, passesAbove) {
        const start = from.anchors.output;
        const end = to.anchors.input;
        if(passesAbove) {
            const endX = to.footprint.x + to.footprint.width / 2;
            const elbow = start.x + 24;
            const top = Math.min(from.footprint.y,to.footprint.y) - 36;
            return `M ${start.x} ${start.y} Q ${elbow} ${start.y} ${elbow} ${start.y-24}
                V ${top+16} Q ${elbow} ${top} ${elbow+16} ${top}
                H ${endX-16} Q ${endX} ${top} ${endX} ${top+16} V ${to.footprint.y}`;
        }
        const middle = (start.x + end.x) / 2;
        return `M ${start.x} ${start.y} C ${middle} ${start.y} ${middle} ${end.y} ${end.x} ${end.y}`;
    }

    function place(element, {x,y,width,height}) {
        Object.assign(element.style,{left:`${x}px`,top:`${y}px`,width:`${width}px`,height:`${height}px`});
    }

    function makeCard(node, rect, batch, latest) {
        const card = document.createElement('article');
        const heading = document.createElement('h2');
        const media = document.createElement('div');
        card.className = 'node';
        card.dataset.id = node.id;
        card.dataset.role = node.role;
        heading.textContent = node.title;
        media.className = 'media';
        if(node.role==='result') {
            card.dataset.result = '';
            card.dataset.batch = String(batch.number);
            card.dataset.tone = batch.number%2 ? 'odd' : 'even';
            if(latest) card.dataset.latest = 'true';
            if(batch.pending) {
                media.classList.add('pending');
                media.textContent = 'Generating…';
            }
            if(batch.ids.length>1 && batch.ids[0]===node.id) {
                const label = document.createElement('span');
                label.className = 'batch-label';
                label.textContent = `Batch ${batch.number}`;
                media.append(label);
            }
        }
        if(node.role==='input' || node.role==='obstacle') {
            media.classList.add('lines');
            media.setAttribute('aria-hidden','true');
            media.append(...Array.from({length:3},()=>document.createElement('span')));
        } else if(!batch?.pending) {
            media.prepend(photos.get(node.photo).cloneNode(true));
        }
        place(card,rect);
        card.append(media,heading);
        return card;
    }

    function draw() {
        const geometry = nodeGeometry.createSession({nodes:scene.nodes});
        const latest = history.at(-1);
        const batchById = new Map(history.flatMap(batch=>batch.ids.map(id=>[id,batch])));
        frames.replaceChildren(...scene.nodes.filter(node=>node.type==='smart-frame').map(node=>{
            const frame = document.createElement('div');
            frame.className = 'frame';
            frame.dataset.id = node.id;
            frame.dataset.members = node.items.join(' ');
            frame.textContent = node.title;
            place(frame,geometry.measure(node.id).footprint);
            return frame;
        }));
        const point = preset.point;
        marker.hidden = !point;
        if(point) place(marker,{...point,width:0,height:0});
        cards.replaceChildren(...scene.nodes.filter(node=>node.type!=='smart-frame').map(node=>{
            const batch = batchById.get(node.id);
            return makeCard(node,geometry.measure(node.id).footprint,batch,Boolean(batch && batch===latest));
        }));
        links.replaceChildren(...scene.edges.map(({from,to})=>{
            const path = document.createElementNS('http://www.w3.org/2000/svg','path');
            const start = geometry.measure(from);
            const end = geometry.measure(to);
            path.dataset.from = from;
            path.dataset.to = to;
            if(latest?.ids.includes(to)) path.dataset.latest = 'true';
            const passesAbove = direction==='right' && batchById.has(to)
                && start.nodeId!==end.nodeId && end.anchors.input.x-start.anchors.output.x>nodeGeometry.nodeGap;
            path.setAttribute('d',connectionPath(start,end,passesAbove));
            return path;
        }));
        summary.value = latest ? `Batch ${latest.number} · ${latest.ids.length} ${latest.ids.length===1 ? 'node' : 'nodes'}` : '';
    }

    function canvasSize() {
        return {width:board.clientWidth,height:board.clientHeight};
    }

    function bounds(rects) {
        if(!rects.length) return null;
        const x = Math.min(...rects.map(rect=>rect.x));
        const y = Math.min(...rects.map(rect=>rect.y));
        return {x,y,width:Math.max(...rects.map(rect=>rect.x+rect.width))-x,
            height:Math.max(...rects.map(rect=>rect.y+rect.height))-y};
    }

    function homeView(size,padding) {
        if(preset.point) {
            const scale = preset.scale || 1;
            return {x:size.width*.37-preset.point.x*scale,y:size.height*.36-preset.point.y*scale,scale};
        }
        const geometry = nodeGeometry.createSession({nodes:preset.nodes});
        const box = bounds(preset.nodes.map(node=>geometry.measure(node.id).footprint));
        const scale = Math.min(1,(size.width-padding*2)/box.width,(size.height-padding*2)/box.height);
        return {
            x:Math.max(padding,Math.min(size.width*.22,size.width-padding-box.width*scale))-box.x*scale,
            y:Math.max(padding-box.y*scale,size.height*.4-(box.y+box.height/2)*scale),scale
        };
    }

    function showScene({rebase=false,smooth=true}={}) {
        const size = canvasSize();
        if(!size.width || !size.height) return;
        const padding = Math.min(32,size.width/12);
        const home = homeView(size,padding);
        const latest = history.at(-1);
        let next = home;
        if(latest) {
            const geometry = nodeGeometry.createSession({nodes:scene.nodes});
            const results = latest.ids.map(id=>geometry.measure(id).footprint);
            const sourceIds = latest.packets.map(packet=>packet.source).filter(Boolean);
            const context = [
                ...sourceIds.map(id=>geometry.measure(id).footprint),
                ...scene.nodes.filter(node=>node.type==='smart-frame').map(node=>geometry.measure(node.id).footprint)
            ];
            next = viewportReveal.target(rebase ? home : viewport,size,bounds(results),{
                padding,fit:true,context:bounds([...results,...context])
            });
        }
        if(!next || (viewport && ['x','y','scale'].every(key=>Math.abs(next[key]-viewport[key])<1e-6))) return;
        viewportReveal.move(world,()=>{
            viewport = next;
            world.style.transform = `translate(${next.x}px, ${next.y}px) scale(${next.scale})`;
            world.style.setProperty('--node-label-size',`${Math.min(28,16/next.scale)}px`);
            zoom.value = `${Math.round(next.scale*100)}%`;
        },{smooth:Boolean(viewport) && smooth});
    }

    function selectDirection(next) {
        direction = next;
        directions.forEach(button=>button.setAttribute('aria-pressed',String(button.dataset.direction===direction)));
    }

    function reset(smooth=true) {
        timers.forEach(timer=>clearTimeout(timer));
        timers.clear();
        history = [];
        nextId = 0;
        scene = initialScene();
        selectDirection(DEFAULT_DIRECTION);
        draw();
        showScene({rebase:true,smooth});
    }

    function selectScenario() {
        preset = presets[scenario.value];
        document.body.dataset.scenario = scenario.value;
        actions.replaceChildren(...preset.actions.map(action=>{
            const button = document.createElement('button');
            button.type = 'button';
            if(action.id) button.id = action.id;
            if(action.primary) button.classList.add('primary');
            button.textContent = action.label;
            button.addEventListener('click',()=>runAction(action));
            return button;
        }));
        reset(false);
    }

    directions.forEach(button=>button.addEventListener('click',()=>{
        if(button.dataset.direction===direction) return;
        selectDirection(button.dataset.direction);
        scene = history.reduce(applyBatch,initialScene());
        draw();
        showScene({rebase:true});
    }));
    scenario.addEventListener('change',selectScenario);
    document.getElementById('reset').addEventListener('click',()=>reset());
    document.addEventListener('keydown',event=>{
        if(scenario.value==='paste' && (event.metaKey || event.ctrlKey) && event.key.toLowerCase()==='v') {
            event.preventDefault();
            runAction(preset.actions[0]);
        }
    });
    selectScenario();
    new ResizeObserver(()=>showScene({rebase:true,smooth:false})).observe(board);
})();
