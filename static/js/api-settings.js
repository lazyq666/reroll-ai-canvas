let providers = [];
let selectedId = '';
const providerList = document.getElementById('providerList');
const nameInput = document.getElementById('nameInput');
const idInput = document.getElementById('idInput');
const baseInput = document.getElementById('baseInput');
const protocolInput = document.getElementById('protocolInput');
const imageRequestModeInput = document.getElementById('imageRequestModeInput');
const imageEditRouteInput = document.getElementById('imageEditRouteInput');
const baseUrlFormField = document.getElementById('baseUrlFormField');
const baseUrlSuggestions = document.getElementById('baseUrlSuggestions');
const keyFormField = document.getElementById('keyFormField');
const keyInput = document.getElementById('keyInput');
const clearSavedKeyBtn = document.getElementById('clearSavedKeyBtn');
const multiKeyPanel = document.getElementById('multiKeyPanel');
const multiKeyCountText = document.getElementById('multiKeyCountText');
const keyStrategyField = document.getElementById('keyStrategyField');
const keyStrategyInput = document.getElementById('keyStrategyInput');
const savedKeysList = document.getElementById('savedKeysList');
const backupKeyInput = document.getElementById('backupKeyInput');
const volcArkKeyHint = document.getElementById('volcArkKeyHint');
const volcAkInput = document.getElementById('volcAkInput');
const volcSkInput = document.getElementById('volcSkInput');
const volcAssetKeyHint = document.getElementById('volcAssetKeyHint');
const volcProjectInput = document.getElementById('volcProjectInput');
const volcRegionInput = document.getElementById('volcRegionInput');
const jimengCliPanel = document.getElementById('jimengCliPanel');
const jimengCliStatus = document.getElementById('jimengCliStatus');
const jimengCredit = document.getElementById('jimengCredit');
const jimengLoginBox = document.getElementById('jimengLoginBox');
const jimengHelpOverlay = document.getElementById('jimengHelpOverlay');
const jimengHelpCommand = document.getElementById('jimengHelpCommand');
const jimengHelpOutput = document.getElementById('jimengHelpOutput');
const codexCliPanel = document.getElementById('codexCliPanel');
const codexCliStatus = document.getElementById('codexCliStatus');
const codexCliInfo = document.getElementById('codexCliInfo');
const codexHelpOverlay = document.getElementById('codexHelpOverlay');
const codexHelpCommand = document.getElementById('codexHelpCommand');
const codexHelpOutput = document.getElementById('codexHelpOutput');
const geminiCliPanel = document.getElementById('geminiCliPanel');
const geminiCliStatus = document.getElementById('geminiCliStatus');
const geminiCliInfo = document.getElementById('geminiCliInfo');
const geminiCliHelpOverlay = document.getElementById('geminiCliHelpOverlay');
const geminiCliHelpCommand = document.getElementById('geminiCliHelpCommand');
const geminiCliHelpOutput = document.getElementById('geminiCliHelpOutput');
const settingsContent = document.getElementById('settingsContent');
const providerOnboardingCard = document.getElementById('providerOnboardingHost');
const VOLCENGINE_DEFAULT_BASE_URL = 'https://ark.cn-beijing.volces.com/api/v3';
const VOLCENGINE_DEFAULT_PROJECT_NAME = 'default';
const VOLCENGINE_DEFAULT_REGION = 'cn-beijing';
const LINGJING_DEFAULT_BASE_URL = 'https://apistudio.vip';
const LINGJING_REGISTER_URL = 'https://apistudio.vip/register?aff=g1CT';
const VIP_GPT_DEFAULT_BASE_URL = 'https://www.vip-gpt.net';
const VIP_GPT_REGISTER_URL = 'https://www.vip-gpt.net/vip-gpt/register?aff=YGMS7BDKNY5Y';
const JIMENG_DEFAULT_IMAGE_MODELS = ['5.0', '5.0Pro', '4.7', '4.6', '4.5', '4.1', '4.0', '3.1', '3.0'];
const JIMENG_DEFAULT_IMAGE_MODEL_NAMES = {'5.0':'5.0 Lite', '5.0Pro':'5.0 Pro'};
const JIMENG_DEFAULT_VIDEO_MODELS = ['seedance2.0fast_vip', 'seedance2.0_vip'];
const CODEX_DEFAULT_IMAGE_MODELS = ['gpt-image-2'];
const CODEX_DEFAULT_CHAT_MODELS = ['gpt-5.5'];
const GEMINI_CLI_DEFAULT_IMAGE_MODELS = ['auto'];
const GEMINI_CLI_DEFAULT_CHAT_MODELS = ['auto'];
const CLI_PROTOCOLS = new Set(['jimeng', 'codex', 'gemini-cli']);
const API_PROTOCOLS = ['openai', 'apimart', 'gemini', 'volcengine', 'jimeng', 'codex', 'gemini-cli'];
const CLI_PROVIDER_PRESETS = {
    jimeng:{id:'jimeng', name:'即梦 CLI', protocol:'jimeng'},
    codex:{id:'codex', name:'GPT CLI', protocol:'codex'},
    'gemini-cli':{id:'gemini-cli', name:'Antigravity CLI', protocol:'gemini-cli'}
};
const ONBOARDING_GUIDES = {
    lingjing:{
        titleKey:'api.lingjingOnboardingTitle',
        descKey:'api.lingjingOnboardingDesc',
        primaryLabelKey:'api.lingjingGetApi',
        primaryUrl:LINGJING_REGISTER_URL
    }
};
function initializeCliProvider(item, protocol){
    if(!item) return;
    const value = String(protocol || item.protocol || '').toLowerCase();
    if(!CLI_PROTOCOLS.has(value)) return;
    item.base_url = '';
    item.protocol = value;
    if(value === 'jimeng'){
        item.image_models = unique([...(item.image_models || []), ...JIMENG_DEFAULT_IMAGE_MODELS]);
        item.chat_models = unique(item.chat_models || []);
        item.video_models = unique([...(item.video_models || []), ...JIMENG_DEFAULT_VIDEO_MODELS]);
        item.model_names = {...JIMENG_DEFAULT_IMAGE_MODEL_NAMES, ...((item.model_names && typeof item.model_names === 'object') ? item.model_names : {})};
    } else if(value === 'codex'){
        item.image_models = unique([...(item.image_models || []), ...CODEX_DEFAULT_IMAGE_MODELS]);
        item.chat_models = unique([...(item.chat_models || []), ...CODEX_DEFAULT_CHAT_MODELS]);
        item.video_models = [];
    } else if(value === 'gemini-cli'){
        item.image_models = unique([...(item.image_models || []), ...GEMINI_CLI_DEFAULT_IMAGE_MODELS]);
        item.chat_models = unique([...(item.chat_models || []), ...GEMINI_CLI_DEFAULT_CHAT_MODELS]);
        item.video_models = [];
    }
}
let providerDragId = '';
// category: 'allround'（全能）| 'value'（性价比）| 'free'（免费），推荐面板按分组分节展示
const LOCKED_PROTOCOL_APIS = Object.freeze([
    Object.freeze({id:'exellome', name:'EXELLOME', base_url:'https://new.exellome.online', protocol:'apimart', image_request_mode:'openai-video-proxy'}),
    Object.freeze({id:'fhl', name:'FHL', base_url:'https://www.fhl.mom', protocol:'openai', image_request_mode:'openai-responses'}),
]);
function lockedRecommendedApi(itemOrId){
    const id = typeof itemOrId === 'string' ? itemOrId : itemOrId?.id;
    const name = typeof itemOrId === 'string' ? '' : itemOrId?.name;
    const baseUrl = typeof itemOrId === 'string' ? '' : itemOrId?.base_url;
    const normalizedId = String(id || '').trim().toLowerCase();
    const normalizedName = String(name || '').trim().toLowerCase();
    const normalizedBase = String(baseUrl || '').trim().replace(/\/+$/, '').toLowerCase();
    const normalizedHost = (() => {
        try { return new URL(normalizedBase).host.toLowerCase(); } catch(e) { return ''; }
    })();
    return LOCKED_PROTOCOL_APIS.find(api => {
        const apiBase = String(api.base_url || '').trim().replace(/\/+$/, '').toLowerCase();
        const apiHost = (() => {
            try { return new URL(apiBase).host.toLowerCase(); } catch(e) { return ''; }
        })();
        return normalizedId === api.id
            || normalizedName === String(api.name || '').trim().toLowerCase()
            || (apiBase && normalizedBase === apiBase)
            || (apiHost && normalizedHost === apiHost);
    }) || null;
}
function hasLockedRecommendedProtocol(itemOrId){
    return Boolean(lockedRecommendedApi(itemOrId));
}
function applyLockedRecommendedProtocol(item){
    const api = lockedRecommendedApi(item);
    if(!item || !api) return false;
    item.protocol = String(api.protocol || 'openai').toLowerCase();
    item.image_request_mode = normalizeImageRequestMode(api.image_request_mode);
    return true;
}

function tr(key){ return window.StudioI18n ? window.StudioI18n.t(key) : key; }
function trf(key, vars={}){
    let text = tr(key);
    Object.entries(vars).forEach(([name, value]) => {
        text = text.replaceAll(`{${name}}`, String(value ?? ''));
    });
    return text;
}
function setStatus(text, tone='neutral'){
    const message = String(text || '').trim();
    customElements.whenDefined('ic-toast').then(() => {
        if(!message){
            document.querySelector('ic-toast[data-ic-overlay]')?.dismiss();
            return;
        }
        customElements.get('ic-toast')?.notify(message, {tone});
    });
}
function showError(text){ setStatus(text, 'danger'); }
const autoSaveState = {
    phase:'loading',
    dirty:false,
    revision:0,
    queued:false,
    inFlight:null,
    lastError:''
};
let connectionVerificationResult = null;
let connectionVerificationRevision = 0;
let connectionVerificationPending = null;
function clearConnectionVerification(){
    connectionVerificationRevision += 1;
    connectionVerificationResult = null;
    if(connectionVerificationPending){
        connectionVerificationPending = null;
        setConnectionTestBusy(false);
    }
    renderConnectionVerification();
}
function setConnectionTestBusy(busy){
    const button = document.getElementById('testUrlBtn');
    button.loading = busy;
    button.disabled = busy;
}
function renderConnectionVerification(){
    const alert = document.getElementById('connectionVerificationResult');
    if(!alert) return;
    const result = connectionVerificationResult;
    alert.hidden = !result || result.providerId !== selectedId;
    if(alert.hidden) return;
    alert.setAttribute('tone', result.tone);
    alert.setAttribute('heading', tr(result.tone === 'success' ? 'api.connectionVerifiedTitle' : 'api.connectionFailedTitle'));
    alert.textContent = String(result.message()).replace(/^[✓⚠]\s*/, '').trim();
}
function setAutoSavePhase(phase=autoSaveState.phase){
    autoSaveState.phase = phase;
    const status = document.getElementById('providerSaveStatus');
    if(status) status.textContent = tr(phase === 'saving' ? 'api.saving' : phase === 'saved' ? 'providers.saved' : phase === 'error' ? 'api.saveFailed' : 'providers.unsaved');
}
function markAutoSaveDirty(affectsVerification=false){
    if(affectsVerification && provider()) {
        try { localStorage.removeItem(providerModelCacheKey(provider())); } catch (_) {}
        cancelModelRequest();
        hideModelDiscoveryError();
        setFetchedModelState({});
        if(pickerProviderId === selectedId) updateModelPicker();
    }
    autoSaveState.dirty = true;
    autoSaveState.revision += 1;
    autoSaveState.lastError = '';
    if(affectsVerification) clearConnectionVerification();
    if(autoSaveState.phase !== 'saving') setAutoSavePhase('unsaved');
}
function validAutoSaveInputs(){
    const item = provider();
    const protocol = String(protocolInput?.value || item?.protocol || '').toLowerCase();
    const value = String(baseInput?.value || '').trim();
    let valid = true;
    if(value && !CLI_PROTOCOLS.has(protocol)){
        try {
            const url = new URL(value);
            valid = url.protocol === 'http:' || url.protocol === 'https:';
        } catch(_) {
            valid = false;
        }
    }
    if(baseInput?.setCustomValidity) baseInput.setCustomValidity(valid ? '' : tr('api.autoSaveInvalidUrl'));
    if(!valid){
        setAutoSavePhase('invalid');
        baseInput?.reportValidity?.();
    }
    return valid;
}
async function commitAutoSave(force=false){
    if(!force && !autoSaveState.dirty) return true;
    if(!validAutoSaveInputs()) return false;
    autoSaveState.queued = true;
    if(autoSaveState.inFlight) return autoSaveState.inFlight;
    autoSaveState.inFlight = (async () => {
        let result = true;
        while(autoSaveState.queued){
            autoSaveState.queued = false;
            const savedRevision = autoSaveState.revision;
            setAutoSavePhase('saving');
            result = await saveProviders({silent:true, expectedRevision:savedRevision});
            if(!result){
                autoSaveState.lastError = autoSaveState.lastError || tr('api.saveFailed');
                setAutoSavePhase('error');
                setStatus(autoSaveState.lastError, 'danger');
                break;
            }
            if(autoSaveState.revision === savedRevision) autoSaveState.dirty = false;
        }
        if(result) setAutoSavePhase(autoSaveState.dirty ? 'unsaved' : 'saved');
        return result;
    })().finally(() => { autoSaveState.inFlight = null; });
    return autoSaveState.inFlight;
}
function requestAutoSave({affectsVerification=false, force=false}={}){
    if(!force) markAutoSaveDirty(affectsVerification);
    return commitAutoSave(force);
}
function autoSaveControl(event){
    return event.target?.closest?.('[data-auto-save]') || null;
}
function handleAutoSaveInput(event){
    const control = autoSaveControl(event);
    if(!control) return;
    if(control === baseInput && baseInput?.setCustomValidity) baseInput.setCustomValidity('');
    markAutoSaveDirty(control.dataset.autoSave === 'connection');
}
function handleAutoSaveFocusOut(event){
    const control = autoSaveControl(event);
    if(!control || baseUrlSuggestions.contains(event.relatedTarget)) return;
    commitAutoSave();
}
function handleAutoSaveKeyDown(event){
    const control = autoSaveControl(event);
    if(event.key !== 'Enter' || !control || event.defaultPrevented) return;
    commitAutoSave();
}
const apiSettingsChangeSource = `api-settings:${Date.now()}:${Math.random().toString(36).slice(2)}`;
function broadcastStudioApiChange(type='providers-changed'){
    const message = { type, updated_at:Date.now(), source:apiSettingsChangeSource };
    try {
        const channel = new BroadcastChannel('studio-api');
        channel.postMessage(message);
        channel.close();
    } catch(e) {}
    try { if(window.parent !== window) window.parent?.postMessage(message, '*'); } catch(e) {}
    try { if(window.top !== window && window.top !== window.parent) window.top?.postMessage(message, '*'); } catch(e) {}
}
function checkCliUpdates(){
    window.parent?.postMessage({type:'cli-update-check'}, window.location.origin);
}
function normalizeId(value){
    return String(value || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/^-+|-+$/g, '').replace(/-+/g, '-').slice(0, 40);
}
// 平台 Key 按 ID 写入设备状态目录中的 api.env；ID 一旦创建就保持稳定，避免改名或中文名称导致 Key 看起来丢失。
function deriveIdFromName(name, existingId){
    if(existingId) return existingId;
    let id = normalizeId(name);
    if(!id){
        id = 'api-' + Math.random().toString(36).slice(2, 8);
    }
    let candidate = id, i = 2;
    while(providers.some(p => p.id === candidate)){
        candidate = `${id}-${i++}`;
    }
    return candidate;
}
function eventControlValue(event, control){
    const nativeControl = event?.composedPath?.().find(node => node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement || node instanceof HTMLSelectElement);
    return nativeControl ? (nativeControl.value || '') : (control?.value || '');
}
function provider(){
    return providers.find(item => item.id === selectedId) || providers[0];
}
function unique(values){
    const seen = new Set();
    return values.map(v => String(v || '').trim()).filter(v => v && !seen.has(v) && seen.add(v));
}
function volcengineArkKeyHintText(item){
    return item?.has_key
        ? trf('api.arkKeySaved', {path:item.key_env || 'api.env', preview:item.key_preview || ''})
        : tr('api.noArkKey');
}
function volcengineAssetKeyHintText(item){
    const ak = item?.has_volcengine_access_key ? trf('api.akSaved', {path:item.volcengine_access_key_env || 'api.env', preview:item.volcengine_access_key_preview || ''}) : tr('api.akMissing');
    const sk = item?.has_volcengine_secret_key ? trf('api.skSaved', {path:item.volcengine_secret_key_env || 'api.env', preview:item.volcengine_secret_key_preview || ''}) : tr('api.skMissing');
    return `${ak} · ${sk}`;
}
function isNewUserProvider(item){
    return false;
}
function isApimartProviderContext(item){
    const baseUrl = String(baseInput?.value || item?.base_url || '').trim().toLowerCase();
    return baseUrl.includes('apimart.ai');
}
function updateApimartDomesticHint(item=provider()){
    const hasKey = Boolean(item?.has_key || (keyInput?.value || '').trim());
    if(baseUrlFormField) baseUrlFormField.setAttribute('hint', providerBaseUrlHintText(item, hasKey));
}
function providerBaseUrlHintText(item, hasKey=false){
    if(item?.id === 'volcengine'){
        return `${tr('api.arkEndpoint')}https://ark.cn-beijing.volces.com/api/v3 · ${tr('api.arkValidationNote')}`;
    }
    if(isApimartProviderContext(item) && hasKey) return `${tr('api.apimartChinaEndpoint')}https://apib.ai`;
    return '';
}
function renderProviderOnboarding(item){
    if(!providerOnboardingCard) return;
    providerOnboardingCard.hidden = true;
    document.body.classList.toggle('show-provider-onboarding', false);
    providerOnboardingCard.innerHTML = '';
}
function applyProviderOnboardingDefaults(id){
    const item = providers.find(provider => provider.id === id);
    if(!item) return;
    if(id === 'volcengine'){
        item.protocol = 'volcengine';
        item.video_models = unique(item.video_models || []);
        item.volcengine_project_name = item.volcengine_project_name || VOLCENGINE_DEFAULT_PROJECT_NAME;
        item.volcengine_region = item.volcengine_region || VOLCENGINE_DEFAULT_REGION;
    } else if(id === 'lingjing'){
        item.base_url = item.base_url || LINGJING_DEFAULT_BASE_URL;
        item.protocol = item.protocol || 'openai';
        item.image_request_mode = normalizeImageRequestMode(item.image_request_mode);
    } else if(CLI_PROTOCOLS.has(id)){
        initializeCliProvider(item, id);
    }
    selectedId = item.id;
    renderEditor();
    setStatus(tr('api.defaultShown'));
}
function refreshProviderOnboarding(){
    renderProviderOnboarding(provider());
}
function syncEditor(){
    const item = provider();
    if(!item) return;
    const oldId = item.id;
    const isBuiltin = item.id === 'comfly' || item.id === 'volcengine' || item.id === 'jimeng';
    // 内置和自定义平台的 ID 都保持稳定；新建时若没有 ID 才生成一次。
    const nextId = isBuiltin ? item.id : deriveIdFromName(nameInput.value, item.id);
    item.id = nextId;
    if(oldId !== item.id) selectedId = item.id;
    item.name = nameInput.value.trim() || item.id;
    const lockedApi = lockedRecommendedApi(item);
    const selectedProtocol = lockedApi
        ? lockedApi.protocol
        : item.id === 'volcengine'
        ? 'volcengine'
        : (protocolInput?.value || 'openai');
    item.base_url = CLI_PROTOCOLS.has(selectedProtocol) ? '' : baseInput.value.trim();
    // 固定平台不从协议下拉读取
    item.protocol = selectedProtocol;
    if(fillMissingPresetUrl(item)) baseInput.value = item.base_url;
    item.image_request_mode = normalizeImageRequestMode(
        item.id === 'volcengine' || CLI_PROTOCOLS.has(selectedProtocol)
            ? 'openai'
            : lockedApi
            ? lockedApi.image_request_mode
            : (imageRequestModeInput?.value || item.image_request_mode)
    );
    item.image_edit_route = normalizeImageEditRoute(
        item.id === 'volcengine' || CLI_PROTOCOLS.has(selectedProtocol)
            ? 'general'
            : (imageEditRouteInput?.value || item.image_edit_route)
    );
    if(keyStrategyInput){
        item.key_strategy = keyStrategyInput.value === 'failover' ? 'failover' : 'round_robin';
    }
    const key = currentProviderApiKey(item);
    const origin = connectionOrigin(item.base_url);
    if(key){
        item.api_key = key;
        item._draftKeyOrigin = origin;
    } else {
        delete item.api_key;
        delete item._draftKeyOrigin;
    }
    if(item.id === 'volcengine'){
        const ak = volcAkInput?.value.trim() || '';
        const sk = volcSkInput?.value.trim() || '';
        if(ak) item.volcengine_access_key_id = ak;
        if(sk) item.volcengine_secret_access_key = sk;
        item.volcengine_project_name = (volcProjectInput?.value.trim() || VOLCENGINE_DEFAULT_PROJECT_NAME);
        item.volcengine_region = (volcRegionInput?.value.trim() || VOLCENGINE_DEFAULT_REGION);
    }
}
function updateProtocolFromInput(){
    const item = provider();
    if(!item || !protocolInput || item.id === 'volcengine') return;
    if(applyLockedRecommendedProtocol(item)){
        protocolInput.value = item.protocol;
        if(imageRequestModeInput) imageRequestModeInput.value = item.image_request_mode;
        return;
    }
    const value = String(protocolInput.value || 'openai').toLowerCase();
    item.protocol = API_PROTOCOLS.includes(value) ? value : 'openai';
    if(CLI_PROTOCOLS.has(item.protocol)) item.base_url = '';
    initializeCliProvider(item, item.protocol);
    document.body.classList.toggle('show-jimeng', item.protocol === 'jimeng');
    document.body.classList.toggle('show-codex', item.protocol === 'codex');
    document.body.classList.toggle('show-gemini-cli', item.protocol === 'gemini-cli');
    // 协议会改变整个表单（如即梦 CLI 账户面板、默认模型、Key 占位）。renderEditor 是唯一切换这些的入口，
    // 这里复跑一次让面板立即出现；保存并恢复 Key 输入框，避免推荐流程里先填的 Key 被 renderEditor 清空。
    const savedKey = currentProviderApiKey(item);
    const savedOrigin = connectionOrigin(baseInput.value);
    renderEditor();
    keyInputOrigin = connectionOrigin(baseInput.value);
    if(savedOrigin === keyInputOrigin) keyInput.value = savedKey;
    updateApimartDomesticHint(item);
}
function isVolcengineProvider(item){
    return String(item?.protocol || '').toLowerCase() === 'volcengine';
}
function providerDragAttrs(item){
    const id = escapeAttr(item.id);
    return ` draggable="true" ondragstart="handleProviderDragStart(event,'${id}')" ondragover="handleProviderDragOver(event,'${id}')" ondrop="handleProviderDrop(event,'${id}')" ondragend="handleProviderDragEnd()"`;
}
const PROVIDER_ICON_ASSETS = Object.freeze({
    chatgpt:'/static/images/providers/chatgpt.svg?v=asset-eafa1089c000',
    doubao:'/static/images/providers/doubao.svg?v=asset-14ef96341f24',
    flux:'/static/images/providers/flux.svg?v=asset-a0b5fed35e0c',
    gemini:'/static/images/providers/gemini.svg?v=asset-39d2ac073ff4',
    grok:'/static/images/providers/grok.svg?v=asset-647dd4e7bd70',
    jimeng:'/static/images/providers/jimeng.svg?v=asset-fe7127df2913'
});
const PROVIDER_ICON_ALIASES = Object.freeze({
    chatgpt:new Set(['chatgpt', 'openai', 'codex']),
    doubao:new Set(['doubao', 'volcengine', 'volces']),
    flux:new Set(['flux']),
    gemini:new Set(['gemini', 'gemini-cli', 'antigravity']),
    grok:new Set(['grok']),
    jimeng:new Set(['jimeng', 'jimeng-cli', '即梦'])
});
function providerIconKey(item){
    const identities = [item?.id, item?.name]
        .map(value => String(value || '').trim().toLowerCase())
        .filter(Boolean);
    for(const [key, aliases] of Object.entries(PROVIDER_ICON_ALIASES)){
        if(identities.some(identity => aliases.has(identity))) return key;
    }
    return '';
}
function providerIconMarkup(item){
    const key = providerIconKey(item);
    if(!key) return '<ic-icon name="settings" size="small" aria-hidden="true"></ic-icon>';
    const monochromeClass = key === 'doubao' ? '' : ' provider-platform-icon-monochrome';
    return `<img class="provider-platform-icon${monochromeClass}" src="${PROVIDER_ICON_ASSETS[key]}" alt="" aria-hidden="true">`;
}
let providerSearch = '';
function renderProviderList(event){
    if(event) providerSearch = eventControlValue(event, document.getElementById('providerSearch')).trim().toLowerCase();
    const items = providers.filter(item => `${item.name} ${item.id}`.toLowerCase().includes(providerSearch));
    providerList.innerHTML = items.map(item => {
        const tabValue = escapeAttr(item.id);
        const itemProtocol = String(item.protocol || 'openai').toLowerCase();
        const count = new Set(['image_models', 'video_models', 'chat_models'].flatMap(key => item[key] || [])).size;
        const connection = item.enabled === false ? tr('providers.disabled') : CLI_PROTOCOLS.has(itemProtocol) ? tr('providers.localCli') : item.has_key ? tr('providers.configured') : tr('providers.noKey');
        return `
            <div class="provider-summary" data-provider-id="${tabValue}"${providerDragAttrs(item)}>
                <button class="provider-open" type="button" onclick="selectProvider('${tabValue}')">
                    ${providerIconMarkup(item)}
                    <span class="provider-summary-copy"><strong>${escapeHtml(item.name || item.id)}</strong><span>${escapeHtml(connection)} · ${escapeHtml(count === 1 ? tr('providers.oneModel') : trf('providers.modelCount', {count:count.toLocaleString(document.documentElement.lang || 'zh-CN')}))}</span></span>
                    <ic-icon name="forward" aria-hidden="true"></ic-icon>
                </button>
                <ic-switch label-hidden class="provider-enabled" data-provider-id="${tabValue}" label="${escapeAttr(trf('providers.use', {name:item.name || item.id}))}" ${item.enabled !== false ? 'checked' : ''}></ic-switch>
            </div>
        `;
    }).join('') || `<ic-empty-state title="${escapeAttr(tr('providers.noResults'))}" label="${escapeAttr(tr('providers.noResults'))}"></ic-empty-state>`;
    providerList.querySelectorAll('.provider-enabled').forEach(control => control.addEventListener('change', () => toggleProvider(control.dataset.providerId, control.checked)));
}
function handleProviderDragStart(event, id){
    const item = providers.find(provider => provider.id === id);
    if(!item){
        event.preventDefault();
        return;
    }
    providerDragId = id;
    event.currentTarget.classList.add('is-dragging');
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', id);
}
function handleProviderDragOver(event, id){
    if(!providerDragId || providerDragId === id) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    providerList?.querySelectorAll('.provider-nav-drop-target').forEach(el => el.classList.remove('provider-nav-drop-target'));
    event.currentTarget.classList.add('provider-nav-drop-target');
}
function handleProviderDrop(event, targetId){
    event.preventDefault();
    providerList?.querySelectorAll('.provider-nav-drop-target').forEach(el => el.classList.remove('provider-nav-drop-target'));
    const sourceId = providerDragId || event.dataTransfer.getData('text/plain');
    providerDragId = '';
    if(!sourceId || sourceId === targetId) return;
    const sourceIndex = providers.findIndex(item => item.id === sourceId);
    const targetIndex = providers.findIndex(item => item.id === targetId);
    if(sourceIndex < 0 || targetIndex < 0) return;
    const [moved] = providers.splice(sourceIndex, 1);
    const adjustedTargetIndex = providers.findIndex(item => item.id === targetId);
    providers.splice(adjustedTargetIndex, 0, moved);
    renderProviderList();
    requestAutoSave();
}
function handleProviderDragEnd(){
    providerDragId = '';
    providerList?.querySelectorAll('.is-dragging,.provider-nav-drop-target').forEach(el => {
        el.classList.remove('is-dragging', 'provider-nav-drop-target');
    });
}
function renderEditor(){
    const item = provider();
    if(!item) return;
    fillMissingPresetUrl(item);
    document.getElementById('providerName').textContent = item.name || item.id;
    window.ProviderModels?.selectProvider(item.id);
    nameInput.value = item.name || '';
    idInput.value = item.id || '';
    baseInput.value = item.base_url || '';
    if(baseInput.value.trim()) baseUrlSuggestions.hidden = true;
    else renderBaseUrlSuggestions();
    const lockedApi = lockedRecommendedApi(item);
    if(lockedApi) applyLockedRecommendedProtocol(item);
    if(protocolInput){
        protocolInput.value = item.id === 'volcengine' ? 'volcengine' : (item.protocol || 'openai');
        protocolInput.disabled = FIXED_PROTOCOL_PROVIDER_IDS.has(item.id) || Boolean(lockedApi);
        protocolInput.title = lockedApi ? tr('api.fixedRecommendedProtocol') : (protocolInput.disabled ? tr('api.fixedBuiltinProtocol') : '');
    }
    if(imageRequestModeInput){
        imageRequestModeInput.value = normalizeImageRequestMode(item.image_request_mode);
        imageRequestModeInput.disabled = Boolean(lockedApi) || item.id === 'volcengine' || CLI_PROTOCOLS.has(String(protocolInput?.value || item.protocol || '').toLowerCase());
        imageRequestModeInput.title = lockedApi ? tr('api.fixedRecommendedImageProtocol') : '';
    }
    if(imageEditRouteInput){
        imageEditRouteInput.value = normalizeImageEditRoute(item.image_edit_route);
        imageEditRouteInput.disabled = item.id === 'volcengine' || CLI_PROTOCOLS.has(String(protocolInput?.value || item.protocol || '').toLowerCase());
    }
    keyInput.value = '';
    keyInputOrigin = '';
    keyInput.placeholder = item.has_key ? trf('providers.savedKey', {key:item.key_preview || '••••'}) : tr('api.enterKey');
    const connectionDetails = document.getElementById('connectionDetails');
    const localConnection = CLI_PROTOCOLS.has(String(item.protocol || '').toLowerCase());
    if(connectionDetails.dataset.providerId !== item.id){
        connectionDetails.dataset.providerId = item.id;
        connectionDetails.open = localConnection || !item.has_key;
        keyFormField?.removeAttribute('validation');
    }
    document.getElementById('connectionSummary').textContent = localConnection ? tr('providers.localCli') : item.has_key ? tr('providers.configured') : tr('providers.noKey');
    document.getElementById('providerKeyHelp').hidden = localConnection || Boolean(item.has_key);
    const keyLink = document.getElementById('providerKeyLink');
    const keyLinks = {
        'https://api.openai.com':'https://platform.openai.com/api-keys',
        'https://generativelanguage.googleapis.com':'https://aistudio.google.com/app/apikey',
        'https://api.apimart.ai':'https://apimart.ai/',
    };
    const keyLinkUrl = keyLinks[connectionOrigin(item.base_url)];
    keyLink.hidden = !keyLinkUrl;
    if(keyLinkUrl) keyLink.href = keyLinkUrl;
    if(keyFormField) keyFormField.removeAttribute('hint');
    if(clearSavedKeyBtn) clearSavedKeyBtn.hidden = !item.has_key;
    renderMultiKeyPanel(item, localConnection);
    const isVolcengine = item.id === 'volcengine' || String(protocolInput?.value || item.protocol || '').toLowerCase() === 'volcengine';
    const isStandaloneVolcengine = item.id === 'volcengine';
    const editorProtocol = String(protocolInput?.value || item.protocol || '').toLowerCase();
    const isJimeng = editorProtocol === 'jimeng';
    const isCodex = editorProtocol === 'codex';
    const isGeminiCli = editorProtocol === 'gemini-cli';
    if(CLI_PROTOCOLS.has(editorProtocol)){
        item.base_url = '';
        item.protocol = editorProtocol;
    }
    if(isVolcengine){
        item.protocol = 'volcengine';
        item.volcengine_project_name = item.volcengine_project_name || VOLCENGINE_DEFAULT_PROJECT_NAME;
        item.volcengine_region = item.volcengine_region || VOLCENGINE_DEFAULT_REGION;
        keyInput.placeholder = item.has_key ? trf('api.keepArkKey', {preview: item.key_preview || ''}) : tr('api.enterArkKey');
        if(keyFormField) keyFormField.setAttribute('hint', volcengineArkKeyHintText(item));
        if(volcArkKeyHint) volcArkKeyHint.textContent = volcengineArkKeyHintText(item);
        if(volcAkInput){
            volcAkInput.value = '';
            volcAkInput.placeholder = item.has_volcengine_access_key ? trf('api.keepAccessKey', {preview: item.volcengine_access_key_preview || ''}) : 'Access Key ID';
        }
        if(volcSkInput){
            volcSkInput.value = '';
            volcSkInput.placeholder = item.has_volcengine_secret_key ? trf('api.keepSecretKey', {preview: item.volcengine_secret_key_preview || ''}) : 'Secret Access Key';
        }
        if(volcAssetKeyHint) volcAssetKeyHint.textContent = volcengineAssetKeyHintText(item);
        if(volcProjectInput) volcProjectInput.value = item.volcengine_project_name || VOLCENGINE_DEFAULT_PROJECT_NAME;
        if(volcRegionInput) volcRegionInput.value = item.volcengine_region || VOLCENGINE_DEFAULT_REGION;
    }
    if(isJimeng){
        keyInput.placeholder = tr('api.jimengCliNoKey');
        if(keyFormField) keyFormField.setAttribute('hint', tr('api.jimengCliInstallHint'));
    }
    if(isCodex){
        keyInput.placeholder = tr('api.codexCliNoKey');
        if(keyFormField) keyFormField.setAttribute('hint', tr('api.codexCliInstallHint'));
    }
    if(isGeminiCli){
        keyInput.placeholder = tr('api.antigravityCliNoKey');
        if(keyFormField) keyFormField.setAttribute('hint', tr('api.antigravityCliInstallHint'));
    }
    document.body.classList.toggle('show-volcengine', isVolcengine);
    document.body.classList.toggle('show-volcengine-standalone', isStandaloneVolcengine);
    document.body.classList.toggle('show-jimeng', isJimeng);
    document.body.classList.toggle('show-codex', isCodex);
    document.body.classList.toggle('show-gemini-cli', isGeminiCli);
    updateApimartDomesticHint(item);
    renderProviderOnboarding(item);
    if(jimengCliPanel){
        jimengCliPanel.hidden = !isJimeng;
        if(isJimeng) refreshJimengStatus(false);
    }
    if(codexCliPanel){
        codexCliPanel.hidden = !isCodex;
        if(isCodex) refreshCodexStatus(false);
    }
    if(geminiCliPanel){
        geminiCliPanel.hidden = !isGeminiCli;
        if(isGeminiCli) refreshGeminiCliStatus(false);
    }
    renderModelProtocols();
    renderProviderList();
    renderConnectionVerification();
}
function showConnectionVerification(message, tone){
    connectionVerificationResult = {providerId:selectedId,message,tone};
    renderConnectionVerification();
}
function prettyJson(value){
    try { return JSON.stringify(value, null, 2); } catch(_) { return String(value || ''); }
}
function jimengCreditText(raw){
    if(!raw) return '';
    const parts = [];
    const seen = new Set();
    const visit = value => {
        if(!value || typeof value !== 'object') return;
        Object.entries(value).forEach(([key, item]) => {
            const low = key.toLowerCase();
            if(/credit|balance|quota|point|coin|积分|余额/.test(low) && item !== null && typeof item !== 'object'){
                const label = `${key}: ${item}`;
                if(!seen.has(label)){ seen.add(label); parts.push(label); }
            }
            if(item && typeof item === 'object') visit(item);
        });
    };
    visit(raw);
    return parts.join(' · ') || prettyJson(raw);
}
function setCliStatusBadge(badge, text, ok=null){
    if(!badge) return;
    badge.textContent = text || tr('api.notDetected');
    badge.setAttribute('tone', ok === true ? 'success' : (ok === false ? 'danger' : 'neutral'));
}
async function fetchCliStatus(url){
    const response = await fetch(url, {cache:'no-store'});
    if(!response.ok) throw new Error(tr('api.checkFailed'));
    const data = await response.json();
    if(typeof data?.installed !== 'boolean') throw new Error(tr('api.checkFailed'));
    return data;
}
function showCliStatus(badge, data){
    if(!data.installed){
        setCliStatusBadge(badge, tr(data.path ? 'api.checkFailed' : 'api.notInstalled'), false);
    } else if(typeof data.logged_in === 'boolean'){
        setCliStatusBadge(badge, tr(data.logged_in ? 'api.loggedIn' : 'api.notLoggedIn'), data.logged_in);
    } else {
        setCliStatusBadge(badge, tr('api.installed'));
    }
}
function setCliInfo(surface, text, tone='neutral'){
    if(!surface) return;
    const message = String(text || '').trim();
    surface.textContent = message || tr('api.notDetected');
    surface.setAttribute('tone', tone);
    surface.hidden = !message;
}
function setJimengStatus(text, ok=null){
    setCliStatusBadge(jimengCliStatus, text, ok);
}
function renderJimengLoginBox(data){
    if(!jimengLoginBox) return;
    const text = data?.text || '';
    const qrUrl = data?.qr_url || '';
    const qrHtml = qrUrl && qrUrl.startsWith('http')
        ? `<ic-media-container class="jimeng-qr-media" kind="image" label="${escapeAttr(tr('api.jimengQrAlt'))}" aspect="square" fit="contain"><img class="jimeng-qr-img" src="${escapeAttr(qrUrl)}" alt="${escapeAttr(tr('api.jimengQrAlt'))}"></ic-media-container>`
        : '';
    jimengLoginBox.hidden = false;
    jimengLoginBox.innerHTML = `${qrHtml}<pre>${escapeHtml(text || tr('api.waitingCliQr'))}</pre>`;
}
let jimengLoginTimer = null;
async function refreshJimengStatus(showCredit=true){
    if(!jimengCliPanel || jimengCliPanel.hidden) return;
    setJimengStatus(tr('api.checking'));
    setCliInfo(jimengCredit, '');
    try {
        const data = await fetchCliStatus('/api/jimeng/status');
        showCliStatus(jimengCliStatus, data);
        if(data.installed && data.version_ok === false && jimengCredit){
            setCliInfo(jimengCredit, trf('api.cliOutdated', {version: data.cli_version || tr('api.unknown'), minimum: data.min_version || '1.4.2'}), 'warning');
        } else if(showCredit && data.raw && jimengCredit){
            setCliInfo(jimengCredit, jimengCreditText(data.raw));
        }
    } catch(e){
        setJimengStatus(tr('api.checkFailed'), false);
        setCliInfo(jimengCredit, e.message || String(e), 'danger');
    }
}
async function startJimengLogin(){
    setJimengStatus(tr('api.waitingScan'));
    if(jimengCredit) jimengCredit.hidden = true;
    try {
        const data = await fetch('/api/jimeng/login/start', {method:'POST'}).then(async r => {
            const json = await r.json();
            if(!r.ok) throw new Error(json.detail || tr('api.loginStartFailed'));
            return json;
        });
        renderJimengLoginBox(data);
        clearInterval(jimengLoginTimer);
        jimengLoginTimer = setInterval(pollJimengLogin, 2500);
    } catch(e){
        setJimengStatus(tr('api.loginFailed'), false);
        if(jimengLoginBox){
            jimengLoginBox.hidden = false;
            jimengLoginBox.innerHTML = `<ic-alert tone="danger">${escapeHtml(e.message || String(e))}</ic-alert>`;
        }
    }
}
async function pollJimengLogin(){
    try {
        const data = await fetch('/api/jimeng/login/status').then(r => r.json());
        renderJimengLoginBox(data);
        if(data.logged_in){
            clearInterval(jimengLoginTimer);
            setJimengStatus(tr('api.loggedIn'), true);
            setCliInfo(jimengCredit, jimengCreditText(data.raw), 'success');
        } else if(data.running){
            setJimengStatus(tr('api.waitingScan'));
        } else {
            setJimengStatus(tr('api.notLoggedIn'), false);
        }
    } catch(e){
        clearInterval(jimengLoginTimer);
        setJimengStatus(tr('api.loginCheckFailed'), false);
    }
}
async function refreshJimengCredit(){
    setJimengStatus(tr('api.queryingBalance'));
    try {
        const data = await fetch('/api/jimeng/credit').then(async r => {
            const json = await r.json();
            if(!r.ok) throw new Error(json.detail || tr('api.balanceQueryFailed'));
            return json;
        });
        setJimengStatus(tr('api.loggedIn'), true);
        setCliInfo(jimengCredit, jimengCreditText(data.raw), 'success');
    } catch(e){
        setJimengStatus(tr('api.notLoggedIn'), false);
        setCliInfo(jimengCredit, e.message || String(e), 'danger');
    }
}
async function logoutJimeng(){
    if(!await requestApiActionConfirmation({
        label:tr('api.logout'),
        description:tr('api.confirmJimengLogout'),
        confirmLabel:tr('api.logout')
    })) return;
    try {
        const data = await fetch('/api/jimeng/logout', {method:'POST'}).then(async r => {
            const json = await r.json();
            if(!r.ok) throw new Error(json.detail || tr('api.logoutFailed'));
            return json;
        });
        setJimengStatus(tr('api.loggedOut'), false);
        setCliInfo(jimengCredit, prettyJson(data.raw));
        if(jimengLoginBox) jimengLoginBox.hidden = true;
    } catch(e){
        setJimengStatus(tr('api.logoutFailed'), false);
        setCliInfo(jimengCredit, e.message || String(e), 'danger');
    }
}
function openJimengHelp(){
    if(!jimengHelpOverlay) return;
    void jimengHelpOverlay.show();
    loadJimengHelp();
}
function closeJimengHelp(){
    if(jimengHelpOverlay?.open) void jimengHelpOverlay.hide('close');
}
async function loadJimengHelp(){
    if(!jimengHelpOutput) return;
    jimengHelpOutput.textContent = tr('api.loading');
    try {
        const command = jimengHelpCommand?.value === '__root__' ? '' : (jimengHelpCommand?.value || '');
        const data = await fetch('/api/jimeng/help', {
            method:'POST',
            headers:{'Content-Type':'application/json'},
            body:JSON.stringify({command})
        }).then(async r => {
            const json = await r.json();
            if(!r.ok) throw new Error(json.detail || tr('api.helpLoadFailed'));
            return json;
        });
        jimengHelpOutput.textContent = data.text || prettyJson(data.raw);
    } catch(e){
        jimengHelpOutput.textContent = e.message || String(e);
    }
}
function setCodexStatus(text, ok=null){
    setCliStatusBadge(codexCliStatus, text, ok);
}
async function refreshCodexStatus(showInfo=true){
    if(!codexCliPanel || codexCliPanel.hidden) return;
    setCodexStatus(tr('api.checking'));
    setCliInfo(codexCliInfo, '');
    try {
        const data = await fetchCliStatus('/api/codex/status');
        showCliStatus(codexCliStatus, data);
        if(showInfo && codexCliInfo){
            const parts = [data.installed && data.version, data.path, data.message];
            setCliInfo(codexCliInfo, parts.filter(Boolean).join(' · '));
        }
    } catch(e){
        setCodexStatus(tr('api.checkFailed'), false);
        setCliInfo(codexCliInfo, e.message || String(e), 'danger');
    }
}
function openCodexHelp(){
    if(!codexHelpOverlay) return;
    void codexHelpOverlay.show();
    loadCodexHelp();
}
function closeCodexHelp(){
    if(codexHelpOverlay?.open) void codexHelpOverlay.hide('close');
}
async function loadCodexHelp(){
    if(!codexHelpOutput) return;
    codexHelpOutput.textContent = tr('api.loading');
    try {
        const command = codexHelpCommand?.value === '__root__' ? '' : (codexHelpCommand?.value || '');
        const data = await fetch('/api/codex/help', {
            method:'POST',
            headers:{'Content-Type':'application/json'},
            body:JSON.stringify({command})
        }).then(async r => {
            const json = await r.json();
            if(!r.ok) throw new Error(json.detail || tr('api.helpLoadFailed'));
            return json;
        });
        codexHelpOutput.textContent = data.text || prettyJson(data.raw);
    } catch(e){
        codexHelpOutput.textContent = e.message || String(e);
    }
}
function setGeminiCliStatus(text, ok=null){
    setCliStatusBadge(geminiCliStatus, text, ok);
}
function setAgyAccountStatus(state){
    const key = {ready:'api.loggedIn', signed_out:'api.agySignedOut', not_installed:'api.notInstalled'}[state];
    setGeminiCliStatus(tr(key || 'api.checkFailed'), state === 'ready');
}
const agyList = document.getElementById('agyAccountList');
const agyAuto = document.getElementById('agyAuto');
const agyAdd = document.getElementById('agyAdd');
const agyMessage = document.getElementById('agyMessage');
let agyState = null;
let agyRequest = 0;
let agyPoll;
let agySaving = false;

function agyProblem(code){
    const keys = {
        agy_duplicate:'api.agyDuplicate', agy_login_failed:'api.agyLoginFailed',
        agy_local_only:'api.agyLocalOnly', agy_owner_only:'api.agyOwnerOnly',
        agy_disabled:'api.agyDisabled',
        agy_shared_login:'api.agyShared', agy_busy:'api.agyBusy', agy_remove_failed:'api.agyRemoveFailed'
    };
    return tr(keys[code] || 'api.agyStatusFailed');
}
function showAgyMissing(){
    renderAgyAccounts(null);
    setAgyAccountStatus('not_installed');
    setCliInfo(geminiCliInfo, '');
    setCliInfo(agyMessage, tr('api.antigravityCliInstallHint'));
}
function renderAgyAccounts(data){
    agyState = data;
    agyList.replaceChildren();
    agyAdd.hidden = !data;
    agyAuto.hidden = !data || data.accounts.length < 2;
    if(!data) return;
    const enabledAccounts = data.accounts.filter(account => account.enabled !== false);
    const preferred = enabledAccounts[0];
    if(preferred) setAgyAccountStatus(preferred.state);
    else setGeminiCliStatus(tr('api.agyAllDisabled'));
    agyAuto.checked = data.auto;
    agyAuto.disabled = data.pending || enabledAccounts.length < 2;
    agyAdd.textContent = tr(data.pending ? 'common.cancel' : 'api.agyAdd');
    data.accounts.forEach((account, index) => {
        const row = document.createElement('div');
        row.className = 'agy-account';
        const title = document.createElement('div');
        title.className = 'agy-identity';
        const fallback = {changed:'api.agyChanged', signed_out:account.id === 'local' ? 'api.agyLoginHint' : 'api.agySignedOut'};
        const name = account.email || (account.state === 'disabled'
            ? trf('api.agyOffAccount', {number:index + 1})
            : tr(fallback[account.state] || 'api.agyStatusFailed'));
        title.textContent = name;
        row.append(title);
        for(const kind of ['image','chat']){
            const until = account.until?.[kind] * 1000;
            if(!(until > Date.now())) continue;
            const note = document.createElement('span');
            note.className = 'agy-state';
            const time = new Date(until).toLocaleString(document.documentElement.lang || 'zh-CN',
                {month:'short', day:'numeric', hour:'2-digit', minute:'2-digit'});
            note.textContent = trf(kind === 'image' ? 'api.agyImageUntil' : 'api.agyChatUntil', {time});
            title.append(note);
        }
        if(account.id === 'local'){
            const local = document.createElement('span');
            local.className = 'saved-key-badge';
            local.textContent = tr('api.agyLocal');
            row.append(local);
        }
        const actions = document.createElement('div');
        actions.className = 'saved-key-actions';
        if(account === preferred && account.state === 'ready'){
            const primary = document.createElement('ic-badge');
            primary.setAttribute('kind', 'status');
            primary.setAttribute('tone', 'success');
            primary.textContent = tr('api.agyPrimary');
            actions.append(primary);
        } else if(account.enabled !== false && account.state === 'ready'){
            const select = document.createElement('ic-button');
            select.setAttribute('size', 'small');
            select.setAttribute('hierarchy', 'quiet');
            select.setAttribute('type', 'button');
            select.textContent = tr('api.agySetPrimary');
            select.disabled = data.pending;
            select.onclick = () => updateAgyAccounts({action:'primary',account:account.id});
            actions.append(select);
        }
        if(account.id !== 'local'){
            const remove = document.createElement('ic-icon-button');
            remove.setAttribute('label',tr('api.agyRemove'));
            remove.setAttribute('icon','delete');
            remove.setAttribute('hierarchy','quiet');
            remove.setAttribute('tone','danger');
            remove.setAttribute('size','small');
            remove.setAttribute('type','button');
            remove.disabled = Boolean(data.pending || account.busy);
            remove.onclick = async () => {
                if(await requestApiActionConfirmation({label:tr('api.agyRemove'),confirmLabel:tr('api.agyRemove'),
                    description:trf('api.agyConfirm',{email:name})})){
                    await updateAgyAccounts({action:'remove',account:account.id});
                }
            };
            actions.append(remove);
        }
        if(account.state === 'ready' || account.enabled === false){
            const toggle = document.createElement('ic-switch');
            toggle.setAttribute('label-hidden', '');
            toggle.setAttribute('label', trf('providers.use', {name:account.email || title.textContent}));
            toggle.checked = account.enabled !== false;
            toggle.disabled = data.pending || !['ready', 'disabled'].includes(account.state);
            toggle.addEventListener('change', () => updateAgyAccounts({
                action:'enable', account:account.id, enabled:toggle.checked
            }));
            actions.append(toggle);
        }
        row.append(actions);
        agyList.append(row);
    });
    if(data.pending) setCliInfo(agyMessage, tr('api.agyWaiting'));
    else if(data.error) setCliInfo(agyMessage, agyProblem(data.error), 'danger');
    else if(preferred?.keychain_notice) setCliInfo(agyMessage, tr('api.agyKeychainNotice'), 'warning');
    else setCliInfo(agyMessage, '');
}
async function updateAgyAccounts(command){
    if(!agyList || geminiCliPanel.hidden || agySaving) return;
    clearTimeout(agyPoll);
    const sequence = ++agyRequest;
    if(command){
        agySaving = true;
        agyAdd.disabled = true;
        agyAuto.disabled = true;
        agyList.inert = true;
    }
    try {
        const res = await fetch('/api/gemini-cli/accounts', command ? {
            method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(command)
        } : {cache:'no-store'});
        const data = await res.json();
        if(sequence !== agyRequest) return;
        const code = data.detail?.code;
        if(code === 'agy_not_installed' || (!data.pending && data.accounts?.[0]?.state === 'not_installed')){
            showAgyMissing();
            return;
        }
        if(!command && (code === 'agy_local_only' || code === 'agy_owner_only')){
            renderAgyAccounts(null);
            setCliInfo(agyMessage, agyProblem(code));
            return code;
        }
        if(!res.ok || !Array.isArray(data.accounts) || !data.accounts.length) throw new Error(agyProblem(code));
        renderAgyAccounts(data);
        if(data.pending) agyPoll = setTimeout(() => updateAgyAccounts(), 1500);
    } catch(error){
        if(sequence !== agyRequest) return;
        renderAgyAccounts(command ? agyState : null);
        if(!command) setGeminiCliStatus(tr('api.checkFailed'), false);
        setCliInfo(agyMessage, error instanceof SyntaxError ? tr('api.agyStatusFailed') : error.message, 'danger');
    } finally {
        if(command){
            agySaving = false;
            agyAdd.disabled = false;
            agyList.inert = false;
        }
    }
}
agyAdd?.addEventListener('click', () => updateAgyAccounts({action:agyState?.pending ? 'cancel' : 'add'}));
agyAuto?.addEventListener('change', () => updateAgyAccounts({action:'auto', enabled:agyAuto.checked}));

async function refreshGeminiCliStatus(showInfo=true){
    if(!geminiCliPanel || geminiCliPanel.hidden || agySaving) return;
    setGeminiCliStatus(tr('api.checking'));
    setCliInfo(geminiCliInfo, '');
    // Local accounts already report sign-in. Other admins can only check the host CLI.
    const accounts = updateAgyAccounts();
    const sequence = agyRequest;
    const restricted = await accounts;
    if(sequence !== agyRequest || (!restricted && (!showInfo || !agyState))) return;
    try {
        const data = await fetchCliStatus('/api/gemini-cli/status');
        if(sequence !== agyRequest) return;
        if(data.provider === 'gemini' || (data.installed === false && !data.path)){
            if(restricted) setAgyAccountStatus('not_installed');
            else showAgyMissing();
            return;
        }
        if(!data.installed) throw new Error();
        if(restricted) setGeminiCliStatus(tr('api.installed'), true);
        if(showInfo) setCliInfo(geminiCliInfo, [data.version, data.path].filter(Boolean).join(' · '));
    } catch{
        if(sequence !== agyRequest) return;
        setGeminiCliStatus(tr('api.checkFailed'), false);
        setCliInfo(geminiCliInfo, tr('api.agyVersionFailed'), 'danger');
    }
}
function openGeminiCliHelp(){
    if(!geminiCliHelpOverlay) return;
    void geminiCliHelpOverlay.show();
    loadGeminiCliHelp();
}
function closeGeminiCliHelp(){
    if(geminiCliHelpOverlay?.open) void geminiCliHelpOverlay.hide('close');
}
async function loadGeminiCliHelp(){
    if(!geminiCliHelpOutput) return;
    geminiCliHelpOutput.textContent = tr('api.loading');
    try {
        const command = geminiCliHelpCommand?.value === '__root__' ? '' : (geminiCliHelpCommand?.value || '');
        const data = await fetch('/api/gemini-cli/help', {
            method:'POST',
            headers:{'Content-Type':'application/json'},
            body:JSON.stringify({command})
        }).then(async r => {
            const json = await r.json();
            if(!r.ok) throw new Error(json.detail || tr('api.helpLoadFailed'));
            return json;
        });
        geminiCliHelpOutput.textContent = data.text || prettyJson(data.raw);
    } catch(e){
        geminiCliHelpOutput.textContent = e.message || String(e);
    }
}
let keyInputOrigin = '';
let savedProviderConnections = new Map();
function connectionOrigin(value){
    try {
        const url = new URL(value);
        return ['http:', 'https:'].includes(url.protocol) ? url.origin : '';
    } catch (_) { return ''; }
}
function rememberProviderConnections(items){
    savedProviderConnections = new Map();
    for(const item of items){
        // Keep the original origin for clear_key, even if the editor fills a preset.
        const origin = connectionOrigin(item.base_url);
        savedProviderConnections.set(item.id, {origin, hasKey:Boolean(item.has_key)});
        if(!origin && item.has_key){
            item.has_key = false;
            item.key_preview = '';
            delete item.model_cache_token;
        }
        fillMissingPresetUrl(item);
    }
}
function currentProviderApiKey(item){
    const origin = connectionOrigin(baseInput.value);
    if(!origin) return '';
    if(keyInput.value.trim() && keyInputOrigin === origin) return keyInput.value.trim();
    return item?._draftKeyOrigin === origin ? item.api_key || '' : '';
}
function providerChangesKeyOrigin(item, baseUrl){
    const saved = savedProviderConnections.get(item.id);
    return saved?.hasKey && saved.origin !== connectionOrigin(baseUrl);
}
function normalizeImageRequestMode(value){
    const mode = String(value || '').trim().toLowerCase();
    return ['openai', 'openai-json', 'openai-video-proxy', 'openai-responses'].includes(mode) ? mode : 'openai';
}
function normalizeImageEditRoute(value){
    const route = String(value || '').trim().toLowerCase();
    return ['general', 'auto', 'chat'].includes(route) ? route : 'general';
}
function imageRequestModeLabel(mode){
    const normalized = normalizeImageRequestMode(mode);
    if(normalized === 'openai-json') return 'OpenAI JSON';
    if(normalized === 'openai-video-proxy') return tr('api.openaiProxy');
    if(normalized === 'openai-responses') return 'OpenAI RS';
    return tr('api.openaiStandard');
}
function applyDetectedImageRequestMode(mode){
    const item = provider();
    if(!item || !imageRequestModeInput) return false;
    if(applyLockedRecommendedProtocol(item)){
        if(protocolInput) protocolInput.value = item.protocol;
        imageRequestModeInput.value = item.image_request_mode;
        return false;
    }
    const detected = normalizeImageRequestMode(mode);
    const changed = normalizeImageRequestMode(item.image_request_mode) !== detected || normalizeImageRequestMode(imageRequestModeInput.value) !== detected;
    imageRequestModeInput.value = detected;
    item.image_request_mode = detected;
    return changed;
}
function applyDetectedProtocol(protocol){
    const item = provider();
    const detected = String(protocol || '').toLowerCase();
    if(!item || !protocolInput || protocolInput.disabled || !API_PROTOCOLS.includes(detected)) return false;
    if(applyLockedRecommendedProtocol(item)){
        protocolInput.value = item.protocol;
        if(imageRequestModeInput) imageRequestModeInput.value = item.image_request_mode;
        return false;
    }
    if(String(protocolInput.value || '').toLowerCase() === detected && String(item.protocol || '').toLowerCase() === detected) return false;
    syncEditor();
    protocolInput.value = detected;
    item.protocol = detected;
    item.base_url = CLI_PROTOCOLS.has(detected) ? '' : (baseInput?.value.trim() || item.base_url || '');
    if(detected === 'volcengine'){
        item.video_models = unique(item.video_models || []);
        item.volcengine_project_name = item.volcengine_project_name || VOLCENGINE_DEFAULT_PROJECT_NAME;
        item.volcengine_region = item.volcengine_region || VOLCENGINE_DEFAULT_REGION;
    }
    initializeCliProvider(item, detected);
    updateProtocolFromInput();
    return true;
}

function renderMultiKeyPanel(item, localConnection){
    if(!multiKeyPanel) return;
    const keys = Array.isArray(item.key_previews) ? item.key_previews : [];
    const show = !localConnection && (item.has_key || keys.length > 0);
    multiKeyPanel.hidden = !show;
    if(!show) return;
    if(multiKeyCountText){
        multiKeyCountText.textContent = trf('api.multiKeyCount', {count: keys.length});
    }
    if(keyStrategyField){
        keyStrategyField.hidden = keys.length < 2;
    }
    if(keyStrategyInput){
        keyStrategyInput.value = item.key_strategy === 'failover' ? 'failover' : 'round_robin';
    }
    if(savedKeysList){
        savedKeysList.replaceChildren();
        keys.forEach((entry, index) => {
            const row = document.createElement('div');
            row.className = 'saved-key-row';
            const badge = document.createElement('span');
            badge.className = 'saved-key-badge';
            badge.textContent = index === 0 ? tr('api.primaryKeyBadge') : trf('api.backupKeyBadge', {index});
            const preview = document.createElement('span');
            preview.className = 'saved-key-preview';
            preview.textContent = entry.preview || '••••••••';
            const actions = document.createElement('div');
            actions.className = 'saved-key-actions';
            const testBtn = document.createElement('ic-button');
            testBtn.setAttribute('size', 'small');
            testBtn.setAttribute('type', 'button');
            testBtn.setAttribute('hierarchy', 'quiet');
            testBtn.textContent = tr('api.testThisKey');
            testBtn.addEventListener('click', () => testConnection(entry.id));
            const removeBtn = document.createElement('ic-icon-button');
            removeBtn.setAttribute('size', 'small');
            removeBtn.setAttribute('type', 'button');
            removeBtn.setAttribute('hierarchy', 'quiet');
            removeBtn.setAttribute('tone', 'danger');
            removeBtn.setAttribute('icon', 'delete');
            removeBtn.setAttribute('label', tr('api.removeKeyTitle'));
            removeBtn.addEventListener('click', () => removeSavedKey(entry.id));
            actions.append(testBtn, removeBtn);
            row.append(badge, preview, actions);
            savedKeysList.append(row);
        });
    }
    if(backupKeyInput) backupKeyInput.value = '';
}
function addBackupKey(){
    const item = provider();
    if(!item || !backupKeyInput) return;
    const raw = String(backupKeyInput.value || '').trim();
    if(!raw){
        setStatus(tr('api.enterBackupKey'), 'danger');
        return;
    }
    if(!baseInput.value.trim()){
        showError(tr('api.baseUrlRequired'));
        return;
    }
    item._addApiKeys = [...(Array.isArray(item._addApiKeys) ? item._addApiKeys : []), raw];
    backupKeyInput.value = '';
    setStatus(tr('api.keyAdded'), 'success');
    requestAutoSave({immediate:true, reason:'connection'});
}
function removeSavedKey(keyId){
    const item = provider();
    if(!item || !keyId) return;
    item._removeKeyIds = [...(Array.isArray(item._removeKeyIds) ? item._removeKeyIds : []), keyId];
    setStatus(tr('api.keyRemoved'));
    requestAutoSave({immediate:true, reason:'connection'});
}
async function testConnection(keyId = ''){
    if(connectionVerificationPending) return;
    const item = provider();
    if(!item) return;
    const request = providerInspectionRequest(item, typeof keyId === 'string' ? keyId : '');
    if(!request.base_url && !CLI_PROTOCOLS.has(request.protocol)){ showError(tr('api.baseUrlRequired')); return; }
    if(!validAutoSaveInputs() || !checkProviderKey(item)) return;
    clearConnectionVerification();
    const check = {providerId:item.id,revision:connectionVerificationRevision};
    const catalogRevision = cancelModelRequest();
    connectionVerificationPending = check;
    const isCurrentCheck = () => connectionVerificationPending === check
        && selectedId === check.providerId && connectionVerificationRevision === check.revision;
    setConnectionTestBusy(true);
    try {
        const data = await fetch('/api/providers/test-connection', {
            method: 'POST', headers: {'Content-Type':'application/json'},
            body: JSON.stringify(request)
        }).then(async r => {
            if(!r.ok){
                const body = await r.json().catch(() => ({}));
                const error = new Error(typeof body.detail === 'string' ? body.detail : tr('api.urlInvalid'));
                error.httpStatus = r.status;
                throw error;
            }
            return r.json();
        });
        if(!isCurrentCheck()) return;
        if(data.ok){
            const catalogIsCurrent = () => isCurrentCheck() && isCurrentModelRequest(item.id, catalogRevision);
            if(catalogIsCurrent()) await applyProviderCatalog(data, catalogIsCurrent);
            if(!isCurrentCheck()) return;
            showConnectionVerification(() => {
                const count = Array.isArray(data.all) ? new Set(data.all).size : Number(data.model_count);
                if(!Number.isFinite(count) || count < 0) return tr('providers.serviceResponded');
                return count === 1 ? tr('providers.connectionOne') : trf('providers.connectionModels', {count:count.toLocaleString(document.documentElement.lang || 'zh-CN')});
            }, 'success');
        } else {
            if(!autoSaveState.dirty) setAutoSavePhase('saved');
            showConnectionVerification(() => `${Number(data.status) > 0
                ? trf('api.urlVerifyFailedHttp', {status:data.status})
                : tr('api.connectionNoResponse')} ${(data.message || '').slice(0,200)}`, 'danger');
        }
    } catch(e){
        if(!isCurrentCheck()) return;
        if(!autoSaveState.dirty) setAutoSavePhase('saved');
        showConnectionVerification(() => `${e.httpStatus ? trf('api.urlVerifyFailedHttp', {status:e.httpStatus}) : ''} ${e.message || tr('api.connectionNoResponse')}`, 'danger');
    } finally {
        if(connectionVerificationPending === check){
            connectionVerificationPending = null;
            setConnectionTestBusy(false);
        }
    }
}
function providerInspectionRequest(item, keyId = ''){
    return {
        base_url: baseInput.value.trim(),
        api_key: keyId ? '' : currentProviderApiKey(item),
        key_id: keyId || '',
        provider_id: item.id,
        protocol: protocolInput?.value || item.protocol || 'openai',
        image_request_mode: imageRequestModeInput?.value || item.image_request_mode || 'openai',
    };
}
let lastFetchedAll = [];          // 全部模型 id 列表
let lastFetchedSuggestion = null; // 后端自动分类建议
let lastFetchedModelNames = {};   // {模型 id: 展示名}
const MODEL_CACHE_MAX_AGE = 7 * 24 * 60 * 60 * 1000;
function providerModelCacheKey(item){
    return `reroll:provider-models:v1:${item.id}`;
}
function providerModelCacheIdentity(item){
    return JSON.stringify([item.base_url || '', item.protocol || 'openai', item.image_request_mode || 'openai', item.model_cache_token]);
}
function readProviderModelCache(item){
    if(!item.model_cache_token) return null;
    try {
        const entry = JSON.parse(localStorage.getItem(providerModelCacheKey(item)));
        if(entry?.identity === providerModelCacheIdentity(item) && Array.isArray(entry.data?.all)
            && Number.isFinite(entry.fetchedAt)) return entry;
    } catch (_) {}
    return null;
}
function writeProviderModelCache(item, data){
    if(!item.model_cache_token) return;
    try {
        localStorage.setItem(providerModelCacheKey(item), JSON.stringify({
            identity:providerModelCacheIdentity(item), fetchedAt:Date.now(), data,
        }));
    } catch (_) {}
}
function normalizeProviderCatalog(data){
    const ids = key => Array.isArray(data[key]) ? unique(data[key].filter(id => typeof id === 'string')) : [];
    const image = ids('image_models'), chat = ids('chat_models'), video = ids('video_models');
    return {
        all:unique([...ids('all'), ...image, ...chat, ...video]),
        image_models:image, chat_models:chat, video_models:video,
        model_names:data.model_names && typeof data.model_names === 'object' ? {...data.model_names} : {},
    };
}
async function applyProviderCatalog(data, isCurrent){
    const catalog = normalizeProviderCatalog(data);
    const hasCatalog = Array.isArray(data.all) || catalog.all.length > 0;
    const protocolChanged = data.protocol && applyDetectedProtocol(data.protocol);
    const modeChanged = data.image_request_mode && applyDetectedImageRequestMode(data.image_request_mode);
    if(hasCatalog){
        hideModelDiscoveryError();
        setFetchedModelState(catalog);
        updateModelPicker();
    }
    const saved = protocolChanged || modeChanged ? await requestAutoSave() : await commitAutoSave();
    if(saved && isCurrent() && hasCatalog) writeProviderModelCache(provider(), catalog);
}
function showModelDiscoveryError(key){
    const error = document.getElementById('modelDiscoveryError');
    error.setAttribute('data-i18n', key);
    error.textContent = tr(key);
    error.hidden = false;
}
function hideModelDiscoveryError(){
    document.getElementById('modelDiscoveryError').hidden = true;
    document.getElementById('retryDiscovery').hidden = true;
}
function setModelFetchBusy(busy){
    const button = document.getElementById('fetchModelsBtn');
    button.disabled = busy;
    const label = button.querySelector('span');
    const key = busy ? 'api.fetchingModels' : 'providers.refreshModels';
    label.setAttribute('data-i18n', key);
    label.textContent = tr(key);
}
function cancelModelRequest(){
    document.getElementById('modelDiscoveryLoading').hidden = true;
    setModelFetchBusy(false);
    return ++modelFetchRevision;
}
function isCurrentModelRequest(providerId, revision){
    return selectedId === providerId && revision === modelFetchRevision && !document.getElementById('providerEditor').hidden;
}
async function loadProviderModelCatalog(){
    const item = provider();
    if(!item) return;
    const revision = modelFetchRevision;
    const cached = readProviderModelCache(item);
    setFetchedModelState(cached?.data || {});
    try {
        if(!await window.ProviderModels.loadInventory()) return;
        if(!isCurrentModelRequest(item.id, revision)) return;
        updateModelPicker();
        const hasConnection = CLI_PROTOCOLS.has(item.protocol) || (item.base_url && item.has_key);
        if(hasConnection && (!cached || Date.now() - cached.fetchedAt >= MODEL_CACHE_MAX_AGE)) await fetchModels();
    } catch (_) {
        if(!isCurrentModelRequest(item.id, revision)) return;
        updateModelPicker();
        showModelDiscoveryError('models.loadFailed');
    }
}
async function showModelParameterList(){
    if(modelAdditionPending || !await window.ProviderModels.flush()) return;
    setModelSource('added');
}

function setFetchedModelState(data){
    lastFetchedAll = Array.isArray(data?.all) ? data.all : [];
    lastFetchedSuggestion = {
        image: new Set(data?.image_models || []),
        chat: new Set(data?.chat_models || []),
        video: new Set(data?.video_models || []),
    };
    lastFetchedModelNames = (data?.model_names && typeof data.model_names === 'object') ? {...data.model_names} : {};
}
function modelDisplayName(model, item){
    return String(item?.model_names?.[model] || lastFetchedModelNames[model] || model || '');
}
function modelCapabilityReviewNote(review){
    if(!review || !Number(review.source_count || 0)) return '';
    const values = {
        records: Number(review.record_count || 0),
        drafts: Number(review.drafts_created || 0)
    };
    if(review.ok === false){
        return values.records
            ? trf('api.modelCapabilityReviewPartial', values)
            : tr('api.modelCapabilityReviewFailed');
    }
    return trf('api.modelCapabilityReviewCollected', values);
}

async function fetchModels(){
    const item = provider();
    if(!item) return;
    if(modelAdditionPending) return;
    const request = providerInspectionRequest(item);
    if(!validAutoSaveInputs() || !checkProviderKey(item)) return;
    if(!request.base_url && !CLI_PROTOCOLS.has(request.protocol)){
        document.getElementById('connectionDetails').open = true;
        baseInput.setCustomValidity(tr('api.baseUrlRequired'));
        baseInput.reportValidity();
        baseInput.focus();
        return;
    }
    const fetchRevision = cancelModelRequest();
    const isCurrent = () => isCurrentModelRequest(item.id, fetchRevision);
    if(!await window.ProviderModels.flush() || !await commitAutoSave()) return;
    if(!isCurrent()) return;
    hideModelDiscoveryError();
    document.getElementById('modelDiscoveryLoading').hidden = false;
    setModelSource('catalog');
    setModelFetchBusy(true);
    try {
        const data = await fetch('/api/providers/fetch-models', {
            method:'POST',
            headers:{'Content-Type':'application/json'},
            body:JSON.stringify(request)
        }).then(async r => {
            if(!r.ok) throw new Error((await r.json()).detail || tr('api.fetchFailed'));
            return r.json();
        });
        if(Number(data.capability_review?.applied_count || 0) > 0) broadcastStudioApiChange('models-changed');
        if(!isCurrent()) return;
        await applyProviderCatalog(data, isCurrent);
        if(isCurrent() && data.capability_review?.ok === false){
            showModelDiscoveryError('providers.autoFillFailed');
        }
    } catch(e){
        if(isCurrent()){
            showModelDiscoveryError('providers.discoveryFailed');
            document.getElementById('retryDiscovery').hidden = false;
        }
    } finally {
        if(isCurrent()){
            setModelFetchBusy(false);
            document.getElementById('modelDiscoveryLoading').hidden = true;
        }
    }
}

let pickerState = { category: {}, selected: {}, existing: new Set() };
let pickerVisibleIds = [];
let pickerFilterValue = '';
let pickerLimit = 12;
let pickerProviderId = '';
let modelAdditionPending = false;
let modelPickerUpdatePending = false;
function setModelAdditionPending(pending){
    modelAdditionPending = pending;
    document.getElementById('modelsCard').inert = pending;
    document.getElementById('modelsCard').setAttribute('aria-busy', String(pending));
    if(!pending && modelPickerUpdatePending) updateModelPicker();
}
function setModelSource(source){
    document.getElementById('modelPickerPanel').hidden = source !== 'catalog';
    document.getElementById('addedModelPanel').hidden = source !== 'added';
    if(source === 'catalog' && pickerProviderId === selectedId) renderModelPicker();
}
function updateModelPicker(){
    modelPickerUpdatePending = modelAdditionPending;
    if(!modelAdditionPending) openModelPicker();
}
function openModelPicker(){
    const item = provider();
    if(!item) return;
    const existing = { image: new Set(item.image_models||[]), chat: new Set(item.chat_models||[]), video: new Set(item.video_models||[]) };
    const selected = window.ProviderModels.selectedIds();
    const allIds = new Set([...lastFetchedAll, ...(item.image_models||[]), ...(item.chat_models||[]), ...(item.video_models||[])]);
    pickerState = { category: {}, selected: {}, existing: new Set([...existing.image, ...existing.chat, ...existing.video]) };
    allIds.forEach(id => {
        // 类别归属：用户已配置 > 关键字建议 > 默认 chat
        let cat;
        if(existing.image.has(id)) cat = 'image';
        else if(existing.video.has(id)) cat = 'video';
        else if(existing.chat.has(id)) cat = 'chat';
        else if(lastFetchedSuggestion?.image?.has(id)) cat = 'image';
        else if(lastFetchedSuggestion?.video?.has(id)) cat = 'video';
        else cat = 'chat';
        pickerState.category[id] = cat;
        // 默认勾选状态：已在用户配置里的 = 勾选；新拉的 = 不勾选（让用户主动选）
        pickerState.selected[id] = selected.has(id);
    });
    if(pickerProviderId !== item.id){
        document.getElementById('pickerCategoryTabs').setAttribute('value', 'all');
        document.getElementById('pickerFilter').value = '';
        pickerFilterValue = '';
        pickerLimit = 12;
    }
    pickerProviderId = item.id;
    document.getElementById('modelDiscoveryResults').hidden = false;
    setModelSource('catalog');
}
function closeModelPicker(){
    openModelPicker();
}
function renderModelPicker(event){
    const item = provider();
    if(event){
        pickerFilterValue = eventControlValue(event, document.getElementById('pickerFilter'));
        pickerLimit = 12;
    }
    const filter = pickerFilterValue.toLowerCase();
    const currentTab = document.getElementById('pickerCategoryTabs')?.getAttribute('value') || 'all';
    const ids = Object.keys(pickerState.category).sort((left, right) =>
        Number(pickerState.selected[right]) - Number(pickerState.selected[left]) || left.localeCompare(right));
    const selecteds = { all:0, image:0, chat:0, video:0 };
    ids.forEach(id => {
        const cat = pickerState.category[id];
        if(pickerState.selected[id]){ selecteds[cat]++; selecteds.all++; }
    });
    // 过滤显示
    const list = ids.filter(id => {
        const label = modelDisplayName(id, item);
        if(filter && !id.toLowerCase().includes(filter) && !label.toLowerCase().includes(filter)) return false;
        if(currentTab === 'all') return true;
        return pickerState.category[id] === currentTab;
    });
    pickerVisibleIds = list;
    document.getElementById('pickerCount').textContent = selecteds.all === 1 ? tr('providers.selectedOne') : trf('providers.selectedCount', {count:selecteds.all.toLocaleString(document.documentElement.lang || 'zh-CN')});
    const categoryLabels = {
        all: tr('api.all'),
        image: tr('api.imageGeneration'),
        chat: tr('models.text'),
        video: tr('api.videoModels'),
    };
    document.querySelectorAll('#pickerCategoryTabs > [data-cat]').forEach(tab => {
        const cat = tab.dataset.cat;
        tab.textContent = categoryLabels[cat];
    });
    const rows = list.slice(0, pickerLimit).map((id, index) => {
        const checked = pickerState.selected[id];
        const label = modelDisplayName(id, item);
        return `<ic-checkbox id="picker-choice-${index}" appearance="checkmark-end" data-component-variant="list"
            label="${escapeAttr(label || id)}" title="${escapeAttr(id)}"
            ${checked ? 'checked' : ''}
            onchange="setPickerRowSelectionByIndex(${index}, event)"></ic-checkbox>`;
    }).join('');
    document.getElementById('pickerList').innerHTML = rows || `<ic-empty-state title="${escapeAttr(tr(ids.length ? 'api.noMatches' : 'providers.discoveryEmpty'))}" label="${escapeAttr(tr('api.noMatches'))}"></ic-empty-state>`;
    const remaining = Math.max(0, list.length - pickerLimit);
    const more = document.getElementById('pickerShowMore');
    more.hidden = remaining === 0;
    more.textContent = remaining === 1 ? tr('providers.showOneMore') : trf('providers.showMore', {count:remaining.toLocaleString(document.documentElement.lang || 'zh-CN')});
    const editable = list;
    document.getElementById('pickerSelectAll').disabled = !editable.some(id => !pickerState.selected[id]);
    document.getElementById('pickerSelectNone').disabled = !editable.some(id => pickerState.selected[id]);
}
async function setPickerRowSelectionByIndex(index, event){
    const id = pickerVisibleIds[index];
    if(typeof id !== 'string' || modelAdditionPending) return;
    pickerState.selected[id] = Boolean(event?.currentTarget?.checked);
    await applyModelPicker();
    renderModelPicker();
    const position = pickerVisibleIds.indexOf(id);
    focusPickerChoice(position >= 0 && position < pickerLimit ? position : Math.min(index, pickerLimit - 1));
}
async function focusPickerChoice(index){
    const checkbox = document.getElementById(`picker-choice-${index}`);
    if(!checkbox) return;
    await checkbox.updateComplete;
    if(checkbox.isConnected && !checkbox.disabled) checkbox.focus();
}
async function selectFilteredModels(selected){
    if(modelAdditionPending) return;
    pickerVisibleIds.forEach(id => {
        pickerState.selected[id] = selected;
    });
    await applyModelPicker();
    renderModelPicker();
}
function showMorePickerModels(){
    const previousLimit = pickerLimit;
    pickerLimit = pickerVisibleIds.length;
    renderModelPicker();
    focusPickerChoice(previousLimit);
}
function selectPickerCat(cat){
    const tabs = document.getElementById('pickerCategoryTabs');
    if(tabs) tabs.setAttribute('value', cat);
    pickerLimit = 12;
    renderModelPicker();
}
async function applyModelPicker(){
    const providerId = provider()?.id;
    if(!providerId) return;
    if(modelAdditionPending) return;
    let saved = false;
    setModelAdditionPending(true);
    try {
        if(!await window.ProviderModels.flush() || !await commitAutoSave() || selectedId !== providerId) return;
        const item = provider();
        const previous = {image_models:item.image_models, chat_models:item.chat_models, video_models:item.video_models, model_names:item.model_names};
        const image = [...(item.image_models || [])], chat = [...(item.chat_models || [])], video = [...(item.video_models || [])];
        const modelNames = {...item.model_names};
        const additions = Object.keys(pickerState.selected).filter(id => pickerState.selected[id] && !pickerState.existing.has(id));
        additions.forEach(id => {
            const cat = pickerState.category[id];
            if(cat === 'image') image.push(id);
            else if(cat === 'video') video.push(id);
            else chat.push(id);
            const label = modelDisplayName(id, item);
            if(label && label !== id) modelNames[id] = label;
        });
        item.image_models = image;
        item.chat_models = chat;
        item.video_models = video;
        item.model_names = modelNames;
        if(await requestAutoSave()){
            if(!await window.ProviderModels.setSelected(new Set(Object.keys(pickerState.selected).filter(id => pickerState.selected[id])))){
                throw new Error(tr('api.saveFailed'));
            }
            additions.forEach(id => pickerState.existing.add(id));
            document.getElementById('modelDiscoveryError').hidden = true;
            document.getElementById('retryDiscovery').hidden = true;
            saved = true;
        } else {
            Object.assign(item, previous);
            showModelDiscoveryError('api.saveFailed');
        }
    } catch (_) {
        showModelDiscoveryError('api.saveFailed');
    } finally {
        if(!saved){
            const selected = window.ProviderModels.selectedIds();
            Object.keys(pickerState.selected).forEach(id => { pickerState.selected[id] = selected.has(id); });
        }
        setModelAdditionPending(false);
    }
}
async function saveKeyOnly(){
    const item = provider();
    if(!item) return;
    if(keyStrategyInput){
        item.key_strategy = keyStrategyInput.value === 'failover' ? 'failover' : 'round_robin';
    }
    const key = currentProviderApiKey(item);
    if(!key){ showError(tr('api.enterKeyAlert')); return; }
    const ok = await saveProviders();
    if(ok) keyInput.value = '';
}
function requestConfirmationDialog(dialog, {label, description, confirmLabel, consequence='destructive'}={}){
    if(!dialog) return Promise.resolve(false);
    dialog.label = label || tr('api.confirmActionTitle');
    dialog.description = description || tr('api.confirmActionDescription');
    dialog.cancelLabel = tr('common.cancel');
    dialog.confirmLabel = confirmLabel || tr('common.confirm');
    dialog.consequence = consequence;
    const copy = dialog.querySelector('[data-confirmation-copy]');
    if(copy) copy.textContent = dialog.description;
    return new Promise(resolve => {
        let settled = false;
        const cleanup = () => {
            dialog.removeEventListener('ic-confirm', onConfirm);
            dialog.removeEventListener('ic-cancel', onCancel);
        };
        const finish = async accepted => {
            if(settled) return;
            settled = true;
            cleanup();
            if(accepted) await dialog.hide('confirm');
            resolve(accepted);
        };
        const onConfirm = () => { void finish(true); };
        const onCancel = () => { void finish(false); };
        dialog.addEventListener('ic-confirm', onConfirm);
        dialog.addEventListener('ic-cancel', onCancel);
        dialog.show();
    });
}
function requestApiActionConfirmation(options){
    return requestConfirmationDialog(document.getElementById('apiActionConfirmation'), options);
}
async function clearKeyOnly(){
    const item = provider();
    if(!item) return;
    if(!item.has_key) return;
    if(!await requestApiActionConfirmation({
        label:tr('api.clearKeyTitle'),
        description:tr('api.confirmClearKey'),
        confirmLabel:tr('api.confirmClearAction')
    })) return;
    item._clearKey = true;
    const ok = await requestAutoSave({affectsVerification:true});
    if(ok) keyInput.value = '';
}
const FIXED_PROTOCOL_PROVIDER_IDS = new Set(['volcengine']);
function providerSupportsModelProtocol(item){
    return Boolean(item) && !FIXED_PROTOCOL_PROVIDER_IDS.has(item.id) && !CLI_PROTOCOLS.has(item.protocol);
}
function renderModelProtocols(){
    const item = provider();
    const container = document.getElementById('modelProtocolList');
    document.getElementById('modelRouting').hidden = !providerSupportsModelProtocol(item);
    container.innerHTML = ['image', 'chat'].flatMap(kind => (item?.[`${kind}_models`] || []).map((model, index) =>
        `<div class="model-protocol-row"><span>${escapeHtml(item.model_names?.[model] || model)}</span>${modelProtocolSelectHtml(kind, index, model, item)}</div>`
    )).join('');
    container.querySelectorAll('.model-protocol-select').forEach(select => select.addEventListener('ic-change', event => {
        updateModelProtocol(select.dataset.modelKind, Number(select.dataset.modelIndex), event.detail?.value || select.value);
        requestAutoSave();
    }));
}
function modelProtocolSelectHtml(kind, index, model, item){
    if(kind === 'video' || !providerSupportsModelProtocol(item)) return '';
    const map = (item.model_protocols && typeof item.model_protocols === 'object') ? item.model_protocols : {};
    const current = String(map[String(model || '').trim()] || '').toLowerCase();
    const opt = (val, label) => `<option value="${val}" ${current === val ? 'selected' : ''}>${label}</option>`;
    return `<ic-select class="model-protocol-select" data-model-kind="${kind}" data-model-index="${index}" name="${kind}_model_protocol_${index}" aria-label="${escapeAttr(tr('api.modelProtocolTitle'))}" title="${escapeAttr(tr('api.modelProtocolTitle'))}">
        <option value="inherit" ${current === '' ? 'selected' : ''}>${escapeHtml(tr('api.default'))}</option>
        ${opt('openai', 'OpenAI')}
        ${opt('gemini', 'Gemini')}
    </ic-select>`;
}
async function selectProvider(id){
    if(modelAdditionPending) return;
    if(!await window.ProviderModels?.flush() || !await commitAutoSave()) return;
    if(!providers.some(item => item.id === id)) return;
    if(autoSaveState.dirty && !validAutoSaveInputs()){
        if(providerList){
            providerList.value = selectedId;
            providerList.setAttribute('value', selectedId);
        }
        return;
    }
    syncEditor();
    if(selectedId !== id) clearConnectionVerification();
    selectedId = id;
    renderEditor();
    showProviderEditor();
    if(autoSaveState.dirty) commitAutoSave();
    else setAutoSavePhase('saved');
}
function addProvider(){
    syncEditor();
    let id = 'custom-api';
    let index = 2;
    while(providers.some(item => item.id === id)) id = `custom-api-${index++}`;
    providers.push({id, name:'API', base_url:'', protocol:'openai', image_request_mode:'openai', image_edit_route:'general', image_generation_endpoint:'', image_edit_endpoint:'', enabled:true, explicitly_added:true, primary:false, image_models:[], chat_models:[], video_models:[], has_key:false, key_preview:''});
    selectedId = id;
    renderEditor();
    markAutoSaveDirty(true);
}
async function addCliProvider(kind){
    const preset = CLI_PROVIDER_PRESETS[kind];
    if(!preset) return;
    syncEditor();
    let item = providers.find(provider => provider.id === preset.id);
    if(!item) item = providers.find(provider => String(provider.protocol || '').toLowerCase() === preset.protocol);
    if(!item){
        item = {
            id:preset.id,
            name:preset.name,
            base_url:'',
            protocol:preset.protocol,
            image_request_mode:'openai',
            image_edit_route:'general',
            image_generation_endpoint:'',
            image_edit_endpoint:'',
            enabled:true,
            explicitly_added:true,
            primary:false,
            image_models:[],
            chat_models:[],
            video_models:[],
            model_protocols:{},
            has_key:false,
            key_preview:''
        };
        providers.push(item);
    }
    item.id = preset.id;
    item.name = item.name || preset.name;
    item.base_url = '';
    item.protocol = preset.protocol;
    initializeCliProvider(item, preset.protocol);
    selectedId = item.id;
    renderProviderList();
    renderEditor();
    if(protocolInput) protocolInput.value = preset.protocol;
    const ok = await saveProviders();
    if(ok){
        selectedId = item.id;
        renderEditor();
        if(protocolInput) protocolInput.value = preset.protocol;
        setStatus(trf('api.cliProviderAdded', {name: preset.name}), 'success');
    }
}
async function deleteProvider(){
    const item = provider();
    if(!item) return;
    if(!await requestApiActionConfirmation({
        label:tr('api.deleteProvider'),
        description:trf('api.confirmDeleteProvider', {name:item.name || item.id}),
        confirmLabel:tr('common.delete')
    })) return;
    providers = providers.filter(p => p.id !== item.id);
    selectedId = providers[0]?.id || '';
    renderEditor();
    if(await requestAutoSave()) await closeProviderEditor();
}
async function saveVolcengineAssetKeys(){
    const item = provider();
    if(!item || item.id !== 'volcengine') return;
    const ak = volcAkInput?.value.trim() || '';
    const sk = volcSkInput?.value.trim() || '';
    if(!ak && !sk){ showError(tr('api.enterVolcAssetKey')); return; }
    syncEditor();
    const ok = await saveProviders();
    if(ok){
        if(volcAkInput) volcAkInput.value = '';
        if(volcSkInput) volcSkInput.value = '';
    }
}
async function clearVolcengineAssetKeys(){
    const item = provider();
    if(!item || item.id !== 'volcengine') return;
    if(!await requestApiActionConfirmation({
        label:tr('api.clearVolcAssetKeys'),
        description:tr('api.confirmClearVolcAssetKeys'),
        confirmLabel:tr('api.confirmClearAction')
    })) return;
    item._clearVolcengineAccessKey = true;
    item._clearVolcengineSecretKey = true;
    const ok = await requestAutoSave({affectsVerification:true});
    if(ok){
        if(volcAkInput) volcAkInput.value = '';
        if(volcSkInput) volcSkInput.value = '';
    }
}
function updateModelProtocol(kind, index, value){
    const item = provider();
    const key = kind === 'image' ? 'image_models' : kind === 'video' ? 'video_models' : 'chat_models';
    const name = String(item[key]?.[index] || '').trim();
    if(!name) return;
    if(!item.model_protocols || typeof item.model_protocols !== 'object') item.model_protocols = {};
    const proto = String(value || '').trim().toLowerCase();
    if(proto === 'openai' || proto === 'gemini'){
        item.model_protocols[name] = proto;
    } else {
        delete item.model_protocols[name];
    }
}
async function loadProviders({preserveSelection=false}={}){
    const message = document.getElementById('providers-message');
    const editor = document.getElementById('providerEditor');
    const previousId = selectedId;
    const initialRevision = autoSaveState.revision;
    if(!editor.hidden) cancelModelRequest();
    message.hidden = true;
    document.getElementById('retryProviders').hidden = true;
    try {
        const response = await fetch('/api/providers', {cache:'no-store'});
        if(!response.ok) throw new Error(tr('api.loadFailed'));
        const data = await response.json();
        if(preserveSelection && (autoSaveState.revision !== initialRevision || autoSaveState.inFlight)) return;
        providers = data.providers || [];
        rememberProviderConnections(providers);
        if(!preserveSelection || !providers.some(item => item.id === selectedId)) selectedId = providers[0]?.id || '';
        if(!editor.hidden){
            clearConnectionVerification();
            resetModelDiscovery();
            if(previousId !== selectedId){
                editor.hidden = true;
                document.getElementById('providerOverview').hidden = false;
            }
        }
        renderEditor();
        autoSaveState.dirty = false;
        autoSaveState.lastError = '';
        setAutoSavePhase('saved');
        setStatus('');
        renderProviderList();
        window.ProviderModels?.refresh();
        if(!editor.hidden) void loadProviderModelCatalog();
    } catch(err) {
        autoSaveState.lastError = tr('api.loadFailed');
        setAutoSavePhase('error');
        message.textContent = tr('api.loadFailed');
        message.hidden = false;
        document.getElementById('retryProviders').hidden = false;
    }
}
async function saveProviders({silent=false, expectedRevision=null}={}){
    syncEditor();
    providers.forEach(item => {
        item.id = normalizeId(item.id);
        applyLockedRecommendedProtocol(item);
        item.protocol = item.id === 'volcengine'
            ? 'volcengine'
            : API_PROTOCOLS.includes(String(item.protocol || '').toLowerCase()) ? String(item.protocol).toLowerCase() : 'openai';
        const isCliProtocol = CLI_PROTOCOLS.has(item.protocol);
        item.image_request_mode = normalizeImageRequestMode(
            item.id === 'volcengine' || isCliProtocol
                ? 'openai'
                : item.image_request_mode
        );
        item.image_edit_route = normalizeImageEditRoute(
            item.id === 'volcengine' || isCliProtocol
                ? 'general'
                : item.image_edit_route
        );
        item.image_models = unique(item.image_models || []);
        item.chat_models = unique(item.chat_models || []);
        item.video_models = unique(item.video_models || []);
        const modelNameSource = (item.model_names && typeof item.model_names === 'object') ? item.model_names : {};
        const modelNameMap = {};
        [...item.image_models, ...item.chat_models, ...item.video_models].forEach(model => {
            const raw = String(model || '').trim();
            const label = String(modelNameSource[raw] || '').trim();
            if(raw && label && label !== raw) modelNameMap[raw] = label;
        });
        item.model_names = modelNameMap;
    });
    if(new Set(providers.map(item => item.id)).size !== providers.length){
        showError(tr('api.duplicateId'));
        return false;
    }
    if(!silent) setStatus(tr('api.saving'));
    try {
        const res = await fetch('/api/providers', {
            method:'PUT',
            headers:{'Content-Type':'application/json'},
            body:JSON.stringify(providers.map(item => ({
                id:item.id,
                name:item.name,
                base_url:item.base_url,
                protocol:item.id === 'volcengine' ? 'volcengine' : (item.protocol || 'openai'),
                image_request_mode:item.image_request_mode || 'openai',
                image_edit_route:item.image_edit_route || 'general',
                image_generation_endpoint:item.image_generation_endpoint || '',
                image_edit_endpoint:item.image_edit_endpoint || '',
                enabled:item.enabled !== false,
                explicitly_added:item.explicitly_added === true,
                primary:false,
                image_models:item.image_models || [],
                chat_models:item.chat_models || [],
                video_models:item.video_models || [],
                model_names:(item.model_names && typeof item.model_names === 'object') ? item.model_names : {},
                model_protocols:(item.model_protocols && typeof item.model_protocols === 'object') ? item.model_protocols : {},
                volcengine_project_name:item.volcengine_project_name || '',
                volcengine_region:item.volcengine_region || '',
                volcengine_access_key_id:item.volcengine_access_key_id || undefined,
                volcengine_secret_access_key:item.volcengine_secret_access_key || undefined,
                api_key:item.api_key || undefined,
                add_api_keys:Array.isArray(item._addApiKeys) && item._addApiKeys.length ? item._addApiKeys : undefined,
                remove_key_ids:Array.isArray(item._removeKeyIds) && item._removeKeyIds.length ? item._removeKeyIds : undefined,
                key_strategy:item.key_strategy === 'failover' ? 'failover' : 'round_robin',
                clear_key:item._clearKey === true || Boolean(!item.api_key && providerChangesKeyOrigin(item, item.base_url)),
                clear_volcengine_access_key_id:item._clearVolcengineAccessKey === true,
                clear_volcengine_secret_access_key:item._clearVolcengineSecretKey === true
            })))
        });
        if(!res.ok) throw new Error((await res.json()).detail || tr('api.saveFailed'));
        const data = await res.json();
        if(data.providers) rememberProviderConnections(data.providers);
        const hasNewerLocalChanges = expectedRevision !== null && autoSaveState.revision !== expectedRevision;
        if(!hasNewerLocalChanges){
            providers = data.providers || providers;
            providers.forEach(item => {
                delete item.api_key;
                delete item._addApiKeys;
                delete item._removeKeyIds;
                delete item._draftKeyOrigin;
                delete item.volcengine_access_key_id;
                delete item.volcengine_secret_access_key;
                delete item._clearKey;
                delete item._clearVolcengineAccessKey;
                delete item._clearVolcengineSecretKey;
            });
            selectedId = provider()?.id || providers[0]?.id || '';
            renderEditor();
        }
        if(!silent) setStatus(tr('api.saved'), 'success');
        // 广播变更，画布等其他 iframe 立即重新拉取最新平台/模型列表
        broadcastStudioApiChange('providers-changed');
        window.ProviderModels?.refresh();
        return true;
    } catch(err) {
        autoSaveState.lastError = err.message || tr('api.saveFailed');
        if(!silent) setStatus(autoSaveState.lastError, 'danger');
        return false;
    }
}
function escapeHtml(str){
    return String(str || '').replace(/[&<>"']/g, s => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[s]));
}
function escapeAttr(str){ return escapeHtml(str).replace(/`/g, '&#96;'); }
const PROVIDER_PRESETS = [
    {id:'openai', name:'OpenAI', base_url:'https://api.openai.com/v1', protocol:'openai', group:'providers.api'},
    {id:'gemini', name:'Google Gemini', base_url:'https://generativelanguage.googleapis.com/v1beta', protocol:'gemini', group:'providers.api'},
    {id:'apimart', name:'APIMart', base_url:'https://api.apimart.ai/v1', protocol:'apimart', group:'providers.api'},
    {id:'volcengine', nameKey:'api.volcengine', base_url:VOLCENGINE_DEFAULT_BASE_URL, protocol:'volcengine', group:'providers.api'},
    {id:'deepseek', name:'DeepSeek', base_url:'https://api.deepseek.com', protocol:'openai', group:'providers.api'},
    {id:'openrouter', name:'OpenRouter', base_url:'https://openrouter.ai/api/v1', protocol:'openai', group:'providers.api'},
    {id:'siliconflow', nameKey:'providers.siliconflow', base_url:'https://api.siliconflow.cn/v1', protocol:'openai', group:'providers.api'},
    {id:'dashscope', nameKey:'providers.dashscope', base_url:'https://dashscope.aliyuncs.com/compatible-mode/v1', protocol:'openai', group:'providers.api'},
    {id:'zhipu', nameKey:'providers.zhipu', base_url:'https://open.bigmodel.cn/api/paas/v4', protocol:'openai', group:'providers.api'},
    ...Object.values(CLI_PROVIDER_PRESETS).map(preset => ({...preset, group:'providers.cli'})),
    {id:'custom', nameKey:'providers.custom', group:'providers.custom'},
];
let presetSearch = '';
let modelFetchRevision = 0;
function resetModelDiscovery(){
    cancelModelRequest();
    pickerProviderId = '';
    modelPickerUpdatePending = false;
    setFetchedModelState({});
    setModelSource('catalog');
    document.getElementById('modelDiscoveryResults').hidden = true;
    hideModelDiscoveryError();
    closeManualModel(false);
}
function providerPresetName(preset){
    return preset.name || tr(preset.nameKey);
}
function fillMissingPresetUrl(item){
    if(CLI_PROTOCOLS.has(item.protocol) || String(item.base_url || '').trim()) return false;
    const preset = PROVIDER_PRESETS.find(entry => entry.id === item.id && entry.base_url);
    if(!preset) return false;
    item.base_url = preset.base_url;
    item.protocol ||= preset.protocol;
    return true;
}
function providerPresetNames(preset){
    const lookup = window.StudioI18n?.t;
    const names = preset.nameKey && lookup ? ['zh', 'en'].map(lang => lookup(preset.nameKey, lang)) : [preset.name];
    const aliases = preset.base_url && lookup
        ? ['zh', 'en'].flatMap(lang => lookup(`providers.searchAliases.${preset.id}`, lang).split('|')) : [];
    return [preset.id, ...names, ...aliases].filter(Boolean);
}
function matchesProviderPreset(preset, query){
    const normalize = value => value.normalize('NFKC').toLowerCase().replace(/[\s_-]+/g, '');
    const term = normalize(query);
    return [...providerPresetNames(preset), preset.base_url || '']
        .some(value => normalize(value).includes(term));
}
function matchingBaseUrlPresets(){
    const item = provider();
    const query = baseInput.value.trim();
    if(!item || CLI_PROTOCOLS.has(item.protocol) || CLI_PROTOCOLS.has(item.id) || lockedRecommendedApi(item)) return [];
    if(!query){
        if(PROVIDER_PRESETS.some(entry => entry.id === item.id && entry.base_url)) return [];
        const exact = value => value.trim().normalize('NFKC').toLowerCase();
        const name = exact(nameInput.value);
        return PROVIDER_PRESETS.filter(preset => preset.base_url
            && providerPresetNames(preset).some(alias => exact(alias) === name));
    }
    return PROVIDER_PRESETS.filter(preset => preset.base_url && preset.base_url !== query
        && (item.id !== 'volcengine' || preset.protocol === 'volcengine') && matchesProviderPreset(preset, query));
}
function renderBaseUrlSuggestions(){
    const matches = matchingBaseUrlPresets();
    baseUrlSuggestions.hidden = !matches.length;
    baseUrlSuggestions.innerHTML = matches.map(preset => `<ic-button type="button" size="small" hierarchy="secondary" data-preset="${preset.id}">${escapeHtml(providerPresetName(preset))}</ic-button>`).join('');
}
async function chooseBaseUrlPreset(id){
    const preset = matchingBaseUrlPresets().find(match => match.id === id);
    const item = provider();
    if(!preset || !item) return;
    const needsKey = providerChangesKeyOrigin(item, preset.base_url);
    if(keyInputOrigin !== connectionOrigin(preset.base_url)) keyInput.value = '';
    baseInput.value = preset.base_url;
    baseInput.setCustomValidity('');
    protocolInput.value = preset.protocol;
    imageRequestModeInput.value = 'openai';
    baseUrlSuggestions.hidden = true;
    baseInput.focus();
    if(await requestAutoSave({affectsVerification:true}) && needsKey && selectedId === item.id && !provider()?.has_key){
        setStatus(tr('providers.newAddressKey'));
    }
}
function renderProviderPresets(event){
    if(event) presetSearch = eventControlValue(event, document.getElementById('providerPresetSearch')).trim().toLowerCase();
    document.getElementById('providerPresets').innerHTML = ['providers.api', 'providers.cli', 'providers.custom'].map(group => {
        const presets = PROVIDER_PRESETS.filter(preset => preset.group === group && matchesProviderPreset(preset, presetSearch));
        if(!presets.length) return '';
        return `<section><h3>${escapeHtml(tr(group))}</h3><div class="provider-preset-grid">${presets.map(preset => `<ic-button hierarchy="secondary" onclick="chooseProviderPreset('${preset.id}')">${escapeHtml(providerPresetName(preset))}</ic-button>`).join('')}</div></section>`;
    }).join('') || `<p>${escapeHtml(tr('providers.noResults'))}</p>`;
}
function openProviderChooser(){
    presetSearch = '';
    document.getElementById('providerPresetSearch').value = '';
    renderProviderPresets();
    document.getElementById('providerChooser').show();
}
async function chooseProviderPreset(id){
    const preset = PROVIDER_PRESETS.find(entry => entry.id === id);
    if(!preset) return;
    await document.getElementById('providerChooser').hide();
    if(providers.some(item => item.id === id)) return selectProvider(id);
    if(CLI_PROTOCOLS.has(preset.protocol)){
        await addCliProvider(preset.protocol);
    } else {
        addProvider();
        const item = provider();
        if(id !== 'custom') {
            Object.assign(item, {id:preset.id, name:providerPresetName(preset), base_url:preset.base_url, protocol:preset.protocol});
            selectedId = item.id;
        }
        renderEditor();
        await requestAutoSave();
    }
    showProviderEditor();
}
function showProviderEditor(){
    resetModelDiscovery();
    document.getElementById('providerOverview').hidden = true;
    document.getElementById('providerEditor').hidden = false;
    window.scrollTo(0, 0);
    document.getElementById('providerName').setAttribute('tabindex', '-1');
    document.getElementById('providerName').focus();
    void loadProviderModelCatalog();
}
async function closeProviderEditor(){
    if(modelAdditionPending) return;
    if(!await window.ProviderModels.flush() || !await commitAutoSave()) return;
    clearConnectionVerification();
    resetModelDiscovery();
    document.getElementById('providerEditor').hidden = true;
    document.getElementById('providerOverview').hidden = false;
    renderProviderList();
    [...providerList.querySelectorAll('.provider-summary')].find(row => row.dataset.providerId === selectedId)?.querySelector('button')?.focus();
}
async function toggleProvider(id, enabled){
    if(!await window.ProviderModels.flush() || !await commitAutoSave()) {
        renderProviderList();
        return;
    }
    const item = providers.find(entry => entry.id === id);
    if(!item) return;
    const previous = item.enabled;
    item.enabled = enabled;
    const previouslyAdded = item.explicitly_added;
    item.explicitly_added = true;
    if(!await requestAutoSave()){
        item.enabled = previous;
        item.explicitly_added = previouslyAdded;
    }
    renderProviderList();
}
function openManualModel(){
    if(!document.getElementById('manualModelPanel').hidden){
        document.getElementById('manualModelId').focus();
        return;
    }
    document.getElementById('manualModelId').value = '';
    document.getElementById('manualModelName').value = '';
    document.getElementById('manualModelType').value = window.ProviderModels.activeType === 'text' ? 'chat' : window.ProviderModels.activeType;
    document.getElementById('manualModelError').hidden = true;
    document.getElementById('manualModelPanel').hidden = false;
    document.getElementById('manualModelToggle').setAttribute('aria-expanded', 'true');
    document.getElementById('manualModelId').focus();
}
function closeManualModel(restoreFocus = true){
    document.getElementById('manualModelPanel').hidden = true;
    document.getElementById('manualModelToggle').setAttribute('aria-expanded', 'false');
    if(restoreFocus) document.getElementById('manualModelToggle').focus();
}
async function submitManualModel(){
    if(modelAdditionPending) return;
    const model = document.getElementById('manualModelId').value.trim();
    const name = document.getElementById('manualModelName').value.trim();
    const kind = document.getElementById('manualModelType').value;
    const error = document.getElementById('manualModelError');
    if(!model) {
        error.textContent = tr('providers.modelIdRequired');
        error.hidden = false;
        document.getElementById('manualModelId').focus();
        return;
    }
    const providerId = provider()?.id;
    if(!providerId) return;
    const field = `${kind}_models`;
    if((provider()[field] || []).includes(model)) {
        error.textContent = tr('providers.modelExists');
        error.hidden = false;
        return;
    }
    const button = document.getElementById('manualModelSubmit');
    setModelAdditionPending(true);
    button.disabled = true;
    try {
        if(!await window.ProviderModels.flush() || !await commitAutoSave() || selectedId !== providerId) return;
        const item = provider();
        const previousNames = {...item.model_names};
        item[field] = [...(item[field] || []), model];
        if(name) item.model_names = {...item.model_names, [model]:name};
        if(await requestAutoSave()){
            await window.ProviderModels.loadInventory();
            window.ProviderModels.selectType(kind);
            setModelAdditionPending(false);
            closeModelPicker();
            closeManualModel();
        }
        else {
            item[field] = item[field].filter(value => value !== model);
            item.model_names = previousNames;
            error.textContent = tr('api.saveFailed');
            error.hidden = false;
        }
    } finally {
        setModelAdditionPending(false);
        button.disabled = false;
    }
}
window.ProviderConnections = Object.freeze({
    flush: commitAutoSave,
    reload: () => loadProviders({preserveSelection:true}),
    async removeModel(kind, model, aliases = []) {
        const fieldKind = kind === 'text' ? 'chat' : kind;
        const item = provider();
        const previous = [...(item[`${fieldKind}_models`] || [])];
        const removedIds = new Set([model, ...aliases]);
        const names = Object.fromEntries(Object.entries(item.model_names || {}).filter(([id]) => removedIds.has(id)));
        const protocols = Object.fromEntries(Object.entries(item.model_protocols || {}).filter(([id]) => removedIds.has(id)));
        const inventory = window.ProviderModels.captureRemoval(kind, model);
        item[`${fieldKind}_models`] = (item[`${fieldKind}_models`] || []).filter(value => value !== model && !aliases.includes(value));
        if(await requestAutoSave()){
            removedModel = {providerId:item.id, fieldKind, previous, names, protocols, inventory};
            document.getElementById('modelUndo').hidden = false;
        } else {
            item[`${fieldKind}_models`] = previous;
            Object.assign(item.model_names, names);
            Object.assign(item.model_protocols ||= {}, protocols);
        }
    },
});
let removedModel = null;
async function undoRemoveModel(){
    if(!removedModel) return;
    const removal = removedModel;
    const item = providers.find(entry => entry.id === removal.providerId);
    if(!item) return;
    const current = item[`${removal.fieldKind}_models`] || [];
    item[`${removal.fieldKind}_models`] = [...new Set([...removal.previous, ...current])];
    Object.assign(item.model_names ||= {}, removal.names);
    Object.assign(item.model_protocols ||= {}, removal.protocols);
    if(await requestAutoSave() && await window.ProviderModels.restoreRemoval(removal.inventory)){
        removedModel = null;
        document.getElementById('modelUndo').hidden = true;
    }
}
function checkProviderKey(item){
    const requiresKey = !CLI_PROTOCOLS.has(protocolInput?.value || item.protocol);
    if(!requiresKey || (item.has_key && !providerChangesKeyOrigin(item, baseInput.value)) || currentProviderApiKey(item)) return true;
    document.getElementById('connectionDetails').open = true;
    const input = document.querySelector('#providerOnboardingHost .provider-onboarding-key-input') || keyInput;
    const field = input.closest('ic-form-field');
    if(field) field.setAttribute('validation', tr('api.enterKeyAlert'));
    else input.setCustomValidity(tr('api.enterKeyAlert'));
    input.reportValidity();
    input.addEventListener('input', () => {
        field?.removeAttribute('validation');
        input.setCustomValidity('');
    }, {once:true});
    input.focus();
    return false;
}
window.addEventListener('provider-models-saved', event => {
    Object.values(event.detail.models || {}).flat().forEach(model => {
        const item = providers.find(entry => entry.id === model.provider_id);
        if(item) {
            item.model_names ||= {};
            [model.model, ...(model.aliases || [])].forEach(alias => { item.model_names[alias] = model.name; });
        }
    });
});
function receiveProviderChange(event){
    if(event.data?.type !== 'providers-changed' || event.data.source === apiSettingsChangeSource
        || autoSaveState.dirty || autoSaveState.inFlight) return;
    clearConnectionVerification();
    void loadProviders({preserveSelection:true});
}
try {
    const channel = new BroadcastChannel('studio-api');
    channel.onmessage = receiveProviderChange;
} catch (_) {}
window.addEventListener('message', event => {
    if(event.origin === location.origin) receiveProviderChange(event);
    if(event.data?.type === 'studio-lang' && window.StudioI18n) {
        window.StudioI18n.set(event.data.lang);
        renderEditor();
    }
});
window.addEventListener('studio-lang-change', () => {
    renderEditor();
    setAutoSavePhase();
    if(document.getElementById('providerChooser').open) renderProviderPresets();
    renderConnectionVerification();
    if(pickerProviderId === selectedId) renderModelPicker();
});
window.onload = () => {
    if(window.StudioI18n) window.StudioI18n.apply();
    loadProviders();
    document.getElementById('connectionVerificationResult')?.addEventListener('ic-dismiss', () => {
        connectionVerificationResult = null;
    });
    document.addEventListener('input', handleAutoSaveInput);
    document.addEventListener('focusout', handleAutoSaveFocusOut);
    document.addEventListener('keydown', handleAutoSaveKeyDown);
    if(protocolInput) protocolInput.addEventListener('ic-change', () => {
        syncEditor();
        updateProtocolFromInput();
        requestAutoSave({affectsVerification:true});
    });
    nameInput.addEventListener('input', () => {
        if(!baseInput.value.trim()) renderBaseUrlSuggestions();
    });
    baseInput.addEventListener('input', () => {
        updateApimartDomesticHint();
        renderBaseUrlSuggestions();
    });
    baseInput.addEventListener('keydown', event => {
        if(baseUrlSuggestions.hidden) return;
        if(event.key === 'Escape') baseUrlSuggestions.hidden = true;
        if(event.key === 'Enter' && baseUrlSuggestions.childElementCount === 1){
            event.preventDefault();
            void chooseBaseUrlPreset(baseUrlSuggestions.firstElementChild.dataset.preset);
        }
    });
    baseUrlSuggestions.addEventListener('click', event => {
        const id = event.target.closest('ic-button[data-preset]')?.dataset.preset;
        if(id) void chooseBaseUrlPreset(id);
    });
    if(imageRequestModeInput) imageRequestModeInput.addEventListener('ic-change', () => {
        const item = provider();
        if(!item) return;
        if(applyLockedRecommendedProtocol(item)){
            if(protocolInput) protocolInput.value = item.protocol;
            imageRequestModeInput.value = item.image_request_mode;
            return;
        }
        item.image_request_mode = normalizeImageRequestMode(imageRequestModeInput.value);
        requestAutoSave({affectsVerification:true});
    });
    if(imageEditRouteInput) imageEditRouteInput.addEventListener('ic-change', () => {
        const item = provider();
        if(!item) return;
        item.image_edit_route = normalizeImageEditRoute(imageEditRouteInput.value);
        requestAutoSave({affectsVerification:true});
    });
    if(keyStrategyInput){
        const handleKeyStrategyChange = () => {
            const item = provider();
            if(!item) return;
            const next = keyStrategyInput.value === 'failover' ? 'failover' : 'round_robin';
            if(item.key_strategy === next) return;
            item.key_strategy = next;
            requestAutoSave({immediate:true, reason:'setting'});
        };
        keyStrategyInput.addEventListener('change', handleKeyStrategyChange);
        keyStrategyInput.addEventListener('ic-change', handleKeyStrategyChange);
    }
    if(backupKeyInput) backupKeyInput.addEventListener('keydown', event => {
        if(event.key === 'Enter'){
            event.preventDefault();
            addBackupKey();
        }
    });
    [keyInput].forEach(input => {
        if(input) input.addEventListener('input', () => {
            keyInputOrigin = connectionOrigin(baseInput.value);
            refreshProviderOnboarding();
            if(input === keyInput) updateApimartDomesticHint();
        });
    });
    document.getElementById('pickerCategoryTabs')?.addEventListener('ic-change', event => {
        selectPickerCat(event.detail?.value || 'all');
    });
    document.getElementById('manualModelId').addEventListener('input', () => {
        document.getElementById('manualModelError').hidden = true;
    });
};
