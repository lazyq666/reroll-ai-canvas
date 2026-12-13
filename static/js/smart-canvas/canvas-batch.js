/* Plan image combinations and track each requested output through retries. */
(function installCanvasBatch(root) {
    'use strict';

    function inputs({mode='none', images=[], prompts=[], models=[], count=1}={}) {
        const references = images.filter(image => image?.url);
        const lines = Array.isArray(prompts) ? prompts : prompts.split(/\r\n?|\n/);
        const texts = lines.map(prompt => prompt.trim()).filter(Boolean);
        const effectiveMode = references.length ? mode : 'none';
        const copies = Number.isFinite(Number(count)) ? Math.max(1, Math.floor(Number(count))) : 1;
        return {references,texts,models,mode:effectiveMode,count:copies};
    }

    function dimensions({references,texts,models,mode,count}) {
        const imageFactor = mode === 'each' ? references.length : 1;
        return {mode,count,imageFactor,promptFactor:texts.length,modelFactor:models.length,
            total:imageFactor * texts.length * models.length * count};
    }

    function plan(options) {
        const selection = inputs(options);
        const {references,texts,models,mode,count} = selection;
        const referenceSets = mode === 'each' ? references.map(ref => [ref])
            : [mode === 'group' ? references : []];
        const items = [];
        referenceSets.forEach((refs, referenceIndex) => {
            texts.forEach((prompt, promptIndex) => {
                models.forEach((model, modelIndex) => items.push({
                    id:items.length, refs, prompt, model, referenceIndex, promptIndex, modelIndex,
                    inputIndex:referenceIndex * texts.length + promptIndex,
                    count
                }));
            });
        });
        const factors = [
            {key:'reference',values:referenceSets.map(refs=>refs[0])},
            {key:'prompt',values:texts},
            {key:'model',values:models},
            {key:'copy',values:Array.from({length:count},(_,index)=>index+1)}
        ];
        return {...dimensions(selection),items,factors};
    }

    const FRAME_PAD = 22;
    const FRAME_TOP = 54;
    const FRAME_GAP = 40;
    const CLUSTER_GAP = 12;

    function tracks(sizes,gap) {
        let span = 0;
        const offsets = sizes.map(size => {
            const offset = span;
            span += size + gap;
            return offset;
        });
        return {offsets,span:span-gap};
    }

    function layout(batch,measure,{columnGap=64,minFrameWidth=240,minFrameHeight=160}={}) {
        const active = batch.factors.filter(factor=>factor.values.length>1);
        const slots = batch.items.flatMap(item=>Array.from({length:item.count},(_,index)=>{
            const {w,h} = measure(item,index);
            const indices = {reference:item.referenceIndex,prompt:item.promptIndex,model:item.modelIndex,copy:index};
            return {itemId:item.id,index,w,h,coordinates:active.map(({key})=>indices[key])};
        }));
        if(active.length<2 || !slots.length){
            let y = 0;
            return {frames:[],slots:slots.map(({itemId,index,h})=>{
                const slot = {itemId,index,x:0,y};
                y += h+columnGap;
                return slot;
            })};
        }

        const byColumn = active.length===2;
        const clustered = active.length===4;
        const partition = active[byColumn ? 1 : 2];
        const rows = Array(active[0].values.length).fill(0);
        // Two factors give each column its own frame. In a grid, all frames
        // share the width of each corresponding column and height of each row.
        const columns = Array(active[1].values.length).fill(0);
        const cells = new Map();
        for(const slot of slots){
            const [row,column,section=column] = slot.coordinates;
            const address = `${section}/${row}/${column}`;
            if(!cells.has(address)) cells.set(address,{section,row,column,w:0,slots:[]});
            const cell = cells.get(address);
            slot.offset = cell.w + (cell.slots.length ? CLUSTER_GAP : 0);
            cell.w = slot.offset + slot.w;
            cell.slots.push(slot);
            rows[row] = Math.max(rows[row],slot.h);
            columns[column] = Math.max(columns[column],cell.w);
        }

        const rowTracks = tracks(rows,clustered ? 36 : 28);
        const columnTracks = tracks(columns,clustered ? 44 : 28);
        let x = 0;
        const frames = partition.values.map((value,index)=>{
            const width = byColumn ? columns[index] : columnTracks.span;
            const frame = {factor:partition.key,value,x,y:0,members:[],
                w:Math.max(minFrameWidth,width+2*FRAME_PAD),
                h:Math.max(minFrameHeight,rowTracks.span+FRAME_TOP+FRAME_PAD)};
            x += frame.w+FRAME_GAP;
            return frame;
        });
        for(const {section,row,column,w,slots:cellSlots} of cells.values()){
            const frame = frames[section];
            const cellX = frame.x + FRAME_PAD + (byColumn ? 0 : columnTracks.offsets[column]);
            const rowY = FRAME_TOP + rowTracks.offsets[row];
            for(const slot of cellSlots){
                slot.x = cellX + Math.round((columns[column]-w)/2) + slot.offset;
                slot.y = rowY + Math.round((rows[row]-slot.h)/2);
                frame.members.push({itemId:slot.itemId,index:slot.index});
            }
        }
        return {frames,slots:slots.map(({itemId,index,x,y})=>({itemId,index,x,y}))};
    }

    function createQueue(batch, {execute, onChange=()=>{}, concurrency=3, initial=()=>null}={}) {
        const entries = batch.items.map(item => ({
            item,
            outputs:Array.from({length:item.count}, (_,index) => initial(item,index) || {state:'queued',error:''})
        }));
        const limit = Math.max(1, Math.floor(concurrency) || 1);
        let active = null;

        function snapshot() {
            const progress = {active:Boolean(active), total:batch.total, queued:0, running:0,
                succeeded:0, failed:0, cancelled:0, recoverable:0, failures:[]};
            for(const {item,outputs} of entries) {
                const failed = [];
                outputs.forEach((output,index) => {
                    progress[output.state] += 1;
                    if(output.state === 'failed') failed.push({index,error:output.error});
                });
                if(failed.length) progress.failures.push({item, outputs:failed, error:failed[0].error});
            }
            return progress;
        }

        function emit() {
            onChange(snapshot());
        }

        async function process(entry, indexes) {
            const {item, outputs} = entry;
            indexes.forEach(index => { outputs[index] = {state:'running',error:''}; });
            emit();
            let results;
            let reason = '';
            try {
                results = await execute(item,indexes);
            } catch(error) {
                reason = error?.message || String(error);
            }
            indexes.forEach((index, position) => {
                const result = results?.[position];
                const state = ['succeeded','recoverable','cancelled'].includes(result?.state) ? result.state : 'failed';
                outputs[index] = {state,error:state === 'failed' ? result?.error || reason : ''};
            });
            emit();
        }

        function start() {
            if(active) return active;
            let cursor = 0;
            async function worker() {
                while(cursor < entries.length) {
                    const entry = entries[cursor++];
                    const indexes = entry.outputs.flatMap((output,index) => output.state === 'queued' ? [index] : []);
                    if(indexes.length) await process(entry,indexes);
                }
            }
            active = Promise.resolve().then(() =>
                Promise.all(Array.from({length:Math.min(limit,entries.length)}, worker))
            ).finally(() => {
                active = null;
                emit();
            });
            emit();
            return active;
        }
        function cancel() {
            const cancelled = [];
            for(const {item,outputs} of entries) {
                outputs.forEach((output,index) => {
                    if(output.state !== 'queued') return;
                    output.state = output.retry ? 'failed' : 'cancelled';
                    if(!output.retry) cancelled.push({item,index});
                });
            }
            emit();
            return cancelled;
        }
        function retry(itemId) {
            if(active) return active;
            let hasFailures = false;
            for(const {item,outputs} of entries) {
                if(itemId != null && item.id !== itemId) continue;
                outputs.forEach(output => {
                    if(output.state !== 'failed') return;
                    output.state = 'queued';
                    output.retry = true;
                    hasFailures = true;
                });
            }
            return hasFailures ? start() : Promise.resolve();
        }
        return {start,snapshot,cancel,retry};
    }

    const api = {plan,layout,createQueue,summarize:options => dimensions(inputs(options))};
    if(typeof module === 'object' && module.exports) module.exports = api;
    root.SmartCanvasModules = root.SmartCanvasModules || {};
    root.SmartCanvasModules.canvasBatch = Object.freeze(api);
})(globalThis);
