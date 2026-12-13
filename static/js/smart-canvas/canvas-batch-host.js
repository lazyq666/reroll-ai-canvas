/* Smart Canvas image batch graph and execution. */
(function installCanvasBatchHost(modules) {
    'use strict';

    const runs = new Map();
    const queued = new Set();
    const capability = modules.imageCapabilities;
    const text = key => tr(`smart.batch.${key}`);
    const format = (key, values) => trf(`smart.batch.${key}`, values);
    const byId = id => nodes.find(node => node.id === id);
    const modelKey = model => encodeURIComponent(JSON.stringify([model.provider_id,model.model]));

    function accepts(source,target) {
        return Boolean(source && (isSmartImageNode(source) || ['smart-prompt','smart-group'].includes(source.type))
            && (!target || source.id !== target.id && source.generationBatchSourceNodeId !== target.id));
    }

    function catalog() {
        return [...new Map(smartModelCatalog('image').map(entry => {
            const id = modelKey(entry);
            return [id,{...entry,id,name:entry.name || entry.model,provider_name:entry.provider_name || entry.provider_id}];
        })).values()];
    }

    function create({ids=[],point=null}={}) {
        if(!canvasPersistence.editable()) return null;
        const selected = new Set(ids);
        const sources = nodes.filter(node => selected.has(node.id) && accepts(node)
            && !selected.has(smartContainer.groupFor(node.id)?.id));
        const sourceNodeIds = sources.map(node => node.id);
        const entries = catalog();
        const preferred = entries.find(model => model.provider_id === settings.provider_id && model.model === settings.model) || entries[0];
        const node = {
            id:uid('batch'),type:'smart-batch',title:text('title'),x:0,y:0,w:440,h:280,created_at:Date.now(),
            batchConfig:{models:preferred ? [modelKey(preferred)] : [],prompt:'',references:[],mode:'each',ratio:'adaptive',resolution:'1K',count:1}
        };
        const anchor = point ? {kind:'point',attachment:'top-left',x:point.x,y:point.y}
            : sources.length ? {kind:'source',sourceNodeIds} : {kind:'near-point',...modules.viewportSelection.viewport.center()};
        const [created] = canvasMutation.createBatch({
            drafts:[node],intent:{anchor,relation:point ? 'free' : 'downstream',arrangement:'single'},
            connections:sources.map(from => ({fromId:from.id,toId:node.id,input:true})),
            options:{reveal:false}
        });
        if(created) reveal(created,[created]);
        return created;
    }

    function config(node) {
        return {models:[],prompt:'',references:[],mode:'each',ratio:'adaptive',resolution:'1K',count:1,...node.batchConfig};
    }

    function configure(node,changes) {
        if(!node || !canvasPersistence.editable()) return;
        node.batchConfig = {...config(node),...changes};
        canvasPersistence.schedule();
        render({nodeIds:[node.id],syncVirtualization:false});
    }

    function selection(node) {
        const saved = config(node);
        const images = new Map(saved.references.filter(ref => ref?.url).map(ref => [ref.key,ref]));
        const prompts = new Map();
        for(const connection of upstreamConnectionsForKinds(node,['input'])){
            const source = byId(connection.from);
            if(!accepts(source,node)) continue;
            const members = smartContainer.isGroup(source)
                ? smartContainer.expand([source.id]).slice(1).map(byId) : [source];
            for(const member of members){
                if(!accepts(member,node)) continue;
                if(member.type === 'smart-prompt' && !member.textGenerationPending){
                    const prompt = smartNodeToolbarText(member).trim();
                    if(prompt) prompts.set(member.id,prompt);
                }
                if(!isSmartImageNode(member)) continue;
                const refs = member === source ? outputImagesForConnection(connection) : outputImagesForNode(member);
                for(const ref of imageRefsOnly(refs,null)){
                    const key = JSON.stringify([member.id,ref.imageIndex ?? '',ref.url]);
                    images.set(key,{...ref,key,name:ref.name || member.title || tr('smart.kindImage')});
                }
            }
        }
        const models = catalog().filter(model => saved.models.includes(model.id));
        const connectedPrompts = [...prompts.values()];
        return {
            images:[...images.values()],
            connectedPrompts,
            prompts:[...connectedPrompts,...String(saved.prompt).split(/\r\n?|\n/)],
            models,
            count:saved.count,
            mode:images.size > 1 ? saved.mode : 'each'
        };
    }

    async function capabilities(entries, hasReferences) {
        const operation = hasReferences ? 'image.edit' : 'image.generate';
        const values = await Promise.all(entries.map(entry => capability.load(entry.provider_id,entry.model,operation)));
        const common = capability.intersect(values);
        const limits = values.map(value => Number(value.model_capability?.inputs?.image?.maximum))
            .filter(value => Number.isFinite(value));
        return {
            byId:new Map(entries.map((entry,index) => [entry.id,values[index]])),
            ratios:common.aspect_ratios,resolutions:common.resolution_tiers,
            referenceLimit:limits.length ? Math.min(...limits) : Infinity,
            maxCount:Math.min(8,...values.map(value => modules.modelCapabilities.outputCountMaximum(value,4)))
        };
    }

    function runSettings(item, options, caps) {
        const model = caps.byId.get(item.model.id);
        const ratios = model.aspect_ratios;
        const defaultRatio = model.model_capability?.parameters?.aspect_ratio?.default;
        const compatible = [defaultRatio,'1:1'].find(ratio => ratios.includes(ratio)) || ratios[0];
        const ratio = ratios.includes(options.ratio) ? options.ratio : capability.automatic(item.refs,model).ratio || compatible;
        const resolution = model.resolution_tiers.includes(options.resolution) ? options.resolution : capability.preferredResolution(model);
        return {
            engine:'api',apiKind:'image',provider_id:item.model.provider_id,provider_name:item.model.provider_name,
            model:item.model.model,ratio:capability.standardToRatioKey(ratio) || ratio,
            resolution:String(resolution || '').toLowerCase(),count:item.count
        };
    }

    function formula(summary,{compact=false}={}) {
        const {mode,imageFactor,promptFactor,modelFactor,count,total} = summary;
        if(compact){
            const images = mode === 'group' ? text('groupInput') : mode === 'each' ? imageFactor : '';
            return format('formula',{factors:[images,promptFactor,modelFactor,count>1 ? count : ''].filter(Boolean).join('×'),total});
        }
        const factor = (key,value) => format(value === 1 ? key + 'Number' : key + 'Numbers',{count:value});
        const images = mode === 'group' ? text('groupInput') : mode === 'each' ? factor('image',imageFactor) : '';
        return format('formula',{factors:[images,factor('prompt',promptFactor),factor('model',modelFactor),count > 1 ? count : '']
            .filter(Boolean).join(' × '),total});
    }

    function lastOutputs(source) {
        const runId = source.batchLastRun?.id;
        return runId ? nodes.filter(node => node.batchImage && node.generationBatchId === runId
            && node.generationBatchSourceNodeId === source.id).sort((left,right)=>
                left.batchCombination-right.batchCombination
                || (left.batchRepeatIndex ?? left.generationSlotIndex)-(right.batchRepeatIndex ?? right.generationSlotIndex)) : [];
    }

    function hasImage(node) {
        return node?.images?.some(image => image?.url);
    }

    function hasUnsettledTask(node) {
        return node.pendingTasks?.length || node.jimengPending || modules.localGenerationSubmissions?.forNode(node);
    }

    function storedOutput(node) {
        if(hasImage(node)) return {state:'succeeded'};
        if(hasUnsettledTask(node)) return {state:'recoverable'};
        if(node.generationFailed) return {state:'failed',error:node.generationFailureReason};
        return {state:'cancelled'};
    }

    function restoredItems(source) {
        const items = new Map();
        for(const output of lastOutputs(source)){
            const id = output.batchCombination;
            if(!items.has(id)){
                const snapshot = output.generationInputSnapshot;
                const settings = snapshot?.settings || output.runSettings || {};
                const model = smartCatalogEntry('image',settings.provider_id,settings.model);
                items.set(id,{
                    id,refs:snapshot?.refs || output.runInputRefs || output.runPromptRefs || [],
                    prompt:snapshot?.prompt || output.runModelPrompt || output.runPrompt || '',
                    model:{...model,name:model?.name || settings.model,provider_id:settings.provider_id,
                        provider_name:model?.provider_name || settings.provider_name || settings.provider_id},
                    settings,outputs:[],initial:[]
                });
            }
            const item = items.get(id);
            item.outputs.push(output.id);
            item.initial.push(storedOutput(output));
        }
        return [...items.values()].map(item => ({...item,count:item.outputs.length}));
    }

    function state(source) {
        const last = source.batchLastRun;
        if(!last) return null;
        const run = runs.get(source.id);
        if(run?.id === last.id){
            const progress = run.snapshot();
            if(progress.active || !progress.recoverable) return progress;
        }
        const outputs = lastOutputs(source);
        const statuses = outputs.map(storedOutput);
        const failed = statuses.filter(item => item.state === 'failed').length;
        const failures = failed ? restoredItems(source).flatMap(item => {
            const outputs = item.initial.flatMap((output,index) =>
                output.state === 'failed' ? [{index,error:output.error}] : []);
            return outputs.length ? [{item,outputs,error:outputs[0].error}] : [];
        }) : [];
        return {
            total:last.total,succeeded:statuses.filter(item => item.state === 'succeeded').length,
            cancelled:last.total - outputs.length + statuses.filter(item => item.state === 'cancelled').length,
            failed,recoverable:statuses.filter(item => item.state === 'recoverable').length,failures
        };
    }

    function progressText(progress) {
        return [format('complete',{done:progress.succeeded,total:progress.total}),
            progress.cancelled ? format('cancelled',{count:progress.cancelled}) : '',
            progress.recoverable ? format('recoverable',{count:progress.recoverable}) : ''].filter(Boolean).join(' · ');
    }

    function failureTitle({item,outputs,error}) {
        const output = byId(item.outputs[outputs[0].index]);
        const category = output?.generationRunFeedback?.reasonCategories?.[0];
        const feedback = modules.generationFailureFeedback;
        if(feedback.rules.some(rule => rule.category === category)) return tr(`smart.error.${category}.title`);

        // Some saved batches only have the provider adapter's error string.
        const technicalError = String(error || '');
        const httpStatus = technicalError.match(/^[^\n]{0,160}?[（(]HTTP ([45]\d{2})[）)]\s*[：:]/i)?.[1];
        return tr(feedback.classify({technicalError,httpStatus,providerId:item.model.provider_id}).titleKey);
    }

    function modelMarkup(model) {
        const provider = model.provider_name || model.provider_id;
        return '<span class="canvas-batch-model" title="' + escapeAttr(smartModelSelectionLabel(provider,model.name)) + '">'
            + smartModelProviderIconMarkup(model.provider_id,provider)
            + '<span>' + escapeHtml(model.name) + '</span><small>' + escapeHtml(provider) + '</small></span>';
    }

    function reveal(source,outputs) {
        const bounds = shell.getBoundingClientRect();
        const dock = smartCanvasDock?.getBoundingClientRect();
        const back = shell.querySelector('.smart-back')?.getBoundingClientRect();
        const insets = {};
        if(back?.height) insets.top = back.bottom - bounds.top + 8;
        if(dock?.width && dock.height){
            if(smartCanvasDock.dataset.position === 'bottom') insets.bottom = bounds.bottom - dock.top + 8;
            else if(smartCanvasDock.dataset.position === 'right') insets.right = bounds.right - dock.left + 8;
            else insets.left = dock.right - bounds.left + 8;
        }
        const map = minimap?.getBoundingClientRect();
        if(map?.width && map.height){
            if(outputs.length === 1 && outputs[0] === source){
                const rect = nodeRect(source);
                if(bounds.left+viewport.x+(rect.x+rect.width)*viewport.scale > map.left-8
                    && bounds.top+viewport.y+(rect.y+rect.height)*viewport.scale > map.top-8){
                    insets.bottom = Math.max(insets.bottom || 0,bounds.bottom-map.top+8);
                }
            } else {
                insets.bottom = Math.max(insets.bottom || 0,bounds.bottom-map.top+8);
            }
        }
        modules.viewportSelection.viewport.revealNodes({
            sourceNodeId:source.id,nodeIds:outputs.map(node => node.id),insets,
            // Keep the in-card cancel control clear of the dock when the
            // current batch and its source can fit together on a narrow screen.
            contextMinScale:bounds.width<=480 ? .09 : undefined
        });
    }

    function createRun(source,id,items,total) {
        const completed = items.reduce((sum,item) => sum + item.outputs.length,0);
        function snapshot(){
            const progress = queue.snapshot();
            return {...progress,cancelled:progress.cancelled + total - completed};
        }
        const queue = modules.canvasBatch.createQueue({items,total},{
            initial:(item,index) => item.initial?.[index],
            onChange() { render({nodeIds:[source.id],syncVirtualization:false}); },
            async execute(item,indexes) {
                const submitting = new Map();
                const outcomes = indexes.map(index => {
                    const id = item.outputs[index];
                    queued.delete(id);
                    const node = byId(id);
                    if(!node || byId(source.id)?.batchLastRun?.id !== node.generationBatchId) return {state:'cancelled'};
                    if(hasImage(node)) return {state:'succeeded'};
                    if(hasUnsettledTask(node) || node.pending || node.running) return {state:'recoverable'};
                    submitting.set(index,node);
                    return null;
                });
                if(!submitting.size) return outcomes;
                const settings = {...item.settings,count:submitting.size};
                const targets = [...submitting.values()];
                const startedAt = nowMs();
                targets.forEach((node,index) => {
                    node.pending = 1;
                    node.runStartedAt = startedAt;
                    node.runTimerHidden = false;
                    node.generationSlotIndex = index;
                    node.generationSlotCount = targets.length;
                    delete node.generationFailed;
                    delete node.generationFailureReason;
                    delete node.generationRunFeedback;
                    delete node.runFinishedAt;
                    delete node.runElapsedMs;
                    attachRunMeta(node,{
                        prompt:item.prompt,promptText:item.prompt,promptHtml:escapeHtml(item.prompt),
                        promptRefs:item.refs.map(inputReferenceSnapshot),settings,createdAt:startedAt
                    });
                });
                render();
                const operationId = uid('canvas-batch-run');
                let result;
                let reason = '';
                try {
                    result = await modules.generationRun.submitImageSlots({
                        targets,prompt:item.prompt,refs:item.refs,settings,operationId
                    });
                } catch(error) {
                    reason = error?.message || tr('smart.errRunFailed');
                }
                [...submitting.keys()].forEach((index,position) => {
                    const node = byId(item.outputs[index]);
                    let outcome = storedOutput(node || {});
                    if(!node) outcome = {state:'cancelled'};
                    else if(!hasImage(node) && (hasUnsettledTask(node) || node.generationOperationId !== operationId && !reason)){
                        outcome = {state:'recoverable'};
                    } else if(!hasImage(node)){
                        const error = result?.slotResults?.[position]?.error || result?.error || reason || tr('smart.errNoOutImages');
                        Object.assign(node,{pending:0,running:false,generationFailed:true,generationFailureReason:error});
                        outcome = {state:'failed',error};
                    }
                    outcomes[indexes.indexOf(index)] = outcome;
                });
                render();
                canvasPersistence.schedule();
                return outcomes;
            }
        });
        return {
            id,snapshot,start:queue.start,retry:queue.retry,
            cancel(){
                const ids = queue.cancel().map(({item,index}) => item.outputs[index]);
                ids.forEach(id => queued.delete(id));
                const cancelled = new Set(ids);
                nodes.filter(node=>node.batchPartition && node.generationBatchId===id
                    && node.items?.length && node.items.every(member=>cancelled.has(member)))
                    .forEach(frame=>ids.push(frame.id));
                if(ids.length){
                    canvasPersistence.sealGeneration();
                    canvasMutation.remove({nodeIds:ids,options:{skipUndo:true,save:false}});
                    canvasPersistence.sealGeneration({batchCancellation:true});
                }
            }
        };
    }

    function frameTitles(frames) {
        if(!frames.length) return [];
        const available = Math.min(...frames.map(frame=>frame.w))-108;
        const limit = Math.max(10,Math.min(46,Math.floor(available/14)));
        const labels = frames.map(({factor,value}) => {
            if(factor === 'copy') return format('copyTitle',{number:value});
            if(factor === 'model') return value.name || value.model;
            return String(factor === 'reference' ? value?.name || tr('smart.kindImage') : value)
                .replace(/\s+/g,' ').trim();
        });
        const shorten = (label,limit) => {
            const characters = Array.from(label);
            return characters.length > limit ? characters.slice(0,limit-1).join('').trimEnd()+'…' : label;
        };
        const candidates = labels.map((label,index) => {
            const {factor,value} = frames[index];
            return factor === 'model' && labels.indexOf(label)!==labels.lastIndexOf(label)
                ? `${value.provider_name || value.provider_id} · ${label}` : label;
        }).map(label=>shorten(label,limit));
        const used = new Set();
        return candidates.map(label=>{
            let result = label;
            for(let number=2;used.has(result);number++){
                const prefix = `${number} · `;
                result = prefix+shorten(label,limit-prefix.length);
            }
            used.add(result);
            return result;
        });
    }

    function start(source,input,caps,options) {
        if(!canvasPersistence.online()) throw new Error(tr('smart.syncIncompleteGeneration'));
        if(state(source)?.active) return;
        const batch = modules.canvasBatch.plan(input);
        if(!batch.total) return;
        const runId = uid('canvas-batch');
        const identity = {generationBatchId:runId,generationBatchSourceNodeId:source.id,created_at:Date.now()};
        const slotDrafts = [];
        const items = batch.items.map(item => {
            const settings = runSettings(item,options,caps);
            const size = pendingBoxSize(1,{settings,refs:item.refs});
            const refs = item.refs.map(inputReferenceSnapshot);
            const slots = Array.from({length:item.count}, (_,index) => ({
                ...identity,id:uid('smart'),type:'smart-image',title:tr('smart.kindImage'),
                outputKind:'image',referenceGenerationKind:'image',generationOutputNode:true,
                generationSlotIndex:index,generationSlotCount:item.count,batchCombination:item.id,batchRepeatIndex:index,
                batchImage:true,images:[],runPrompt:item.prompt,runModelPrompt:item.prompt,runPromptRefs:refs,runSettings:settings,
                x:0,y:0,w:size.w,h:size.h,generationMediaW:size.w,generationMediaH:size.h,
                generationStableOuterSize:true,scale:MEDIA_NODE_DEFAULT_SCALE
            }));
            slotDrafts.push(slots);
            return {...item,settings,outputs:slots.map(node=>node.id)};
        });
        const layout = modules.canvasBatch.layout(batch,(item,index)=>slotDrafts[item.id][index],{
            columnGap:modules.nodeGeometry.nodeGap,minFrameWidth:SMART_FRAME_MIN_WIDTH,minFrameHeight:SMART_FRAME_MIN_HEIGHT
        });
        layout.slots.forEach(({itemId,index,x,y})=>Object.assign(slotDrafts[itemId][index],{x,y}));
        const titles = frameTitles(layout.frames);
        const frames = layout.frames.map(({x,y,w,h,members},index)=>({
            ...identity,id:uid('frame'),type:'smart-frame',batchPartition:true,title:titles[index],
            x,y,w,h,frameColor:SMART_FRAME_DEFAULT_COLOR,
            items:members.map(({itemId,index})=>slotDrafts[itemId][index].id)
        }));
        const outputs = slotDrafts.flat();
        const drafts = [...frames,...outputs];
        canvasPersistence.sealGeneration();
        canvasMutation.createBatch({
            drafts,
            intent:{anchor:{kind:'source',sourceNodeId:source.id},relation:'downstream',
                arrangement:frames.length ? 'partitioned-batch' : 'vertical-batch'},
            connections:(frames.length ? frames : [outputs[0]])
                .map(output => ({fromId:source.id,toId:output.id,kind:'flow',exact:true})),
            options:{select:false,render:false,save:false}
        });
        source.batchLastRun = {id:runId,total:batch.total};
        canvasPersistence.sealGeneration();
        outputs.forEach(node => queued.add(node.id));
        const run = createRun(source,runId,items,batch.total);
        runs.set(source.id,run);
        render();
        canvasPersistence.schedule();
        reveal(source,drafts);
        return run.start();
    }

    function retry(source,itemId) {
        if(!canvasPersistence.online() || !source.batchLastRun) return;
        const {id,total} = source.batchLastRun;
        let run = runs.get(source.id);
        const progress = run?.snapshot();
        if(run?.id !== id || (progress.recoverable && !progress.active)){
            run = createRun(source,id,restoredItems(source),total);
            runs.set(source.id,run);
        }
        return run.retry(itemId);
    }

    function refreshSources(source) {
        const affected = new Set([source.id,smartContainer.groupFor(source.id)?.id]);
        const targets = (canvas?.connections || []).filter(connection => affected.has(connection.from)
            && byId(connection.to)?.type === 'smart-batch').map(connection => connection.to);
        if(targets.length) render({nodeIds:targets,syncVirtualization:false});
    }

    modules.canvasBatchHost = Object.freeze({
        accepts,create,config,configure,catalog,selection,capabilities,formula,state,progressText,failureTitle,
        modelMarkup,start,retry,refreshSources,revealEditor:source=>reveal(source,[source]),
        outputs:source => lastOutputs(source).filter(hasImage).flatMap(imagesForNode),
        queued:id => queued.has(id),
        cancel:source => runs.get(source.id)?.cancel(),
        running:() => [...runs.values()].some(run => run.snapshot().active)
    });
})(window.SmartCanvasModules);
