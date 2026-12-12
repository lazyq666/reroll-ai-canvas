(function installBatchControls(modules) {
    'use strict';

    const host = modules.canvasBatchHost;
    const mounted = new Map();
    const dirty = new Set();
    const text = key => tr(`smart.batch.${key}`);
    const format = (key, values) => trf(`smart.batch.${key}`, values);
    const controls = 'textarea,input,button,ic-button,ic-icon-button,ic-select,ic-generation-settings-picker,[data-batch-failure-list]';
    let geometryFrame = 0;

    function body(node) {
        const picker = escapeAttr(`batch-sources-${node.id}`);
        const failures = escapeAttr(`batch-failures-${node.id}`);
        return `<div class="canvas-batch-node"><div class="canvas-batch-content">
            <div class="canvas-batch-heading"><ic-icon name="layout-grid" size="small" aria-hidden="true"></ic-icon>
                <strong data-batch-title></strong><output data-batch-formula aria-live="polite"></output>
            </div>
            <div class="canvas-batch-refs">
                <div data-batch-images></div>
                <button type="button" class="input-thumb-add" data-batch-action="pick" aria-expanded="false" aria-controls="${picker}">
                    <ic-icon name="add" size="medium" aria-hidden="true"></ic-icon>
                </button>
                <div class="canvas-batch-modes" role="group" data-batch-modes hidden>
                    <ic-button size="xs" type="button" shape="pill" hierarchy="secondary" toggle data-batch-mode="each"></ic-button>
                    <ic-button size="xs" type="button" shape="pill" hierarchy="secondary" toggle data-batch-mode="group"></ic-button>
                </div>
            </div>
            <div id="${picker}" class="canvas-batch-sources" data-batch-picker hidden>
                <input type="search" data-batch-search>
                <ic-button type="button" size="s" hierarchy="secondary" data-batch-action="upload"></ic-button>
                <input type="file" multiple accept="image/*" data-batch-files hidden>
                <div data-batch-choices></div>
            </div>
            <div class="canvas-batch-terms" data-batch-terms hidden></div>
            <textarea rows="2" data-batch-prompt></textarea>
            <div class="canvas-batch-model-row">
                <div class="canvas-batch-model-control" data-batch-model-picker></div>
                <div class="canvas-batch-models" data-batch-selected-models hidden></div>
            </div>
            <div class="canvas-batch-footer">
                <div class="canvas-batch-sizes" data-batch-sizes></div>
                <ic-button type="button" size="s" hierarchy="primary" data-batch-action="start" disabled></ic-button>
            </div>
            <div class="canvas-batch-run" data-batch-results hidden>
                <div class="canvas-batch-run-line">
                    <output role="status" data-batch-status></output>
                    <ic-button type="button" size="xs" hierarchy="secondary" data-batch-action="cancel" hidden></ic-button>
                    <ic-button type="button" size="xs" hierarchy="secondary" data-batch-action="failures" aria-expanded="false" aria-controls="${failures}" hidden>
                        <span id="${failures}-count" data-batch-failure-count></span><ic-icon slot="end" name="expand" size="x-small" aria-hidden="true"></ic-icon>
                    </ic-button>
                </div>
                <progress data-batch-progress></progress>
                <div id="${failures}" data-batch-failures hidden>
                    <ul data-batch-failure-list tabindex="0" aria-labelledby="${failures}-count"></ul>
                    <ic-button type="button" size="s" hierarchy="secondary" data-batch-action="retry-all"></ic-button>
                </div>
            </div>
            <p class="canvas-batch-error" role="alert" data-batch-error hidden></p>
        </div></div>`;
    }

    function syncGeometry(view) {
        if(!view.content.isConnected || view.element.classList.contains('smart-group-member-node')) return;
        const height = Math.max(280,Math.ceil(view.content.offsetHeight + view.element.offsetHeight - view.element.clientHeight));
        if(view.height === height) return;
        view.height = height;
        view.element.style.height = `${height}px`;
        dirty.add(view.id);
        if(geometryFrame) return;
        geometryFrame = requestAnimationFrame(() => {
            geometryFrame = 0;
            const nodeIds = [...dirty];
            dirty.clear();
            render({nodeIds,syncVirtualization:false});
        });
    }

    const observer = new ResizeObserver(entries => {
        for(const {target} of entries){
            const view = mounted.get(target.closest('ic-canvas-node')?.dataset.id);
            if(view?.content === target) syncGeometry(view);
        }
    });

    function effective(node,caps) {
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

    function mount(element) {
        const id = element.dataset.id;
        const root = element.querySelector('.canvas-batch-node');
        const content = root.querySelector('.canvas-batch-content');
        const part = name => root.querySelector(`[data-batch-${name}]`);
        const action = name => root.querySelector(`[data-batch-action="${name}"]`);
        const nodeById = () => nodes.find(node => node.id === id);
        const editor = {id,element,content,height:Math.max(280,element.offsetHeight),caps:null};

        function showError(message=''){
            part('error').textContent = message;
            part('error').hidden = !message;
        }
        function syncLayer(){
            element.toggleAttribute('data-batch-overlay',!part('picker').hidden
                || Boolean(root.querySelector('ic-select[open],ic-generation-settings-picker[open]')));
        }
        function disclose(name,panel,open){
            part(panel).hidden = !open;
            action(name).setAttribute('aria-expanded',String(open));
            if(name === 'pick') action(name).classList.toggle('active',open);
            syncLayer();
        }
        function localize(){
            const lang = document.documentElement.lang;
            if(editor.lang === lang) return;
            editor.lang = lang;
            part('title').textContent = text('title');
            element.setAttribute('aria-label',text('title'));
            part('prompt').setAttribute('aria-label',text('prompts'));
            part('prompt').placeholder = text('promptPlaceholder');
            action('pick').setAttribute('aria-label',text('addImage'));
            part('modes').setAttribute('aria-label',text('referenceMode'));
            part('search').setAttribute('aria-label',text('findImage'));
            part('search').placeholder = text('findImage');
            part('progress').setAttribute('aria-label',text('progress'));
            part('modes').querySelectorAll('[data-batch-mode]').forEach(button => {button.textContent = text(button.dataset.batchMode);});
            for(const [name,key] of [['upload','upload'],['cancel','cancel'],['retry-all','retryAll']]){
                action(name).textContent = text(key);
            }
        }
        function loadCapabilities(input){
            const key = JSON.stringify([input.images.length>0,input.models.map(model=>model.id)]);
            if(editor.capabilityKey === key) return;
            editor.capabilityKey = key;
            editor.caps = null;
            if(!input.models.length) return;
            host.capabilities(input.models,input.images.length>0).then(caps=>{
                if(!element.isConnected || editor.capabilityKey !== key) return;
                editor.caps = caps;
                update(nodeById());
            }).catch(error=>{
                if(element.isConnected && editor.capabilityKey === key) showError(error.message || text('loadFailed'));
            });
        }
        function paintParams(node,options){
            const {ratio,ratios,resolution,resolutions,maximum,count} = options;
            const entries = host.catalog();
            const selected = host.config(node).models.filter(value=>entries.some(entry=>entry.id===value));
            const catalogKey = JSON.stringify([editor.lang,entries]);
            if(editor.catalogKey !== catalogKey){
                editor.catalogKey = catalogKey;
                part('model-picker').innerHTML = renderCatalogModelControl('image',{entries,selected});
            }
            const model = part('model-picker').querySelector('ic-select');
            if(JSON.stringify(model.value) !== JSON.stringify(selected)) model.value = selected;
            const sizeKey = JSON.stringify([editor.lang,ratios,resolutions,maximum,Boolean(editor.caps)]);
            if(editor.sizeKey !== sizeKey){
                editor.sizeKey = sizeKey;
                part('sizes').innerHTML = `<ic-generation-settings-picker class="generation-settings-picker" data-batch-size-picker
                    label="${escapeAttr(tr('smart.sizeSelection'))}" ratio="${escapeAttr(ratio)}" resolution="${escapeAttr(resolution)}"
                    ratio-presets="${escapeAttr(ratios.join(','))}" resolutions="${escapeAttr(resolutions.join(',') || 'auto')}"
                    ratio-label="${escapeAttr(text('ratio'))}" resolution-label="${escapeAttr(text('resolution'))}"
                    adaptive-label="${escapeAttr(text('autoRatio'))}" resolution-auto-label="${escapeAttr(text('modelDefault'))}"
                    hide-quality ${editor.caps ? '' : 'disabled'}></ic-generation-settings-picker>`
                    + renderCountVisualControl({count,maximum});
            }
            const size = part('size-picker');
            if(size.ratio !== ratio) size.ratio = ratio;
            if(size.resolution !== resolution) size.resolution = resolution;
            const copies = part('sizes').querySelector('[data-smart-select-param="count"]');
            if(copies.value !== String(count)) copies.value = String(count);
        }
        function paintInputs(input,node){
            const uploads = new Set(host.config(node).references.map(ref=>ref.key));
            const key = JSON.stringify([editor.lang,input.connectedPrompts,
                input.images.map(image=>[image.key,image.name,uploads.has(image.key)])]);
            if(editor.inputKey !== key){
                editor.inputKey = key;
                part('images').innerHTML = input.images.map(image =>
                    `<span class="canvas-batch-thumb" title="${escapeAttr(image.name)}">
                        ${smartPreviewImgHtml(image,128,'alt="" loading="lazy"')}
                        ${uploads.has(image.key) ? `<ic-icon-button size="xs" hierarchy="quiet" icon="close" type="button" label="${escapeAttr(format('removeImage',{name:image.name}))}" data-batch-remove="${escapeAttr(image.key)}"></ic-icon-button>` : ''}
                    </span>`).join('');
                part('terms').innerHTML = input.connectedPrompts.map(prompt=>
                    `<span class="canvas-batch-term" title="${escapeAttr(prompt)}">${escapeHtml(prompt)}</span>`).join('');
                part('terms').hidden = !input.connectedPrompts.length;
                bindSmartPreviewImageFallbacks(part('images'));
            }
            part('modes').hidden = input.images.length<2;
            for(const button of part('modes').querySelectorAll('[data-batch-mode]')) button.pressed = button.dataset.batchMode===input.mode;
            const modelHtml = input.models.map(host.modelMarkup).join('');
            const models = part('selected-models');
            if(editor.modelHtml !== modelHtml){
                editor.modelHtml = modelHtml;
                models.innerHTML = modelHtml;
            }
            models.hidden = input.models.length<2;
        }
        function paintChoices(node,input){
            const term = part('search').value.trim().toLocaleLowerCase();
            const selected = new Set(input.images.map(image=>image.nodeId));
            const items = nodes.filter(source=>isSmartImageNode(source) && host.accepts(source,node) && !selected.has(source.id))
                .map(source=>({source,image:outputImagesForNode(source).find(image=>image?.url && mediaKindForItem(image)==='image')}))
                .filter(({source,image})=>image && String(image.name || source.title || tr('smart.kindImage')).toLocaleLowerCase().includes(term));
            const markup = items.map(({source,image})=>
                `<button type="button" class="canvas-batch-choice" data-batch-source="${escapeAttr(source.id)}">
                    ${smartPreviewImgHtml(image,128,'alt="" loading="lazy"')}<span>${escapeHtml(image.name || source.title || tr('smart.kindImage'))}</span>
                </button>`).join('') || escapeHtml(text('noImages'));
            if(editor.choicesHtml !== markup){
                editor.choicesHtml = markup;
                part('choices').innerHTML = markup;
                bindSmartPreviewImageFallbacks(part('choices'));
            }
        }
        function paintRun(progress){
            part('results').hidden = !progress?.active && !progress?.failed && !progress?.recoverable;
            if(!progress) return;
            part('status').textContent = host.progressText(progress);
            part('progress').max = progress.total;
            part('progress').value = progress.succeeded;
            action('cancel').hidden = !progress.active || !progress.queued;
            action('failures').hidden = !progress.failed;
            part('failure-count').textContent = format('failed',{count:progress.failed});
            action('retry-all').hidden = Boolean(progress.active);
            if(!progress.failed) disclose('failures','failures',false);
            if(part('failures').hidden) return;
            const markup = progress.failures.map(failure=>{
                const {item,outputs} = failure;
                const model = smartModelSelectionLabel(item.model.provider_name,item.model.name);
                return `<li><span><strong title="${escapeAttr(item.prompt)}">${escapeHtml(item.prompt)}</strong><span>${escapeHtml(model)} · ${escapeHtml(format('failed',{count:outputs.length}))}</span>
                    <span class="canvas-batch-error">${escapeHtml(host.failureTitle(failure))}</span></span>
                    ${progress.active ? '' : `<ic-button size="xs" type="button" hierarchy="secondary" data-batch-retry="${item.id}" aria-label="${escapeAttr(format('retryItem',{model,prompt:item.prompt}))}">${escapeHtml(text('retry'))}</ic-button>`}
                </li>`;
            }).join('');
            if(editor.failureHtml !== markup){
                editor.failureHtml = markup;
                part('failure-list').innerHTML = markup;
            }
        }
        function update(node){
            if(!node) return;
            localize();
            const saved = host.config(node);
            if(part('prompt').value !== saved.prompt && !editor.composing) part('prompt').value = saved.prompt;
            const input = host.selection(node);
            loadCapabilities(input);
            const options = effective(node,editor.caps);
            const summary = modules.canvasBatch.summarize({...input,count:options.count});
            const progress = host.state(node);
            part('formula').textContent = summary.total ? host.formula(summary,{compact:true}) : '';
            part('formula').setAttribute('aria-label',summary.total ? host.formula(summary) : '');
            paintInputs(input,node);
            paintParams(node,options);
            paintRun(progress);
            if(!part('picker').hidden) paintChoices(node,input);
            const limit = editor.caps?.referenceLimit;
            const tooMany = limit != null && (input.mode === 'group' ? input.images.length : Math.min(1,input.images.length)) > limit;
            action('start').textContent = summary.total ? format('generateCount',{count:summary.total}) : text('generate');
            action('start').disabled = !summary.total || !editor.caps || !canvasPersistence.editable()
                || Boolean(editor.uploading || progress?.active || tooMany);
            if(tooMany) showError(format('referenceLimit',{count:limit}));
            else if(editor.tooMany) showError();
            editor.tooMany = tooMany;
            root.inert = !canvasPersistence.editable();
            syncLayer();
            syncGeometry(editor);
        }
        async function upload(node,files){
            if(!files.length || editor.uploading) return;
            const images = files.filter(file=>mediaKindForFile(file)==='image' && isSupportedUploadFile(file));
            if(!images.length) return showError(tr('smart.noCanvasAsset'));
            editor.uploading = true;
            showError();
            update(node);
            try {
                const refs = [];
                for(let index=0;index<images.length;index+=SMART_UPLOAD_MAX) refs.push(...await uploadFiles(images.slice(index,index+SMART_UPLOAD_MAX)));
                const current = nodeById();
                if(current){
                    disclose('pick','picker',false);
                    host.configure(current,{references:[...host.config(current).references,...refs.map(ref=>({...ref,key:uid('batch-reference')}))]});
                }
            } catch(error) {
                if(element.isConnected) showError(error?.message || tr('smart.toastUploadFail'));
            } finally {
                editor.uploading = false;
                if(element.isConnected) update(nodeById());
            }
        }

        for(const name of ['pointerdown','mousedown','dblclick','keydown','keyup','input','change','wheel']){
            root.addEventListener(name,event=>{
                if(!event.target.closest(controls)) return;
                event.stopPropagation();
                if(name !== 'pointerdown' || modules.viewportSelection.selection.node()?.id === id) return;
                selectedId = id;
                selectedIds = [];
                selectedImage = {nodeId:'',index:-1};
                generationRun.noteManualSelection();
                modules.viewportSelection.selection.refresh();
                updateComposer();
            });
        }
        for(const name of ['ic-show','ic-hide','ic-after-show','ic-after-hide']){
            root.addEventListener(name,()=>queueMicrotask(syncLayer));
        }
        root.addEventListener('click',event=>{
            if(event.target.closest(controls)) event.stopPropagation();
            const button = event.target.closest('[data-batch-action],[data-batch-mode],[data-batch-source],[data-batch-retry],[data-batch-remove]');
            const node = nodeById();
            if(!node || !button || button.disabled || !canvasPersistence.editable()) return;
            const data = button.dataset;
            if(data.batchMode) host.configure(node,{mode:data.batchMode});
            else if(data.batchRemove) host.configure(node,{references:host.config(node).references.filter(ref=>ref.key!==data.batchRemove)});
            else if(data.batchSource){
                disclose('pick','picker',false);
                canvasMutation.connectSources({sourceIds:[data.batchSource],targetId:id});
            } else if(data.batchRetry != null) void host.retry(node,Number(data.batchRetry));
            else if(data.batchAction === 'pick'){
                disclose('pick','picker',part('picker').hidden);
                if(!part('picker').hidden) paintChoices(node,host.selection(node));
            } else if(data.batchAction === 'upload') part('files').click();
            else if(data.batchAction === 'start'){
                showError();
                const {count,ratio,resolution} = effective(node,editor.caps);
                try {
                    void host.start(node,{...host.selection(node),count},editor.caps,{ratio,resolution});
                } catch(error) {
                    showError(error?.message || tr('smart.errRunFailed'));
                }
            } else if(data.batchAction === 'cancel') host.cancel(node);
            else if(data.batchAction === 'failures'){
                disclose('failures','failures',part('failures').hidden);
                paintRun(host.state(node));
            } else if(data.batchAction === 'retry-all') void host.retry(node);
            syncGeometry(editor);
            if((data.batchAction === 'pick' && !part('picker').hidden)
                || (data.batchAction === 'failures' && !part('failures').hidden)){
                host.revealEditor(node);
            }
        });
        root.addEventListener('input',event=>{
            const node = nodeById();
            if(!node) return;
            if(event.target===part('prompt') && !event.isComposing && !editor.composing) host.configure(node,{prompt:event.target.value});
            else if(event.target===part('search')) paintChoices(node,host.selection(node));
        });
        part('prompt').addEventListener('compositionstart',()=>{editor.composing = true;});
        part('prompt').addEventListener('compositionend',()=>{
            editor.composing = false;
            host.configure(nodeById(),{prompt:part('prompt').value});
        });
        root.addEventListener('change',event=>{
            const node = nodeById();
            if(!node) return;
            if(event.target===part('files')){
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
        root.addEventListener('ic-change',event=>{
            if(event.target.matches('[data-batch-size-picker]') && ['ratio','resolution'].includes(event.detail.field)){
                host.configure(nodeById(),{[event.detail.field]:event.detail.value});
            }
        });
        editor.update = update;
        observer.observe(content);
        return editor;
    }

    function sync(elements,nodesById){
        for(const [id,view] of mounted){
            if(view.element.isConnected) continue;
            observer.unobserve(view.content);
            mounted.delete(id);
        }
        for(const element of elements){
            if(element.getAttribute('kind') !== 'batch') continue;
            const id = element.dataset.id;
            let view = mounted.get(id);
            if(view?.element !== element){
                if(view) observer.unobserve(view.content);
                view = mount(element);
                mounted.set(id,view);
            }
            view.update(nodesById.get(id));
        }
    }

    function refreshModels(){
        for(const node of nodes) mounted.get(node.id)?.update(node);
    }
    window.addEventListener('studio-lang-change',refreshModels);
    modules.canvasBatchControls = Object.freeze({body,sync,refreshModels,height:id=>mounted.get(id)?.height});
})(window.SmartCanvasModules);
