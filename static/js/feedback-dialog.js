(function(){
    const report = window.StudioFeedbackReport;
    const diagnostics = window.StudioFeedbackDiagnostics;
    const tr = key => window.StudioI18n.t(key);
    const trf = (key, values) => window.StudioI18n.format(key, values);
    const maxImages = 10;
    const maxImageBytes = 10 * 1024 * 1024;
    let dialog;
    let fields;
    let session;

    function status(key=''){
        session.status = key;
        fields.status.textContent = key ? tr(key) : '';
    }

    function attachments(){
        fields.images.replaceChildren(...session.images.map((image, index) => {
            const item = document.createElement('li');
            const preview = document.createElement('img');
            preview.src = image.url;
            preview.alt = trf('feedback.screenshot', {number:index + 1});
            const remove = document.createElement('ic-icon-button');
            remove.setAttribute('icon', 'close');
            remove.setAttribute('size', 's');
            remove.setAttribute('label', trf('feedback.removeScreenshot', {number:index + 1}));
            remove.addEventListener('click', () => {
                URL.revokeObjectURL(image.url);
                session.images.splice(index, 1);
                attachments();
                (fields.images.children[index]?.lastElementChild || fields.pick).focus();
            });
            item.append(preview, remove);
            return item;
        }));
    }

    function refresh(){
        const include = fields.include.checked;
        fields.details.hidden = !include;
        if(!include) fields.details.open = false;
        fields.preview.textContent = include ? report.previewDiagnostics(session.diagnostics) : '';
        const waiting = include && session.loadingDiagnostics;
        fields.copy.disabled = waiting || session.exporting;
        fields.download.disabled = waiting || session.exporting || session.pendingImages > 0;
        fields.include.disabled = session.exporting;
    }

    async function addImages(files){
        const current = session;
        if(!current || !files.length) return;
        current.pendingImages++;
        refresh();
        current.imageQueue = current.imageQueue.then(async () => {
            if(current !== session) return;
            let warning = '';
            for(const file of files){
                if(current.images.length >= maxImages){
                    warning = 'feedback.imageLimit';
                    break;
                }
                if(file.size > maxImageBytes){
                    warning = 'feedback.imageLimit';
                    continue;
                }
                const image = await report.readScreenshot(file).catch(() => null);
                if(current !== session) return;
                if(!image){
                    warning = 'feedback.imageFormat';
                    continue;
                }
                current.images.push({...image, url:URL.createObjectURL(image.blob)});
            }
            attachments();
            status(warning);
        });
        try {
            await current.imageQueue;
        } finally {
            current.pendingImages--;
            if(current === session) refresh();
        }
    }

    function form(){
        return {
            kind:fields.kind.getAttribute('value'), title:fields.title.value, body:fields.body.value,
            includeDiagnostics:fields.include.checked, diagnostics:session.diagnostics,
            screenshots:session.images.slice(),
        };
    }

    async function copyMarkdown(){
        const value = report.markdown(form(), tr);
        const current = session;
        let copied = false;
        if(window.isSecureContext && navigator.clipboard?.writeText){
            try {
                await navigator.clipboard.writeText(value);
                copied = true;
            } catch(_) {}
        }
        if(current !== session) return;
        if(!copied){
            const focus = document.activeElement;
            const input = document.createElement('textarea');
            input.className = 'feedback-copy-field';
            input.value = value;
            input.readOnly = true;
            dialog.append(input);
            try {
                input.select();
                copied = document.execCommand('copy');
            } catch(_) {
                copied = false;
            } finally {
                input.remove();
                focus?.focus();
            }
        }
        status(copied ? 'feedback.copied' : 'feedback.copyFailed');
    }

    async function download(){
        const current = session;
        current.exporting = true;
        refresh();
        try {
            const {filename, blob} = await report.downloadFile(form(), tr);
            if(current !== session) return;
            const url = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = url;
            link.download = filename;
            dialog.append(link);
            link.click();
            link.remove();
            setTimeout(() => URL.revokeObjectURL(url), 1200);
            status('feedback.downloaded');
        } catch(_) {
            if(current === session) status('feedback.downloadFailed');
        } finally {
            if(current === session){
                current.exporting = false;
                refresh();
            }
        }
    }

    function mount(){
        dialog = document.createElement('ic-dialog');
        dialog.id = 'rerollFeedbackDialog';
        dialog.setAttribute('label', tr('feedback.entry'));
        dialog.setAttribute('data-i18n-label', 'feedback.entry');
        dialog.setAttribute('size', 'medium');
        dialog.setAttribute('dismiss-policy', 'explicit');
        dialog.innerHTML = `
            <div class="feedback-fields">
                <ic-segmented-control data-feedback="kind" size="small" data-i18n-label="feedback.type" value="bug" data-legal-combination="single-label">
                    <button type="button" data-value="bug" data-i18n="feedback.bug"></button>
                    <button type="button" data-value="suggestion" data-i18n="feedback.suggestion"></button>
                </ic-segmented-control>
                <ic-input data-feedback="title" name="feedback-title" maxlength="120" data-i18n-label="feedback.title" autofocus></ic-input>
                <ic-textarea data-feedback="body" name="feedback-body" rows="4" maxlength="6000" data-i18n-label="feedback.body"></ic-textarea>
                <div class="feedback-screenshot-picker">
                    <ic-button data-feedback="pick" hierarchy="secondary" size="small" type="button">
                        <ic-icon slot="start" name="image" aria-hidden="true"></ic-icon>
                        <span data-i18n="feedback.addScreenshots"></span>
                    </ic-button>
                    <span data-feedback="pasteHint"></span>
                    <input data-feedback="files" type="file" multiple hidden accept="image/png,image/jpeg,image/gif,image/webp,.png,.jpg,.jpeg,.gif,.webp">
                </div>
                <ul class="feedback-screenshots" data-feedback="images" data-i18n-aria-label="feedback.screenshots"></ul>
                <div class="feedback-diagnostics">
                    <ic-checkbox data-feedback="include" name="include-diagnostics" size="small" checked data-i18n-label="feedback.includeDiagnostics"></ic-checkbox>
                    <details data-feedback="details">
                        <summary data-i18n="feedback.previewDiagnostics"></summary>
                        <pre data-feedback="preview"></pre>
                    </details>
                </div>
                <p class="feedback-status" data-feedback="status" role="status" aria-live="polite"></p>
            </div>
            <ic-button data-feedback="copy" slot="footer" hierarchy="secondary" type="button" data-i18n="feedback.copyMarkdown"></ic-button>
            <ic-button data-feedback="download" slot="footer" hierarchy="primary" type="button" data-i18n="feedback.downloadReport"></ic-button>
        `;
        fields = Object.fromEntries([...dialog.querySelectorAll('[data-feedback]')].map(el => [el.dataset.feedback, el]));
        window.StudioI18n.apply(dialog);
        document.body.append(dialog);
        fields.pick.addEventListener('click', () => fields.files.click());
        fields.files.addEventListener('change', () => {
            void addImages([...fields.files.files]);
            fields.files.value = '';
        });
        fields.include.addEventListener('change', refresh);
        fields.copy.addEventListener('click', copyMarkdown);
        fields.download.addEventListener('click', download);
        dialog.addEventListener('paste', event => {
            const clipboard = event.clipboardData;
            const pasted = clipboard?.files.length ? [...clipboard.files] : [...(clipboard?.items || [])]
                .filter(item => item.kind === 'file').map(item => item.getAsFile());
            const files = pasted.filter(file => file && (!file.type || file.type.startsWith('image/')));
            if(!files.length) return;
            event.preventDefault();
            event.stopPropagation();
            void addImages(files);
        });
        dialog.addEventListener('ic-after-hide', () => {
            session?.images.forEach(image => URL.revokeObjectURL(image.url));
            session = null;
            fields.images.replaceChildren();
            fields.preview.textContent = '';
            fields.status.textContent = '';
            fields.title.value = '';
            fields.body.value = '';
        });
        window.addEventListener('studio-lang-change', () => {
            if(!session) return;
            updatePasteHint();
            attachments();
            status(session.status);
        });
    }

    function updatePasteHint(){
        const shortcut = /Mac|iPhone|iPad/i.test(navigator.platform) ? '⌘+V' : 'Ctrl+V';
        fields.pasteHint.textContent = trf('feedback.pasteHint', {shortcut});
    }

    async function open(options={}){
        await customElements.whenDefined('ic-dialog');
        if(session || document.querySelector('ic-dialog[open], ic-confirmation-dialog[open]')) return;
        if(!dialog) mount();
        const current = {
            images:[], imageQueue:Promise.resolve(), pendingImages:0, exporting:false, status:'',
            diagnostics:diagnostics.snapshot({...options, identity:diagnostics.localIdentity()}),
            loadingDiagnostics:true,
        };
        session = current;
        fields.kind.setAttribute('value', 'bug');
        fields.include.checked = true;
        fields.details.open = false;
        updatePasteHint();
        refresh();
        void diagnostics.loadIdentity().then(identity => {
            if(current !== session) return;
            const {app, account} = diagnostics.snapshot({identity});
            Object.assign(current.diagnostics, {app, account});
            current.loadingDiagnostics = false;
            refresh();
        });
        await dialog.updateComplete;
        await dialog.show();
    }

    window.StudioFeedback = Object.freeze({open});
})();
