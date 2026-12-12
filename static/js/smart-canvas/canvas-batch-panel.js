(function installCanvasBatchPanel(modules) {
    'use strict';

    function create(root, host) {
        const part = name => root.querySelector(`[data-batch-${name}]`);
        const action = name => root.querySelector(`[data-batch-action="${name}"]`);
        const text = key => tr(`smart.batch.${key}`);
        const format = (key, values) => trf(`smart.batch.${key}`, values);
        const prompt = part('prompt');
        const settingNames = ['ratio','resolution','count','layout'];
        const surfaces = {pick:'picker',models:'models',settings:'settings',failures:'failures'};
        let draft;
        let run;
        let invoker;

        function showSurface(name, open) {
            part(surfaces[name]).hidden = !open;
            action(name).setAttribute('aria-expanded',String(open));
        }
        function showRun(show) {
            const surface = part(show ? 'results' : 'editor');
            root.hidden = false;
            root.classList.toggle('is-run',show);
            root.setAttribute('aria-labelledby',show ? 'smartCanvasBatchStatus' : 'smartCanvasBatchTitle');
            if(!surface.contains(document.activeElement)) root.focus({preventScroll:true});
            part('editor').hidden = show;
            part('results').hidden = !show;
            requestAnimationFrame(() => {
                if(!root.hidden && !surface.hidden && !root.contains(document.activeElement)){
                    root.focus({preventScroll:true});
                }
            });
        }
        function close() {
            if(run?.snapshot().active) return;
            root.hidden = true;
            run = draft = null;
            if(invoker?.isConnected && invoker.getClientRects().length) invoker.focus({preventScroll:true});
            else host.focusCanvas();
        }

        function selection() {
            return {
                mode:draft.images.length > 1 ? draft.mode : 'each',
                images:draft.images,prompts:prompt.value,
                models:draft.models.filter(model => model.checked),count:draft.count
            };
        }
        function preview() {
            const {mode,imageFactor,promptFactor,modelFactor,count,total} = modules.canvasBatch.summarize(selection());
            const factor = (key,value) => format(value === 1 ? key + 'Number' : key + 'Numbers',{count:value});
            const images = mode === 'group' ? text('groupInput') : mode === 'each' ? factor('image',imageFactor) : '';
            const factors = [images,factor('prompt',promptFactor),factor('model',modelFactor),count > 1 ? count : ''];
            part('prompt-count').textContent = format('promptCount',{count:promptFactor});
            part('formula').textContent = format('formula',{factors:factors.filter(Boolean).join(' × '),total});
            action('start').textContent = total ? format('generateCount',{count:total}) : text('generate');
            action('start').disabled = !total || !draft.capabilities || Boolean(draft.uploading);
        }
        function showError(message='') {
            part('error').textContent = message;
            part('error').hidden = !message;
        }

        function setting(name, options, fallback) {
            const select = part(name);
            const has = value => options.some(([key]) => String(key) === String(value));
            select.replaceChildren(...options.map(([key,label]) => new Option(label,key)));
            select.value = has(draft[name]) ? draft[name] : has(fallback) ? fallback : options[0][0];
            select.disabled = options.length === 1;
            draft[name] = select.value;
        }
        function paintSettings() {
            const capabilities = draft.capabilities;
            setting('ratio',[['auto',text('autoRatio')],...(capabilities?.ratios || []).map(ratio => [ratio,ratio])]);
            setting('resolution',capabilities?.resolutions.length
                ? capabilities.resolutions.map(tier => [tier,tier]) : [['',text('modelDefault')]],'1K');
            const counts = Array.from({length:capabilities?.maxCount || 1}, (_,index) => [index + 1,index + 1]);
            setting('count',counts,counts.at(-1)[0]);
            setting('layout',[['model',text('byModel')],['input',text('byInput')],['group',text('smartGroup')]]);
            preview();
        }
        async function refreshCapabilities() {
            const current = draft;
            const input = selection();
            const mode = input.images.length ? 'each' : 'none';
            const key = JSON.stringify([mode,input.models.map(model => model.id)]);
            if(current.capabilityKey === key) return;
            current.capabilityKey = key;
            current.capabilities = null;
            preview();
            if(!input.models.length) return paintSettings();
            const request = current.request = {};
            try {
                const result = await host.capabilities(input.models,mode);
                if(draft !== current || request !== current.request || key !== current.capabilityKey) return;
                current.capabilities = result;
                paintSettings();
            } catch(error) {
                if(draft === current && request === current.request && key === current.capabilityKey){
                    current.capabilityKey = '';
                    showError(error.message || text('loadFailed'));
                }
            }
        }

        function paintReferences() {
            part('images').innerHTML = draft.images.map(image => `
                <div class="canvas-batch-thumb" title="${escapeAttr(image.name)}">${host.preview(image)}
                    <ic-icon-button type="button" size="xs" hierarchy="secondary" icon="close" label="${escapeAttr(format('removeImage',{name:image.name}))}" data-batch-remove="${escapeAttr(image.key)}"></ic-icon-button>
                </div>`).join('');
            part('modes').hidden = draft.images.length < 2;
            root.querySelectorAll('[data-batch-mode]').forEach(button => { button.pressed = draft.mode === button.dataset.batchMode; });
        }
        function changeReferences() {
            showError();
            paintReferences();
            if(!part('picker').hidden) paintChoices();
            preview();
            void refreshCapabilities();
        }
        function paintChoices() {
            const query = part('search').value.trim().toLocaleLowerCase();
            const chosen = new Set(draft.images.map(image => image.key));
            const matches = draft.choices.filter(image => !query || image.name.toLocaleLowerCase().includes(query));
            part('choices').innerHTML = matches.map(image => `<button type="button" class="canvas-batch-choice"
                data-batch-add="${escapeAttr(image.key)}" aria-pressed="${chosen.has(image.key)}" title="${escapeAttr(image.name)}">
                ${host.preview(image)}<span>${escapeHtml(image.name)}</span></button>`).join('') || escapeHtml(text('noImages'));
        }
        function changeReference(key) {
            const existing = draft.images.findIndex(image => image.key === key);
            const candidate = draft.choices.find(image => image.key === key);
            if(existing >= 0) draft.images.splice(existing,1);
            else if(candidate) draft.images.push(candidate);
            changeReferences();
        }
        async function upload(files) {
            const current = draft;
            if(!files.length || current.uploading) return;
            current.uploading = action('upload').loading = true;
            showError();
            preview();
            try {
                const images = await host.upload(files);
                if(draft !== current) return;
                draft.images.push(...images);
                showSurface('pick',false);
                changeReferences();
                action('pick').focus({preventScroll:true});
            } catch(error) {
                if(draft === current) showError(error.message || tr('smart.toastUploadFail'));
            } finally {
                if(draft === current){
                    current.uploading = action('upload').loading = false;
                    preview();
                }
            }
        }
        function paintModels() {
            paintModelSelection();
            part('models').innerHTML = draft.models.map(model => `<ic-button type="button" size="small"
                hierarchy="secondary" shape="pill" toggle data-batch-model="${escapeAttr(model.id)}"
                title="${escapeAttr(model.name)}"${model.checked ? ' pressed' : ''}><span>${escapeHtml(model.name)}</span></ic-button>`).join('')
                || escapeHtml(text('noModels'));
        }
        function paintModelSelection() {
            const selected = draft.models.filter(model => model.checked);
            const trigger = action('models');
            const description = selected.length === 1 ? selected[0].name
                : selected.length ? format('selectedModels',{count:selected.length})
                    : text(draft.models.length ? 'chooseModels' : 'noModels');
            part('model-label').textContent = description;
            trigger.title = selected.map(model => model.name).join(' · ') || description;
            trigger.disabled = !draft.models.length;
        }
        function refreshModels() {
            if(!draft || run) return;
            const prior = new Map(draft.models.map(model => [model.id,model.checked]));
            const preferred = host.preferredModel();
            const entries = host.models();
            const first = entries.find(model => model.provider_id === preferred.provider_id && model.model === preferred.model) || entries[0];
            draft.models = entries.map(model => ({...model,checked:prior.size ? prior.get(model.id) === true : model === first}));
            draft.capabilityKey = '';
            paintModels();
            void refreshCapabilities();
        }

        function paintProgress() {
            const state = run.snapshot();
            const detail = [state.cancelled ? format('cancelled',{count:state.cancelled}) : '',
                state.recoverable ? format('recoverable',{count:state.recoverable}) : ''].filter(Boolean);
            part('status').textContent = [format('complete',{done:state.succeeded,total:state.total}),...detail].join(' · ');
            const bar = part('progress');
            bar.max = state.total;
            bar.value = state.succeeded;
            action('cancel').hidden = !state.active || !state.queued;
            action('dismiss').hidden = state.active;
            action('failures').hidden = !state.failed;
            part('failure-count').textContent = format('failed',{count:state.failed});
            action('retry-all').hidden = state.active;
            if(!state.failed) showSurface('failures',false);
            if(part('failures').hidden) return;
            part('failure-list').innerHTML = state.failures.map(({item,outputs,error}) => `<li class="canvas-batch-line">
                <div>
                    <strong title="${escapeAttr(item.prompt)}">${escapeHtml(item.prompt)}</strong>
                    <span>${escapeHtml(item.model.name)} · ${escapeHtml(format('failed',{count:outputs.length}))}</span>
                    <span class="canvas-batch-error" title="${escapeAttr(error)}">${escapeHtml(error || tr('smart.errNoOutImages'))}</span>
                </div>
                ${state.active ? '' : `<ic-button type="button" size="xs" hierarchy="secondary" data-batch-retry="${item.id}"
                    aria-label="${escapeAttr(format('retryItem',{model:item.model.name,prompt:item.prompt}))}">${escapeHtml(text('retry'))}</ic-button>`}
            </li>`).join('');
        }
        async function start() {
            if(action('start').disabled || run) return;
            showError();
            const batch = modules.canvasBatch.plan(selection());
            try {
                run = host.start(batch,draft,paintProgress);
                showSurface('failures',false);
                showRun(true);
                await run.start();
            } catch(error) {
                if(run) host.reportError(error);
                else showError(error.message || tr('smart.errRunFailed'));
            }
        }
        function toggle(name) {
            const open = part(surfaces[name]).hidden;
            for(const other of ['pick','models','settings']){
                if(name !== other) showSurface(other,false);
            }
            showSurface(name,open);
            if(name === 'pick' && open){
                draft.choices = host.inputs().images;
                paintChoices();
            }
            if(name === 'failures' && open) paintProgress();
        }

        root.addEventListener('click',event => {
            const button = event.target.closest('[data-batch-action],[data-batch-mode],[data-batch-model],[data-batch-add],[data-batch-remove],[data-batch-retry]');
            if(!button || button.disabled) return;
            const data = button.dataset;
            if(data.batchMode){
                draft.mode = data.batchMode;
                paintReferences();
                preview();
            } else if(data.batchModel){
                showError();
                draft.models.find(model => model.id === data.batchModel).checked = button.pressed;
                paintModelSelection();
                void refreshCapabilities();
            } else if(data.batchAdd || data.batchRemove){
                changeReference(data.batchAdd || data.batchRemove);
                if(data.batchRemove) action('pick').focus({preventScroll:true});
                else [...part('choices').children].find(choice => choice.dataset.batchAdd === data.batchAdd)?.focus({preventScroll:true});
            } else if(data.batchRetry != null) void run.retry(Number(data.batchRetry));
            else if(data.batchAction in surfaces) toggle(data.batchAction);
            else if(data.batchAction === 'upload') part('files').click();
            else if(data.batchAction === 'start') void start();
            else if(data.batchAction === 'cancel') run.cancel();
            else if(data.batchAction === 'retry-all') void run.retry();
            else close();
        });
        root.addEventListener('input',event => {
            if(event.target === prompt && !event.isComposing) preview();
            if(event.target === part('search')) paintChoices();
        });
        prompt.addEventListener('compositionend',preview);
        root.addEventListener('change',event => {
            if(event.target === part('files')){
                const files = [...event.target.files];
                event.target.value = '';
                void upload(files);
            } else {
                const name = settingNames.find(setting => event.target === part(setting));
                if(name){ draft[name] = event.target.value; preview(); }
            }
        });
        root.addEventListener('keydown',event => {
            event.stopPropagation();
            if(event.key !== 'Escape' || event.isComposing) return;
            const expanded = Object.keys(surfaces).find(name => !part(surfaces[name]).hidden);
            if(expanded){
                showSurface(expanded,false);
                action(expanded).focus({preventScroll:true});
            } else close();
        });
        for(const event of ['wheel','pointerdown','mousedown','contextmenu','dblclick']){
            root.addEventListener(event, e => e.stopPropagation());
        }
        window.addEventListener('studio-lang-change',() => {
            if(root.hidden) return;
            if(run) paintProgress();
            else { paintReferences(); paintModels(); paintSettings(); }
        });
        return {
            open({ids=[],point=null,trigger}){
                invoker = trigger || document.activeElement;
                if(run?.snapshot().active) return showRun(true);
                run = null;
                const inputs = host.inputs(ids);
                draft = {ids,point,images:inputs.images,models:[],choices:[],mode:'each',count:1,ratio:'auto',layout:'model'};
                prompt.value = inputs.prompts.join('\n');
                part('search').value = '';
                Object.keys(surfaces).forEach(name => showSurface(name,false));
                showError();
                paintReferences();
                paintSettings();
                refreshModels();
                showRun(false);
            },
            refreshModels,
            running:() => Boolean(run?.snapshot().active)
        };
    }

    modules.canvasBatchPanel = Object.freeze({create});
})(window.SmartCanvasModules);
