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
                    id:items.length, refs, prompt, model, modelIndex,
                    inputIndex:referenceIndex * texts.length + promptIndex,
                    count
                }));
            });
        });
        return {...dimensions(selection),items};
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

    const api = {plan,createQueue,summarize:options => dimensions(inputs(options))};
    if(typeof module === 'object' && module.exports) module.exports = api;
    root.SmartCanvasModules = root.SmartCanvasModules || {};
    root.SmartCanvasModules.canvasBatch = Object.freeze(api);
})(globalThis);
