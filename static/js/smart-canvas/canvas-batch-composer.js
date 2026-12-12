/* Batch authoring in the selected Node's shared Smart Canvas Composer. */
(function installCanvasBatchComposer(modules) {
    'use strict';

    const host = modules.canvasBatchHost;
    const text = key => tr(`smart.batch.${key}`);
    const format = (key, values) => trf(`smart.batch.${key}`,values);
    const part = name => composer.querySelector('[data-batch-' + name + ']');
    const action = name => composer.querySelector('[data-batch-action="' + name + '"]');
    let editor;
    let bound = false;

    function showError(message='') {
        part('error').textContent = message;
        part('error').hidden = !message;
    }

    function disclosure(name,partName,open) {
        part(partName).hidden = !open;
        action(name).setAttribute('aria-expanded',String(open));
    }

    function position() {
        if(!editor) return;
        const dock = smartCanvasDock?.getBoundingClientRect();
        const canvasBox = shell.getBoundingClientRect();
        const rootFontSize = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
        const margin = 14;
        const offset = smartCanvasDock?.dataset.position === 'left' && dock?.width
            ? Math.max(margin,dock.right - canvasBox.left + 8) : margin;
        const right = smartCanvasDock?.dataset.position === 'right' && dock?.width
            ? Math.max(margin,canvasBox.right - dock.left + 8) : margin;
        const bottom = smartCanvasDock?.dataset.position === 'bottom' && dock?.height
            ? Math.max(margin,canvasBox.bottom - dock.top + 8) : margin;
        const usableWidth = canvasBox.width - offset - right;
        const width = Math.max(0,Math.min(48*rootFontSize,usableWidth));
        const left = offset + Math.max(0,(usableWidth-width)/2);
        Object.assign(composer.style,{
            width:width+'px',left:canvasBox.left+left+'px',bottom:(innerHeight-canvasBox.bottom+bottom)+'px',
            top:'auto',visibility:'visible'
        });
    }

    function effective(node, caps) {
        const saved = host.config(node);
        const ratios = [...new Set(['adaptive',...(caps?.ratios || [])])];
        const resolutions = caps?.resolutions || [];
        const ratio = ratios.includes(saved.ratio) ? saved.ratio : 'adaptive';
        const resolution = resolutions.includes(saved.resolution) ? saved.resolution
            : resolutions.find(value => value === '1K') || resolutions[0] || 'auto';
        const maximum = caps?.maxCount || 1;
        const count = Math.min(maximum,Math.max(1,Number(saved.count) || 1));
        return {ratios,resolutions,ratio,resolution,maximum,count};
    }

    function updateCapabilities(input) {
        const current = editor;
        const key = JSON.stringify([input.images.length > 0,input.models.map(model => model.id)]);
        if(current.key === key) return;
        current.key = key;
        current.capabilities = null;
        if(!input.models.length) return;
        host.capabilities(input.models,input.images.length > 0).then(caps => {
            if(editor !== current || editor.key !== key) return;
            editor.capabilities = caps;
            update(composerSelection());
        }).catch(error => {
            if(editor === current && editor.key === key) showError(error.message || text('loadFailed'));
        });
    }

    function composerSelection() {
        const node = modules.viewportSelection.selection.node();
        return node?.type === 'smart-batch' ? node : null;
    }

    function renderParams(node) {
        if(!editor || editor.id !== node.id) return;
        const {ratio,ratios,resolution,resolutions,maximum,count} = effective(node,editor.capabilities);
        const entries = host.catalog();
        const selected = host.config(node).models.filter(id => entries.some(entry => entry.id === id));
        const locale = document.documentElement.lang;
        const catalogKey = JSON.stringify([locale,entries]);
        if(editor.catalogKey !== catalogKey || !dynamicParams.querySelector('[data-batch-sizes]')){
            editor.catalogKey = catalogKey;
            editor.sizeKey = '';
            dynamicParams.classList.remove('video-flow');
            dynamicParams.innerHTML = renderCatalogModelControl('image',{entries,selected})
                + '<div class="canvas-batch-sizes" data-batch-sizes></div>';
        }
        const models = dynamicParams.querySelector('[data-smart-select-param="batchModels"]');
        if(JSON.stringify(models.value) !== JSON.stringify(selected)) models.value = selected;
        const sizeKey = JSON.stringify([locale,ratios,resolutions,maximum,Boolean(editor.capabilities)]);
        if(editor.sizeKey !== sizeKey){
            editor.sizeKey = sizeKey;
            dynamicParams.querySelector('[data-batch-sizes]').innerHTML =
                '<ic-generation-settings-picker class="generation-settings-picker" data-batch-size-picker'
                + ' label="' + escapeAttr(tr('smart.sizeSelection')) + '" ratio="' + escapeAttr(ratio) + '"'
                + ' ratio-presets="' + escapeAttr(ratios.join(',')) + '" resolution="' + escapeAttr(resolution) + '"'
                + ' resolutions="' + escapeAttr(resolutions.join(',') || 'auto') + '"'
                + ' ratio-label="' + escapeAttr(text('ratio')) + '" resolution-label="' + escapeAttr(text('resolution')) + '"'
                + ' adaptive-label="' + escapeAttr(text('autoRatio')) + '" resolution-auto-label="' + escapeAttr(text('modelDefault')) + '"'
                + ' hide-quality' + (editor.capabilities ? '' : ' disabled') + '></ic-generation-settings-picker>'
                + renderCountVisualControl({count,maximum});
        }
        const sizes = dynamicParams.querySelector('[data-batch-size-picker]');
        if(sizes.ratio !== ratio) sizes.ratio = ratio;
        if(sizes.resolution !== resolution) sizes.resolution = resolution;
        const copies = dynamicParams.querySelector('[data-smart-select-param="count"]');
        if(copies.value !== String(count)) copies.value = String(count);
    }

    function paintImages(input,node) {
        const uploads = new Set(host.config(node).references.map(ref => ref.key));
        const key = JSON.stringify(input.images.map(image => [image.key,image.name,uploads.has(image.key)]));
        if(key !== editor.imageKey){
            editor.imageKey = key;
            part('images').innerHTML = input.images.map(image =>
                '<span class="canvas-batch-thumb" title="' + escapeAttr(image.name) + '">'
                + smartPreviewImgHtml(image,128,'alt="" loading="lazy"')
                + (uploads.has(image.key) ? '<ic-icon-button size="xs" hierarchy="quiet" icon="close" type="button" label="'
                    + escapeAttr(format('removeImage',{name:image.name})) + '" data-batch-remove="' + escapeAttr(image.key) + '"></ic-icon-button>' : '')
                + '</span>').join('');
        }
        part('modes').hidden = input.images.length < 2;
        part('modes').querySelectorAll('[data-batch-mode]').forEach(button => {
            button.pressed = button.dataset.batchMode === input.mode;
        });
    }

    function paintChoices(node,input) {
        const term = part('search').value.trim().toLocaleLowerCase();
        const selected = new Set(input.images.map(image => image.nodeId));
        const items = nodes.filter(source => isSmartImageNode(source) && host.accepts(source,node) && !selected.has(source.id))
            .map(source => ({source,image:outputImagesForNode(source).find(image => image?.url && mediaKindForItem(image) === 'image')}))
            .filter(({source,image}) => image && String(image.name || source.title || '').toLocaleLowerCase().includes(term));
        part('choices').innerHTML = items.map(({source,image}) =>
            '<button type="button" class="canvas-batch-choice" data-batch-source="' + escapeAttr(source.id) + '">'
            + smartPreviewImgHtml(image,128,'alt="" loading="lazy"') + '<span>' + escapeHtml(image.name || source.title || tr('smart.kindImage'))
            + '</span></button>').join('') || escapeHtml(text('noImages'));
    }

    function paintRun(node) {
        const progress = host.state(node);
        part('results').hidden = !progress;
        if(!progress) return;
        part('status').textContent = host.progressText(progress);
        part('progress').max = progress.total;
        part('progress').value = progress.succeeded;
        action('cancel').hidden = !progress.active || !progress.queued;
        action('failures').hidden = !progress.failed;
        part('failure-count').textContent = format('failed',{count:progress.failed});
        action('retry-all').hidden = Boolean(progress.active);
        if(!progress.failed) disclosure('failures','failures',false);
        if(part('failures').hidden) return;
        const failureHtml = progress.failures.map(({item,outputs,error}) => {
            const model = smartModelSelectionLabel(item.model.provider_name,item.model.name);
            return '<li><span><strong>' + escapeHtml(item.prompt) + '</strong><span>'
                + escapeHtml(model) + ' · ' + escapeHtml(format('failed',{count:outputs.length})) + '</span><span class="canvas-batch-error">'
                + escapeHtml(error || tr('smart.errNoOutImages')) + '</span></span>'
                + (progress.active ? '' : '<ic-button size="xs" type="button" hierarchy="secondary" data-batch-retry="'
                    + item.id + '" aria-label="' + escapeAttr(format('retryItem',{model,prompt:item.prompt})) + '">'
                    + escapeHtml(text('retry')) + '</ic-button>') + '</li>';
        }).join('');
        if(part('failure-list')._batchMarkup !== failureHtml){
            part('failure-list')._batchMarkup = failureHtml;
            part('failure-list').innerHTML = failureHtml;
        }
    }

    function update(node) {
        if(!node){
            if(editor){
                editor = null;
                delete composer.dataset.batchNode;
                composer.style.bottom = '';
                dynamicParams.replaceChildren();
            }
            return;
        }
        if(!bound) bind();
        if(editor?.id !== node.id){
            editor = {id:node.id};
            composer.dataset.batchNode = node.id;
            disclosure('pick','picker',false);
            disclosure('failures','failures',false);
            showError();
        }
        const config = host.config(node);
        if(part('prompt').value !== config.prompt && !editor.composing) part('prompt').value = config.prompt;
        const input = host.selection(node);
        updateCapabilities(input);
        const current = effective(node,editor.capabilities);
        const summary = modules.canvasBatch.summarize({...input,count:current.count});
        part('formula').textContent = host.formula(summary);
        part('prompt-count').textContent = summary.promptFactor ? format('promptCount',{count:summary.promptFactor}) : '';
        paintImages(input,node);
        paintRun(node);
        if(!part('picker').hidden) paintChoices(node,input);
        const limit = editor.capabilities?.referenceLimit;
        const tooMany = limit != null && (input.mode === 'group' ? input.images.length : Math.min(1,input.images.length)) > limit;
        const start = action('start');
        start.textContent = summary.total ? format('generateCount',{count:summary.total}) : text('generate');
        start.disabled = !summary.total || !editor.capabilities || !canvasPersistence.editable()
            || Boolean(editor.uploading || host.state(node)?.active || tooMany);
        if(tooMany) showError(format('referenceLimit',{count:limit}));
        else if(editor.tooMany) showError();
        editor.tooMany = tooMany;
        renderParams(node);
        position();
    }

    async function upload(node,files) {
        const current = editor;
        if(!files.length || current.uploading) return;
        const images = files.filter(file => mediaKindForFile(file) === 'image' && isSupportedUploadFile(file));
        if(!images.length) return showError(tr('smart.noCanvasAsset'));
        current.uploading = true;
        showError();
        update(node);
        try {
            const refs = [];
            for(let index=0;index<images.length;index+=SMART_UPLOAD_MAX){
                refs.push(...await uploadFiles(images.slice(index,index+SMART_UPLOAD_MAX)));
            }
            const live = nodes.find(candidate => candidate.id === node.id);
            if(live){
                if(editor === current) disclosure('pick','picker',false);
                host.configure(live,{references:[...host.config(live).references,...refs.map(ref => ({...ref,key:uid('batch-reference')}))]});
            }
        } catch(error) {
            if(editor === current) showError(error?.message || tr('smart.toastUploadFail'));
        } finally {
            current.uploading = false;
            if(editor === current) update(composerSelection());
        }
    }

    function bind() {
        bound = true;
        composer.addEventListener('click',event => {
            const node = composerSelection();
            if(!node) return;
            const button = event.target.closest('[data-batch-action],[data-batch-mode],[data-batch-source],[data-batch-retry],[data-batch-remove]');
            if(!button || button.disabled) return;
            const data = button.dataset;
            if(data.batchMode){
                host.configure(node,{mode:data.batchMode});
            } else if(data.batchRemove){
                host.configure(node,{references:host.config(node).references.filter(ref => ref.key !== data.batchRemove)});
            } else if(data.batchSource){
                disclosure('pick','picker',false);
                canvasMutation.connectSources({sourceIds:[data.batchSource],targetId:node.id});
            } else if(data.batchRetry != null){
                void host.retry(node,Number(data.batchRetry));
            } else if(data.batchAction === 'pick'){
                disclosure('pick','picker',part('picker').hidden);
                if(!part('picker').hidden) paintChoices(node,host.selection(node));
            } else if(data.batchAction === 'upload'){
                part('files').click();
            } else if(data.batchAction === 'start'){
                showError();
                const {count,ratio,resolution} = effective(node,editor.capabilities);
                try {
                    void host.start(node,{...host.selection(node),count},editor.capabilities,{ratio,resolution});
                } catch(error) {
                    showError(error?.message || tr('smart.errRunFailed'));
                }
            } else if(data.batchAction === 'cancel'){
                host.cancel(node);
            } else if(data.batchAction === 'failures'){
                disclosure('failures','failures',part('failures').hidden);
                paintRun(node);
            } else if(data.batchAction === 'retry-all'){
                void host.retry(node);
            }
        });
        composer.addEventListener('input',event => {
            const node = composerSelection();
            if(!node || !editor) return;
            if(event.target === part('prompt') && !event.isComposing) host.configure(node,{prompt:event.target.value});
            else if(event.target === part('search')) paintChoices(node,host.selection(node));
        });
        part('prompt').addEventListener('compositionstart', () => { if(editor) editor.composing = true; });
        part('prompt').addEventListener('compositionend', () => {
            const node = composerSelection();
            if(!editor || !node) return;
            editor.composing = false;
            host.configure(node,{prompt:part('prompt').value});
        });
        composer.addEventListener('change',event => {
            const node = composerSelection();
            if(!node) return;
            if(event.target === part('files')){
                const files = [...event.target.files];
                event.target.value = '';
                void upload(node,files);
            } else if(event.target.dataset.smartSelectParam === 'batchModels'){
                showError();
                host.configure(node,{models:[...event.target.value]});
            } else if(event.target.dataset.smartSelectParam === 'count'){
                event.target.hide();
                host.configure(node,{count:Number(event.target.value)});
            }
        });
        composer.addEventListener('ic-change', event => {
            const node = composerSelection();
            if(node && event.target.matches('[data-batch-size-picker]') && ['ratio','resolution'].includes(event.detail.field)){
                host.configure(node,{[event.detail.field]:event.detail.value});
            }
        });
        window.addEventListener('resize',position);
        window.addEventListener('studio-lang-change',() => update(composerSelection()));
    }

    modules.canvasBatchComposer = Object.freeze({
        update,renderParams,position,
        refreshModels(){ if(editor) update(composerSelection()); }
    });
})(window.SmartCanvasModules);
