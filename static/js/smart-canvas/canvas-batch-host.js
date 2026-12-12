/* Smart Canvas adapter for the image batch panel and queue. */
(function installCanvasBatchHost(modules) {
    'use strict';

    let panel;
    const queuedIds = new Set();
    const capability = modules.imageCapabilities;

    function inputs(ids) {
        const candidates = ids ? smartContainer.expand(ids).map(id => nodes.find(node => node.id === id)).filter(Boolean) : nodes;
        const images = new Map();
        const prompts = [];
        for(const node of candidates) {
            if(ids && node.type === 'smart-prompt' && !node.textGenerationPending) {
                const prompt = smartNodeToolbarText(node).trim();
                if(prompt) prompts.push(prompt);
            }
            for(const image of imageRefsOnly(imagesForNode(node),null)) {
                const key = JSON.stringify([image.nodeId || node.id,image.imageIndex ?? '',image.url]);
                if(!images.has(key)) images.set(key,{
                    ...image, key, name:image.name || node.title || tr('smart.kindImage')
                });
            }
        }
        return {images:[...images.values()],prompts};
    }

    function models() {
        const catalog = smartModelCatalog('image');
        return catalog.map(entry => {
            const name = entry.name || entry.model;
            const distinct = catalog.some(other => other !== entry && (other.name || other.model) === name);
            return {...entry,name:distinct ? smartModelSelectionLabel(entry.provider_name || entry.provider_id,name) : name};
        });
    }

    async function capabilities(entries, mode) {
        const operation = mode === 'none' ? 'image.generate' : 'image.edit';
        const values = await Promise.all(entries.map(entry => capability.load(entry.provider_id,entry.model,operation)));
        const common = capability.intersect(values);
        return {
            byId:new Map(entries.map((entry,index) => [entry.id,values[index]])),
            ratios:common.aspect_ratios,
            resolutions:common.resolution_tiers,
            maxCount:Math.min(8,...values.map(value => modules.modelCapabilities.outputCountMaximum(value,4)))
        };
    }

    function runSettings(item, draft, count=item.count) {
        const model = draft.capabilities.byId.get(item.model.id);
        const ratios = model.aspect_ratios;
        const defaultRatio = model.model_capability?.parameters?.aspect_ratio?.default;
        const compatibleRatio = capability.automatic(item.refs,model).ratio
            || (ratios.includes(defaultRatio) ? defaultRatio : ratios.includes('1:1') ? '1:1' : ratios[0]);
        const standard = ratios.includes(draft.ratio) ? draft.ratio : compatibleRatio;
        const resolution = model.resolution_tiers.includes(draft.resolution) ? draft.resolution
            : capability.preferredResolution(model);
        return {
            engine:'api', apiKind:'image',
            provider_id:item.model.provider_id, model:item.model.model,
            ratio:capability.standardToRatioKey(standard) || standard,
            resolution:resolution.toLowerCase(), count
        };
    }

    function anchorFor(batch,draft) {
        const sourceIds = new Set();
        const selected = [...draft.ids,...batch.items.flatMap(item => item.refs.map(ref => ref.nodeId))];
        for(const id of selected) {
            const node = nodes.find(candidate => candidate.id === id);
            if(node) sourceIds.add(smartContainer.groupFor(id)?.id || id);
        }
        if(sourceIds.size) return {kind:'source',sourceNodeIds:[...sourceIds]};
        const point = draft.point || modules.viewportSelection.viewport.center();
        return {kind:'near-point',attachment:'top-left',x:point.x,y:point.y};
    }

    function planOutputs(batch,draft) {
        const sectionBy = draft.layout === 'input' ? 'inputIndex' : 'modelIndex';
        const sections = new Map();
        const targets = new Map();
        for(const item of batch.items) {
            const settings = runSettings(item,draft);
            const size = pendingBoxSize(1,{settings});
            const batchId = uid('canvas-batch');
            const outputs = Array.from({length:item.count}, (_,index) => ({
                id:uid('smart'), type:'smart-image', title:tr('smart.kindImage'), outputKind:'image',
                referenceGenerationKind:'image', generationOutputNode:true, generationBatchId:batchId,
                generationSlotIndex:index, generationSlotCount:item.count,
                batchImage:true, images:[], runPrompt:item.prompt, runSettings:settings,
                x:0, y:0, w:size.w, h:size.h,
                generationMediaW:size.w, generationMediaH:size.h, generationStableOuterSize:true,
                scale:MEDIA_NODE_DEFAULT_SCALE, created_at:Date.now()
            }));
            targets.set(item.id,outputs.map(node => node.id));
            const section = draft.layout === 'group' ? 0 : item[sectionBy];
            if(!sections.has(section)) sections.set(section,[]);
            sections.get(section).push(...outputs);
        }
        const gap = modules.nodeGeometry.nodeGap;
        const collections = [...sections.values()];
        const outputs = collections.flat();
        const cellWidth = Math.max(...outputs.map(node => node.w)) + gap;
        const cellHeight = Math.max(...outputs.map(node => node.h)) + gap;
        const columns = Math.min(5,Math.max(1,Math.ceil(Math.sqrt(outputs.length))));
        let row = 0;
        for(const section of collections) {
            section.forEach((node,index) => {
                node.x = (index % columns) * cellWidth;
                node.y = (row + Math.floor(index / columns)) * cellHeight;
            });
            row += Math.ceil(section.length / columns);
        }
        return {targets,outputs};
    }

    function hasImage(node) {
        return node?.images?.some(image => image?.url);
    }

    function hasUnsettledTask(node) {
        return node.jimengPending || node.pendingTasks?.length;
    }

    function completeOutput(node, result, reason, operationId) {
        if(!node) return {state:'cancelled'};
        if(hasImage(node)) return {state:'succeeded'};
        if(node.generationOperationId !== operationId || hasUnsettledTask(node)) return {state:'recoverable'};
        const error = result?.error || reason || tr('smart.errNoOutImages');
        node.pending = 0;
        node.running = false;
        // The run history remains available through the standard Node surface.
        node.generationFailed = true;
        node.generationFailureReason = error;
        return {state:'failed',error};
    }

    function dockInsets() {
        const dockBounds = smartCanvasDock?.getBoundingClientRect();
        if(!dockBounds?.width || !dockBounds.height) return;
        const canvasBounds = shell.getBoundingClientRect();
        const gap = 8;
        return smartCanvasDock.dataset.position === 'bottom'
            ? {bottom:canvasBounds.bottom - dockBounds.top + gap}
            : {left:dockBounds.right - canvasBounds.left + gap};
    }

    function start(batch,draft,notify) {
        if(!canvasPersistence.online()) throw new Error(tr('smart.syncIncompleteGeneration'));
        const {targets,outputs} = planOutputs(batch,draft);
        canvasMutation.createBatch({
            drafts:outputs,
            intent:{anchor:anchorFor(batch,draft), relation:'downstream', arrangement:'rigid'},
            options:{select:false,render:false,save:false}
        });
        outputs.forEach(node => queuedIds.add(node.id));
        render();
        modules.viewportSelection.viewport.reveal(nodeRect(outputs[0]),{fit:true,padding:40,smooth:true,insets:dockInsets()});

        let groupId = '';
        const placedResults = new Set();
        function groupResults(){
            if(draft.layout !== 'group') return;
            const results = [];
            for(const output of outputs) {
                const node = nodes.find(candidate => candidate.id === output.id);
                if(!hasImage(node) || placedResults.has(node.id)) continue;
                placedResults.add(node.id);
                if(!smartContainer.groupFor(node.id)) results.push(node.id);
            }
            if(!results.length) return;
            if(groupId && nodes.some(node => node.id === groupId)) {
                smartContainer.add(groupId,results,{skipUndo:true,reconcileFrames:true});
            } else {
                const selection = {selectedId,selectedIds,selectedImage};
                const group = smartContainer.group(results,{skipUndo:true,arrange:false,render:false,save:false});
                ({selectedId,selectedIds,selectedImage} = selection);
                if(group) {
                    group.title = tr('smart.batch.results');
                    groupId = group.id;
                }
            }
            render();
            canvasPersistence.schedule();
        }

        function targetNode(item,index) {
            return nodes.find(node => node.id === targets.get(item.id)[index]);
        }
        const queue = modules.canvasBatch.createQueue(batch,{
            concurrency:3,
            onChange(progress) {
                if(!progress.active) groupResults();
                notify();
            },
            async execute(item,indexes) {
                const ids = targets.get(item.id);
                const toSubmit = new Map();
                const outcomes = indexes.map(index => {
                    queuedIds.delete(ids[index]);
                    const node = targetNode(item,index);
                    if(!node) return {state:'cancelled'};
                    if(hasImage(node)) return {state:'succeeded'};
                    if(hasUnsettledTask(node) || node.pending || node.running) return {state:'recoverable'};
                    toSubmit.set(index,node);
                    return null;
                });
                if(!toSubmit.size) return outcomes;
                const targetNodes = [...toSubmit.values()];
                const settings = runSettings(item,draft,targetNodes.length);
                const refs = item.refs;
                const startedAt = nowMs();
                const promptRefs = refs.map(inputReferenceSnapshot);
                targetNodes.forEach((node,index) => {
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
                        prompt:item.prompt, promptText:item.prompt, promptHtml:escapeHtml(item.prompt),
                        promptRefs, settings, createdAt:startedAt
                    });
                });
                render();
                let result;
                let reason = '';
                const operationId = uid('canvas-batch-run');
                try {
                    result = await modules.generationRun.submitImageSlots({
                        targets:targetNodes, prompt:item.prompt, refs, settings, operationId
                    });
                } catch(error) {
                    reason = error?.message || tr('smart.errRunFailed');
                }
                const settled = new Map([...toSubmit.keys()].map((index,position) => [
                    index, completeOutput(targetNode(item,index),result?.slotResults?.[position] || result,reason,operationId)
                ]));
                render();
                canvasPersistence.schedule();
                return outcomes.map((outcome,position) => outcome || settled.get(indexes[position]));
            }
        });
        return {
            ...queue,
            cancel() {
                const ids = queue.cancel().map(({item,index}) => targets.get(item.id)[index]);
                ids.forEach(id => queuedIds.delete(id));
                if(ids.length) canvasMutation.remove({nodeIds:ids,options:{skipUndo:true}});
            }
        };
    }

    function open(context) {
        if(!canvasPersistence.editable()) return;
        panel ||= modules.canvasBatchPanel.create(document.getElementById('smartCanvasBatch'),{
            inputs, models, capabilities, start,
            preferredModel:() => settings,
            preview:image => smartPreviewImgHtml(image,128,'alt="" loading="lazy"'),
            focusCanvas:() => shell.focus({preventScroll:true}),
            reportError:error => toast(error?.message || tr('smart.errRunFailed'),{tone:'danger'}),
            async upload(files) {
                const images = files.filter(file => mediaKindForFile(file) === 'image' && isSupportedUploadFile(file));
                if(!images.length) throw new Error(tr('smart.noCanvasAsset'));
                const uploads = [];
                for(let index = 0; index < images.length; index += SMART_UPLOAD_MAX) {
                    uploads.push(...await uploadFiles(images.slice(index,index + SMART_UPLOAD_MAX)));
                }
                return uploads.map(image => ({...image,key:uid('batch-reference'),checked:true}));
            }
        });
        panel.open(context);
    }

    modules.canvasBatchHost = Object.freeze({
        open,
        queued:nodeId => queuedIds.has(nodeId),
        running:() => Boolean(panel?.running()),
        refreshModels:() => panel?.refreshModels()
    });
})(window.SmartCanvasModules);
