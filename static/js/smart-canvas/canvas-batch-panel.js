(function installCanvasBatchPanel(modules) {
    'use strict';

    function create(root, host) {
        const label = key => tr(`smart.batch.${key}`);
        const format = (key, values) => trf(`smart.batch.${key}`, values);
        const find = selector => root.querySelector(selector);
        const translation = key => escapeHtml(tr(key));
        const button = (action,key,hierarchy='quiet',icon='') =>
            `<ic-button type="button" size="small" hierarchy="${hierarchy}" data-batch-action="${action}">${icon ? `<ic-icon slot="start" name="${icon}" size="x-small"></ic-icon>` : ''}${escapeHtml(label(key))}</ic-button>`;
        const checkbox = (kind, key, checked, name) =>
            `<input type="checkbox" data-batch-${kind}="${escapeAttr(key)}" aria-label="${escapeAttr(name)}"${checked ? ' checked' : ''}>`;
        const select = (name, caption) => `<label>${translation(caption)}<select data-batch-${name}></select></label>`;
        let draft = null;
        let run = null;
        let collapsed = false;
        let lastTrigger = null;

        function paint() {
            root.innerHTML = `
                <header class="canvas-batch-header">
                    <h2 id="smartCanvasBatchTitle">${escapeHtml(label('title'))}</h2>
                    <ic-icon-button icon="close" size="s" hierarchy="quiet" label="${escapeAttr(label(run ? 'hide' : 'close'))}" data-batch-action="close"></ic-icon-button>
                </header>
                <div data-batch-editor>
                    <div class="canvas-batch-columns">
                        <section class="canvas-batch-column">
                            <h3>${escapeHtml(label('images'))}</h3>
                            ${select('mode','smart.batch.referenceMode')}
                            <div class="canvas-batch-list" data-batch-images></div>
                            <div class="canvas-batch-actions">
                                ${button('pick-images','fromCanvas','secondary','image')}
                                ${button('upload','upload','secondary','upload')}
                                <input type="file" multiple hidden accept="image/*,.png,.jpg,.jpeg,.webp,.gif,.svg" data-batch-files>
                            </div>
                            <div data-batch-picker hidden>
                                <input type="search" data-batch-search placeholder="${escapeAttr(label('findImage'))}" aria-label="${escapeAttr(label('findImage'))}">
                                <div class="canvas-batch-list" data-batch-choices></div>
                            </div>
                        </section>
                        <section class="canvas-batch-column">
                            <h3>${escapeHtml(label('prompts'))}</h3>
                            <div class="canvas-batch-list" data-batch-prompts></div>
                            ${button('add-prompt','addPrompt','secondary','add')}
                        </section>
                        <section class="canvas-batch-column">
                            <h3>${escapeHtml(label('models'))}</h3>
                            <div class="canvas-batch-list" data-batch-models></div>
                        </section>
                    </div>
                    <div class="canvas-batch-settings">
                        ${select('ratio','smart.batch.ratio')}
                        ${select('resolution','smart.batch.resolution')}
                        ${select('count','smart.batch.count')}
                        ${select('layout','smart.batch.layout')}
                    </div>
                    <p class="canvas-batch-error" data-batch-error role="alert" hidden></p>
                    <footer class="canvas-batch-footer">
                        <output data-batch-formula aria-live="polite"></output>
                        ${button('start','generate','primary','generate')}
                    </footer>
                </div>
                <div data-batch-results hidden>
                    <div class="canvas-batch-progress">
                        <div role="status" data-batch-status></div>
                        <progress data-batch-progress aria-label="${escapeAttr(label('progress'))}"></progress>
                        <div class="canvas-batch-actions">
                            ${button('cancel','cancel','secondary')}
                            ${button('retry-all','retryAll','secondary')}
                            ${button('new','newBatch')}
                        </div>
                    </div>
                    <ul class="canvas-batch-failures" data-batch-failures hidden></ul>
                </div>
                <div data-batch-minimized hidden>${button('resume','title','secondary')}</div>`;
        }

        function options(control, values, current, fallback='') {
            control.replaceChildren(...values.map(([value,name]) => new Option(name,value)));
            const has = candidate => values.some(([value]) => String(value) === String(candidate));
            control.value = has(current) ? current : has(fallback) ? fallback : values[0]?.[0] || '';
            return control.value;
        }

        function currentPlan() {
            return modules.canvasBatch.plan({
                mode:draft.mode,
                images:draft.images.filter(image => image.checked),
                prompts:draft.prompts.filter(prompt => prompt.checked).map(prompt => prompt.text),
                models:draft.models.filter(model => model.checked),
                count:draft.count
            });
        }
        function refreshFormula() {
            const batch = currentPlan();
            const fragments = {
                images:batch.mode === 'none' ? label('textInput') : batch.mode === 'group' ? label('groupInput')
                    : format(batch.imageFactor === 1 ? 'imageNumber' : 'imageNumbers',{count:batch.imageFactor}),
                prompts:format(batch.promptFactor === 1 ? 'promptNumber' : 'promptNumbers',{count:batch.promptFactor}),
                models:format(batch.modelFactor === 1 ? 'modelNumber' : 'modelNumbers',{count:batch.modelFactor}),
                count:batch.count,
                total:format(batch.total === 1 ? 'imageNumber' : 'imageNumbers',{count:batch.total})
            };
            find('[data-batch-formula]').textContent = format(batch.count > 1 ? 'formulaCount' : 'formula',fragments);
            find('[data-batch-action="start"]').disabled = !batch.total || !draft.capabilities || draft.uploading || draft.starting;
        }
        function showError(message='') {
            const element = find('[data-batch-error]');
            element.hidden = !message;
            element.textContent = message;
        }
        function loadOptions() {
            const result = draft.capabilities;
            const loading = currentPlan().modelFactor > 0 && !result;
            const placeholder = loading ? label('loading') : label('modelDefault');
            draft.ratio = options(find('[data-batch-ratio]'), result?.ratios.length
                ? result.ratios.map(value => [value,value]) : [['',placeholder]], draft.ratio, '1:1');
            draft.resolution = options(find('[data-batch-resolution]'), result?.resolutions.length
                ? result.resolutions.map(value => [value,value]) : [['',placeholder]], draft.resolution, '1K');
            const counts = Array.from({length:result?.maxCount || 1}, (_,index) => [index + 1,index + 1]);
            draft.count = Number(options(find('[data-batch-count]'),counts,draft.count,String(counts.at(-1)[0])));
            for(const name of ['ratio','resolution','count']) {
                const control = find(`[data-batch-${name}]`);
                control.disabled = control.options.length < 2;
            }
            refreshFormula();
        }
        async function refreshCapabilities() {
            const batch = currentPlan();
            const models = draft.models.filter(model => model.checked);
            const key = JSON.stringify([batch.mode === 'none',models.map(model => model.id)]);
            if(draft.capabilityKey === key) return;
            const current = draft;
            const request = {};
            draft.capabilityKey = key;
            draft.request = request;
            draft.capabilities = null;
            if(!models.length) {
                loadOptions();
                return;
            }
            // Keep the user's dimension choices while the new model set loads.
            refreshFormula();
            try {
                const result = await host.capabilities(models,batch.mode);
                if(draft !== current || draft.request !== request) return;
                draft.capabilities = result;
                loadOptions();
            } catch(error) {
                if(draft !== current || draft.request !== request) return;
                draft.capabilityKey = '';
                showError(error.message || label('loadFailed'));
                refreshFormula();
            }
        }

        function imageRow(image,kind) {
            const name = image.name || label('images');
            return `<label class="canvas-batch-image-row">${checkbox(kind,image.key,image.checked,name)}
                ${host.preview(image)}<span title="${escapeAttr(name)}">${escapeHtml(name)}</span>
            </label>`;
        }
        function paintImages() {
            find('[data-batch-images]').innerHTML = draft.images.map(image => imageRow(image,'image')).join('');
        }
        function paintChoices() {
            const query = find('[data-batch-search]').value.trim().toLocaleLowerCase();
            const known = new Map(draft.images.map(image => [image.key,image]));
            draft.choices = host.inputs().images.filter(image => !query || image.name.toLocaleLowerCase().includes(query));
            find('[data-batch-choices]').innerHTML = draft.choices.map(image =>
                imageRow(known.get(image.key) || image,'add-image')).join('') || escapeHtml(label('noImages'));
        }
        function paintPrompts() {
            find('[data-batch-prompts]').innerHTML = draft.prompts.map((prompt,index) => {
                const name = format('promptIndex',{index:index + 1});
                return `<div class="canvas-batch-prompt-row">
                    ${checkbox('use-prompt',prompt.key,prompt.checked,format('usePrompt',{index:index + 1}))}
                    <textarea rows="2" data-batch-prompt="${escapeAttr(prompt.key)}" aria-label="${escapeAttr(name)}" placeholder="${escapeAttr(label('promptPlaceholder'))}">${escapeHtml(prompt.text)}</textarea>
                    <ic-icon-button icon="close" size="s" hierarchy="quiet" data-batch-remove-prompt="${escapeAttr(prompt.key)}" label="${escapeAttr(format('removePrompt',{index:index + 1}))}"></ic-icon-button>
                </div>`;
            }).join('');
        }
        function paintModels() {
            find('[data-batch-models]').innerHTML = draft.models.map(model =>
                `<label class="canvas-batch-model-row">${checkbox('model',model.id,model.checked,model.name)}
                    <span title="${escapeAttr(model.name)}">${escapeHtml(model.name)}</span>
                </label>`).join('') || escapeHtml(label('noModels'));
        }
        function updateImages() {
            if(draft.images.some(image => image.checked) && !draft.hadImages && draft.mode === 'none'){
                draft.mode = 'each';
                find('[data-batch-mode]').value = draft.mode;
            }
            draft.hadImages = draft.images.some(image => image.checked);
            refreshFormula();
            void refreshCapabilities();
        }
        function addPrompt(text='', checked=true) {
            return {key:String(++draft.promptSequence),text,checked};
        }
        function showDraft({ids=[],point=null}={}) {
            const input = host.inputs(ids);
            const models = host.models();
            const selection = host.preferredModel();
            const preferred = models.find(model => model.provider_id === selection.provider_id && model.model === selection.model) || models[0];
            draft = {
                ids, point, images:input.images.map(image => ({...image,checked:true})), choices:[],
                prompts:[], promptSequence:0,
                models:models.map(model => ({...model,checked:model.id === preferred?.id})),
                mode:input.images.length ? 'each' : 'none', hadImages:Boolean(input.images.length),
                ratio:'1:1', resolution:'1K', count:1, layout:'model', uploading:false, starting:false,
                capabilities:null
            };
            draft.prompts = (input.prompts.length ? input.prompts : ['']).map(text => addPrompt(text));
            run = null;
            collapsed = false;
            updateView();
            void refreshCapabilities();
        }
        function paintDraft() {
            options(find('[data-batch-mode]'),[['none',label('textOnly')],['each',label('each')],['group',label('group')]],draft.mode);
            options(find('[data-batch-layout]'),[['model',label('byModel')],['input',label('byInput')],['group',label('smartGroup')]],draft.layout);
            paintImages();
            paintPrompts();
            paintModels();
            loadOptions();
        }
        function paintProgress() {
            const progress = run.snapshot();
            const status = [
                format('complete',{done:progress.succeeded,total:progress.total}),
                progress.failed ? format('failed',{count:progress.failed}) : '',
                progress.cancelled ? format('cancelled',{count:progress.cancelled}) : '',
                progress.recoverable ? format('recoverable',{count:progress.recoverable}) : ''
            ].filter(Boolean).join(' · ');
            find('[data-batch-status]').textContent = status;
            find('[data-batch-action="resume"]').textContent = status;
            const bar = find('[data-batch-progress]');
            bar.max = progress.total || 1;
            bar.value = progress.succeeded + progress.failed + progress.cancelled + progress.recoverable;
            find('[data-batch-action="cancel"]').hidden = !progress.active || !progress.queued;
            find('[data-batch-action="retry-all"]').hidden = progress.active || !progress.failed;
            find('[data-batch-action="new"]').hidden = progress.active;
            const list = find('[data-batch-failures]');
            list.hidden = !progress.failures.length;
            list.innerHTML = progress.failures.map(({item,outputs,error}) => `<li>
                <div><strong title="${escapeAttr(item.prompt)}">${escapeHtml(item.prompt)}</strong>
                    <span>${escapeHtml([item.model.name,...item.refs.map(ref => ref.name)].filter(Boolean).join(' · '))}</span>
                    <span class="canvas-batch-error">${escapeHtml([format('failed',{count:outputs.length}),error || tr('smart.errNoOutImages')].join(' · '))}</span>
                </div>
                <ic-button type="button" size="small" hierarchy="quiet" data-batch-retry="${item.id}" aria-label="${escapeAttr(format('retryItem',{prompt:item.prompt,model:item.model.name}))}" ${progress.active ? 'disabled' : ''}>${escapeHtml(label('retry'))}</ic-button>
            </li>`).join('');
        }
        function updateView() {
            root.hidden = false;
            root.classList.toggle('is-run',Boolean(run));
            root.classList.toggle('is-minimized',collapsed);
            paint();
            find('[data-batch-editor]').hidden = Boolean(run);
            find('[data-batch-results]').hidden = !run || collapsed;
            find('[data-batch-minimized]').hidden = !collapsed;
            find('.canvas-batch-header').hidden = collapsed;
            if(run) paintProgress();
            else paintDraft();
        }
        async function focusRunControl(preferCancel=false) {
            const closeButton = find('[data-batch-action="close"]');
            const cancelButton = find('[data-batch-action="cancel"]');
            await Promise.all([closeButton.updateComplete,cancelButton.updateComplete]);
            if(!closeButton.isConnected || root.hidden || collapsed) return;
            const target = preferCancel && !cancelButton.hidden ? cancelButton : closeButton;
            target.focus({preventScroll:true});
        }
        function close() {
            if(run?.snapshot().active){
                collapsed = true;
                updateView();
            }else{
                root.hidden = true;
                draft = null;
                run = null;
            }
            if(lastTrigger?.isConnected) lastTrigger.focus({preventScroll:true});
            else host.focusCanvas();
        }
        async function upload(files) {
            const current = draft;
            if(current.uploading || !files.length) return;
            current.uploading = true;
            find('[data-batch-action="upload"]').loading = true;
            refreshFormula();
            try {
                const images = await host.upload(files);
                if(draft !== current) return;
                draft.images.push(...images);
                paintImages();
                updateImages();
            } catch(error) {
                if(draft === current) showError(error.message || tr('smart.toastUploadFail'));
            } finally {
                if(draft === current) {
                    draft.uploading = false;
                    find('[data-batch-action="upload"]').loading = false;
                    refreshFormula();
                }
            }
        }
        async function start() {
            const batch = currentPlan();
            if(!batch.total || !draft.capabilities || draft.uploading || draft.starting) return;
            draft.starting = true;
            refreshFormula();
            try {
                run = host.start(batch,draft,() => { if(run) paintProgress(); });
                updateView();
                await Promise.all([run.start(),focusRunControl(true)]);
            } catch(error) {
                if(run) {
                    host.reportError(error);
                    return;
                }
                draft.starting = false;
                showError(error.message || tr('smart.errRunFailed'));
                refreshFormula();
            }
        }

        root.addEventListener('click', event => {
            const control = event.target.closest('[data-batch-action],[data-batch-remove-prompt],[data-batch-retry]');
            if(!control || control.disabled) return;
            if(control.hasAttribute('data-batch-remove-prompt')) {
                draft.prompts = draft.prompts.filter(prompt => prompt.key !== control.dataset.batchRemovePrompt);
                paintPrompts();
                refreshFormula();
                find('[data-batch-action="add-prompt"]').focus();
                return;
            }
            if(control.hasAttribute('data-batch-retry')) {
                void run.retry(Number(control.dataset.batchRetry));
                return;
            }
            switch(control.dataset.batchAction) {
                case 'close': close(); break;
                case 'resume':
                    collapsed = false;
                    updateView();
                    void focusRunControl();
                    break;
                case 'new': showDraft(); find('[data-batch-prompt]').focus(); break;
                case 'add-prompt': {
                    const prompt = addPrompt();
                    draft.prompts.push(prompt);
                    paintPrompts();
                    find(`[data-batch-prompt="${prompt.key}"]`).focus();
                    break;
                }
                case 'pick-images': {
                    const picker = find('[data-batch-picker]');
                    picker.hidden = !picker.hidden;
                    control.setAttribute('aria-expanded',String(!picker.hidden));
                    if(!picker.hidden) {
                        paintChoices();
                        find('[data-batch-search]').focus();
                    }
                    break;
                }
                case 'upload': find('[data-batch-files]').click(); break;
                case 'start': void start(); break;
                case 'cancel': run.cancel(); break;
                case 'retry-all': void run.retry(); break;
            }
        });
        root.addEventListener('input',event => {
            const target = event.target;
            if(target.hasAttribute('data-batch-search')) paintChoices();
            if(!target.hasAttribute('data-batch-prompt')) return;
            draft.prompts.find(prompt => prompt.key === target.dataset.batchPrompt).text = target.value;
            refreshFormula();
        });
        root.addEventListener('change',event => {
            const target = event.target;
            const key = target.dataset;
            if(target.hasAttribute('data-batch-files')) {
                const files = [...target.files];
                target.value = '';
                void upload(files);
                return;
            }
            if(key.batchImage || key.batchAddImage) {
                const imageKey = key.batchImage || key.batchAddImage;
                const image = draft.images.find(entry => entry.key === imageKey);
                if(image) image.checked = target.checked;
                else if(target.checked) draft.images.push({...draft.choices.find(entry => entry.key === imageKey),checked:true});
                if(key.batchAddImage) paintImages();
                if(key.batchImage && !find('[data-batch-picker]').hidden) paintChoices();
                updateImages();
                return;
            }
            if(key.batchUsePrompt) draft.prompts.find(prompt => prompt.key === key.batchUsePrompt).checked = target.checked;
            if(key.batchModel) {
                draft.models.find(model => model.id === key.batchModel).checked = target.checked;
                void refreshCapabilities();
            }
            for(const [field, dataKey] of Object.entries({
                mode:'batchMode',count:'batchCount',ratio:'batchRatio',resolution:'batchResolution',layout:'batchLayout'
            })) {
                if(!(dataKey in key)) continue;
                draft[field] = target.value;
                if(field === 'mode') void refreshCapabilities();
            }
            refreshFormula();
        });
        root.addEventListener('paste',event => {
            const target = event.target;
            if(!target.hasAttribute('data-batch-prompt')) return;
            const value = event.clipboardData?.getData('text/plain') || '';
            if(!/[\r\n]/.test(value.trim())) return;
            event.preventDefault();
            const lines = (target.value.slice(0,target.selectionStart) + value + target.value.slice(target.selectionEnd))
                .split(/\r\n?|\n/).map(line => line.trim()).filter(Boolean);
            if(!lines.length) return;
            const index = draft.prompts.findIndex(prompt => prompt.key === target.dataset.batchPrompt);
            const row = draft.prompts[index];
            row.text = lines[0];
            draft.prompts.splice(index + 1,0,...lines.slice(1).map(text => addPrompt(text,row.checked)));
            paintPrompts();
            refreshFormula();
            find(`[data-batch-prompt="${row.key}"]`).focus();
        });
        root.addEventListener('keydown',event => {
            event.stopPropagation();
            if(event.key !== 'Escape' || event.isComposing || collapsed) return;
            if(!run && !find('[data-batch-picker]').hidden) {
                find('[data-batch-action="pick-images"]').click();
                find('[data-batch-action="pick-images"]').focus();
            } else close();
        });
        for(const event of ['wheel','pointerdown','mousedown','contextmenu','dblclick']) {
            root.addEventListener(event, e => e.stopPropagation());
        }
        window.addEventListener('studio-lang-change',() => {
            if(!root.hidden) updateView();
        });
        return {
            open(context) {
                lastTrigger = context.trigger || document.activeElement;
                if(run?.snapshot().active) {
                    collapsed = false;
                    updateView();
                } else showDraft(context);
                (find('[data-batch-prompt]') || find('[data-batch-action="close"]')).focus({preventScroll:true});
            },
            refreshModels() {
                if(!draft || run) return;
                const current = new Map(draft.models.map(model => [model.id,model.checked]));
                const entries = host.models();
                draft.models = entries.map((model,index) => ({
                    ...model,checked:current.size ? current.get(model.id) === true : index === 0
                }));
                draft.capabilityKey = '';
                paintModels();
                void refreshCapabilities();
            },
            running:() => Boolean(run?.snapshot().active)
        };
    }

    modules.canvasBatchPanel = Object.freeze({create});
})(window.SmartCanvasModules);
