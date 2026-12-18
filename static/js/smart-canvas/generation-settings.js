/*
 * Smart Canvas Generation Settings Module
 *
 * Owns the active Generation Settings state, normalization, recent-mode
 * snapshots and per-Node persistence. The Interface always returns clones.
 */
let settings = {
    engine:'api',
    apiKind:'image',
    provider_id:'',
    model:'',
    ratio:'square',
    resolution:'1k',
    customRatio:'',
    customRatioWidth:'',
    customRatioHeight:'',
    customSize:'',
    customWidth:'',
    customHeight:'',
    quality:'auto',
    thinking_level:'',
    background:'',
    outputFormat:'',
    frameSize:'512x512',
    frameCount:9,
    frameDurationMs:200,
    outputCompression:'',
    transparentPng:false,
    count:1,
    videoProvider:'',
    videoModel:'',
    videoDuration:5,
    videoAspect:'16:9',
    videoResolution:'',
    videoEnhancePrompt:false,
    videoEnableUpsample:false,
    videoWatermark:false,
    videoCameraFixed:false,
    videoGenerateAudio:false,
    videoReferenceMode:'multimodal_all_around',
    videoMultimodal:true,
    _videoMultimodalUserSet:false,
    videoUseFrameRoles:false,
    videoTrustedAsset:false,
    videoTrustedSource:'library',
    videoTempShLinks:[],
    width:1024,
    height:1024,
    promptH:124
};
function cloneSmartSettings(source=settings){
    try {
        return JSON.parse(JSON.stringify(source || {}));
    } catch(e) {
        return {...(source || {})};
    }
}
function settingsForStorage(source=settings){
    const clean = cloneSmartSettings(source);
    clean.videoTempShLinks = (clean.videoTempShLinks || []).filter(item => item?.manual === true);
    // Canvas layout is shared Canvas state, never a Generation Settings or
    // cross-Canvas recent preference.
    delete clean.generationBatchLayout;
    delete clean._imageCapabilityWarning;
    delete clean._imageCapabilityWarningKey;
    return clean;
}
function normalizeSmartVideoModeSettings(target, preferMultimodal=false){
    if(!target || typeof target !== 'object') return target;
    const validModes = new Set(['image_to_video','multimodal_all_around','first_last_frames']);
    let mode = String(target.videoReferenceMode || '');
    if(!validModes.has(mode)){
        if(target.videoUseFrameRoles) mode = 'first_last_frames';
        else mode = target.videoMultimodal === false ? 'image_to_video' : 'multimodal_all_around';
    }
    if(preferMultimodal && mode !== 'first_last_frames' && target._videoMultimodalUserSet !== true){
        mode = 'multimodal_all_around';
    }
    target.videoReferenceMode = mode;
    target.videoUseFrameRoles = mode === 'first_last_frames';
    target.videoMultimodal = mode === 'multimodal_all_around';
    return target;
}
function isApiLikeEngine(engine){
    return ['api', 'volcengine'].includes(String(engine || '').toLowerCase());
}
function smartLoopRoundSettings(runSettings, ctx=smartLoopContext){
    const next = {...(runSettings || {})};
    const imageCountEngine = isApiLikeEngine(next.engine) && next.apiKind !== 'video';
    if(ctx?.nodeId && imageCountEngine){
        next.count = 1;
    }
    return next;
}
function isGptImageAutoSizeModel(model){
    const raw = String(model || '').trim().toLowerCase();
    const normalized = raw.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    const compact = raw.replace(/[^a-z0-9]+/g, '');
    return normalized === 'gpt-image-2'
        || normalized.startsWith('gpt-image-2-')
        || normalized.endsWith('-gpt-image-2')
        || normalized.includes('-gpt-image-2-')
        || compact === 'gptimage2'
        || compact.startsWith('gptimage2')
        || compact.endsWith('gptimage2');
}
function defaultSmartApiResolution(model){
    return '1k';
}
const SMART_IMAGE_RATIO_KEYS = new Set([
    'square',
    'portrait',
    'landscape',
    'portrait43',
    'landscape43',
    'story',
    'wide',
    'ultrawide',
    'ultratall',
    'source',
    'custom'
]);
function smartPositivePair(value, separatorPattern){
    const parts = String(value || '').trim().split(separatorPattern);
    if(parts.length !== 2) return false;
    return parts.every(part => Number(part) > 0);
}
function validateSmartImageSize(source={}, {
    prefix='',
    allowAuto=false,
    references=[],
    capability=null
}={}){
    const capabilityModule = window.SmartCanvasModules?.imageCapabilities;
    if(capabilityModule?.validate){
        return capabilityModule.validate(source, {
            prefix,
            references,
            capability:capability || capabilityModule.fallback(),
            allowInternalCustom:Boolean(source?.outpaintResolutionLocked)
        });
    }
    const resolutionKey = prefix ? `${prefix}Resolution` : 'resolution';
    const ratioKey = prefix ? `${prefix}Ratio` : 'ratio';
    const customSizeKey = prefix ? `${prefix}CustomSize` : 'customSize';
    const customRatioKey = prefix ? `${prefix}CustomRatio` : 'customRatio';
    const resolution = String(source?.[resolutionKey] || '').trim();
    const ratio = String(source?.[ratioKey] || '').trim();
    if(resolution && !['auto','1k','2k','4k','custom'].includes(resolution)){
        return {valid:false, reason:'invalid-resolution', field:resolutionKey};
    }
    if(resolution === 'auto' && !allowAuto){
        return {valid:false, reason:'unsupported-auto', field:resolutionKey};
    }
    if(resolution === 'custom' && !smartPositivePair(source?.[customSizeKey], /[xX*]/)){
        return {valid:false, reason:'invalid-custom-size', field:customSizeKey};
    }
    if(ratio && !SMART_IMAGE_RATIO_KEYS.has(ratio)){
        return {valid:false, reason:'invalid-ratio', field:ratioKey};
    }
    if(
        ['custom','source'].includes(ratio)
        && resolution !== 'custom'
        && !smartPositivePair(source?.[customRatioKey], /[:xX*]/)
    ){
        return {valid:false, reason:'invalid-custom-ratio', field:customRatioKey};
    }
    return {valid:true, reason:'', field:''};
}
const RECENT_SMART_SETTINGS_KEY = 'smart_canvas_recent_run_settings_v1';
const SMART_MODEL_MEMORY_KEY = 'smart_canvas_model_memory_v1';
const MODEL_MEMORY_AVOID_TTL_MS = 24 * 60 * 60 * 1000;
const MODEL_MEMORY_MAX_HISTORY = 6;
const MODEL_MEMORY_AVOIDABLE_FAILURE_CATEGORIES = new Set([
    'monthly_spending_cap',
    'quota_insufficient',
    'credential_missing',
    'credential_invalid',
    'provider_permission_denied',
    'provider_account_restricted',
    'agy_accounts_disabled',
    'model_unavailable',
    'local_dependency_missing',
]);
const initialSmartSettings = cloneSmartSettings(settings);
let canvasDefaultSmartSettings = cloneSmartSettings(settings);
let recentSmartSettingsByMode = {};
let smartModelMemoryState = null;

function smartModelMemoryStorage(){
    try {
        return typeof localStorage !== 'undefined' ? localStorage : null;
    } catch(e) {
        return null;
    }
}
function normalizeModelMemoryKind(kind=''){
    const value = String(kind || '').trim().toLowerCase();
    if(value === 'video') return 'video';
    if(value === 'text' || value === 'prompt' || value === 'chat') return 'text';
    return 'image';
}
function canonicalMemoryModelName(kind, providerId='', model=''){
    const provider = String(providerId || '').trim();
    const raw = String(model || '').trim();
    if(!raw) return '';
    if(normalizeModelMemoryKind(kind) === 'video' && provider === 'jimeng'){
        const videoCaps = window.SmartCanvasModules?.videoCapabilities;
        return videoCaps?.canonicalModel?.(provider, raw) || raw;
    }
    return raw;
}
function smartModelMemoryKey(kind, providerId='', model=''){
    const normalizedKind = normalizeModelMemoryKind(kind);
    const provider = String(providerId || '').trim();
    const canonical = canonicalMemoryModelName(normalizedKind, provider, model);
    if(!provider || !canonical) return '';
    return `${normalizedKind}|${provider}|${canonical}`;
}
function emptySmartModelMemory(){
    return {version:1, scopes:{}, avoided:{}};
}
function pruneSmartModelMemory(state, now=Date.now()){
    if(!state || typeof state !== 'object') return {state:emptySmartModelMemory(), changed:false};
    const next = {
        version:1,
        scopes:state.scopes && typeof state.scopes === 'object' ? state.scopes : {},
        avoided:state.avoided && typeof state.avoided === 'object' ? state.avoided : {},
    };
    let changed = false;
    Object.keys(next.avoided).forEach(key => {
        const item = next.avoided[key];
        const expiresAt = Number(item?.expiresAt || 0);
        if(!item || typeof item !== 'object' || (expiresAt > 0 && expiresAt <= now)){
            delete next.avoided[key];
            changed = true;
        }
    });
    return {state:next, changed};
}
function loadSmartModelMemory(){
    const storage = smartModelMemoryStorage();
    if(!storage){
        smartModelMemoryState = emptySmartModelMemory();
        return smartModelMemoryState;
    }
    try {
        const parsed = JSON.parse(storage.getItem(SMART_MODEL_MEMORY_KEY) || 'null');
        const {state, changed} = pruneSmartModelMemory(parsed);
        smartModelMemoryState = state;
        if(changed) saveSmartModelMemory();
    } catch(e) {
        smartModelMemoryState = emptySmartModelMemory();
    }
    return smartModelMemoryState;
}
function ensureSmartModelMemory(){
    if(!smartModelMemoryState) return loadSmartModelMemory();
    const {state, changed} = pruneSmartModelMemory(smartModelMemoryState);
    smartModelMemoryState = state;
    if(changed) saveSmartModelMemory();
    return smartModelMemoryState;
}
function saveSmartModelMemory(){
    const storage = smartModelMemoryStorage();
    if(!storage || !smartModelMemoryState) return;
    try {
        storage.setItem(SMART_MODEL_MEMORY_KEY, JSON.stringify(smartModelMemoryState));
    } catch(e) {}
}
function classifyModelMemoryFailureCategory(error=null, explicitCategory=''){
    const direct = String(explicitCategory || error?.category || '').trim();
    if(direct && direct !== 'unknown') return direct;
    const feedback = window.SmartCanvasModules?.generationFailureFeedback;
    if(feedback?.classify){
        const payload = typeof error === 'string'
            ? {technicalError:error}
            : (error && typeof error === 'object' ? error : {});
        const classified = feedback.classify(payload);
        if(classified?.category && classified.category !== 'unknown') return classified.category;
    }
    const text = String(
        typeof error === 'string'
            ? error
            : (error?.technicalError || error?.message || error?.error || '')
    ).toLowerCase();
    if(!text) return '';
    if(text.includes('monthly spending cap') || text.includes('monthly_spending_cap')) return 'monthly_spending_cap';
    if(text.includes('insufficient quota') || text.includes('quota exceeded') || text.includes('insufficient balance') || text.includes('credits insufficient')) return 'quota_insufficient';
    if(text.includes('api key is not configured') || text.includes('missing api key')) return 'credential_missing';
    if(text.includes('invalid api key') || text.includes('incorrect api key') || text.includes('authentication failed')) return 'credential_invalid';
    if(text.includes('model_not_found') || text.includes('model_unavailable') || text.includes('model not found')) return 'model_unavailable';
    return '';
}
function isSmartModelAvoided(kind, providerId='', model=''){
    const key = smartModelMemoryKey(kind, providerId, model);
    if(!key) return false;
    const state = ensureSmartModelMemory();
    return Boolean(state.avoided[key]);
}
function modelMemoryMatchesEntry(entry, ref, kind){
    if(!entry || !ref) return false;
    const provider = String(ref.provider_id || '').trim();
    const model = String(ref.model || '').trim();
    if(!provider || !model) return false;
    if(String(entry.provider_id || '').trim() !== provider) return false;
    const normalizedKind = normalizeModelMemoryKind(kind);
    const entryCanonical = canonicalMemoryModelName(normalizedKind, entry.provider_id, entry.model);
    const refCanonical = canonicalMemoryModelName(normalizedKind, provider, model);
    if(entryCanonical === refCanonical) return true;
    return normalizedKind === 'video'
        && provider === 'jimeng'
        && Array.isArray(entry.aliases)
        && entry.aliases.includes(model);
}
function upsertScopeHistory(state, scope, ref, {confirmed=false, now=Date.now()}={}){
    if(!scope) return;
    const provider = String(ref.provider_id || '').trim();
    const model = String(ref.model || '').trim();
    if(!provider || !model) return;
    const list = Array.isArray(state.scopes[scope]) ? state.scopes[scope] : [];
    const existing = list.find(item => item?.provider_id === provider && item?.model === model);
    const filtered = list.filter(item => !(item?.provider_id === provider && item?.model === model));
    const entry = {
        provider_id:provider,
        model,
        confirmed:Boolean(confirmed || existing?.confirmed),
        updatedAt:now,
    };
    state.scopes[scope] = [entry, ...filtered].slice(0, MODEL_MEMORY_MAX_HISTORY);
}
function removeScopeHistory(state, providerId, model, {onlyUnconfirmed=false}={}){
    const provider = String(providerId || '').trim();
    const targetModel = String(model || '').trim();
    if(!provider || !targetModel) return;
    Object.keys(state.scopes).forEach(scope => {
        const list = Array.isArray(state.scopes[scope]) ? state.scopes[scope] : [];
        const next = list.filter(item => {
            if(item?.provider_id !== provider || item?.model !== targetModel) return true;
            return onlyUnconfirmed ? Boolean(item.confirmed) : false;
        });
        if(next.length) state.scopes[scope] = next;
        else delete state.scopes[scope];
    });
}
function scrubAvoidedModelFromRecentSmartSettings(kind, providerId='', model=''){
    const normalizedKind = normalizeModelMemoryKind(kind);
    if(normalizedKind !== 'image' && normalizedKind !== 'video') return;
    const targetKey = smartModelMemoryKey(normalizedKind, providerId, model);
    if(!targetKey) return;
    let changed = false;
    Object.keys(recentSmartSettingsByMode || {}).forEach(modeKey => {
        if(modeKey === '__lastKey') return;
        const saved = recentSmartSettingsByMode[modeKey];
        if(!saved || typeof saved !== 'object') return;
        const isVideoMode = modeKey.endsWith(':video');
        if(normalizedKind === 'video' && isVideoMode){
            if(smartModelMemoryKey('video', saved.videoProvider, saved.videoModel) === targetKey){
                saved.videoProvider = '';
                saved.videoModel = '';
                changed = true;
            }
        } else if(normalizedKind === 'image' && !isVideoMode){
            if(smartModelMemoryKey('image', saved.provider_id, saved.model) === targetKey){
                saved.provider_id = '';
                saved.model = '';
                changed = true;
            }
        }
    });
    if(changed) saveRecentSmartSettings();
}
const smartModelMemory = Object.freeze({
    isAvoided(kind, providerId='', model=''){
        return isSmartModelAvoided(kind, providerId, model);
    },
    rememberSelection({scope='', kind='image', provider_id='', model='', confirmed=false}={}){
        const normalizedKind = normalizeModelMemoryKind(kind);
        const provider = String(provider_id || '').trim();
        const canonical = canonicalMemoryModelName(normalizedKind, provider, model);
        const key = smartModelMemoryKey(normalizedKind, provider, canonical);
        if(!key) return false;
        const state = ensureSmartModelMemory();
        const now = Date.now();
        if(confirmed){
            delete state.avoided[key];
        } else if(state.avoided[key]){
            // Do not promote an avoided model into persistent default memory before it succeeds.
            return false;
        }
        const ref = {provider_id:provider, model:canonical};
        if(scope) upsertScopeHistory(state, String(scope), ref, {confirmed, now});
        upsertScopeHistory(state, normalizedKind, ref, {confirmed, now});
        saveSmartModelMemory();
        return true;
    },
    recordSuccess({scope='', kind='image', provider_id='', model=''}={}){
        return this.rememberSelection({
            scope:scope || normalizeModelMemoryKind(kind),
            kind,
            provider_id,
            model,
            confirmed:true,
        });
    },
    recordFailure({scope='', kind='image', provider_id='', model='', error=null, category=''}={}){
        const normalizedKind = normalizeModelMemoryKind(kind);
        const provider = String(provider_id || '').trim();
        const canonical = canonicalMemoryModelName(normalizedKind, provider, model);
        const key = smartModelMemoryKey(normalizedKind, provider, canonical);
        if(!key) return {avoided:false, category:''};
        const resolvedCategory = classifyModelMemoryFailureCategory(error, category);
        const state = ensureSmartModelMemory();
        const avoidable = MODEL_MEMORY_AVOIDABLE_FAILURE_CATEGORIES.has(resolvedCategory);
        if(avoidable){
            const now = Date.now();
            state.avoided[key] = {
                provider_id:provider,
                model:canonical,
                kind:normalizedKind,
                category:resolvedCategory,
                failedAt:now,
                expiresAt:now + MODEL_MEMORY_AVOID_TTL_MS,
            };
            removeScopeHistory(state, provider, canonical, {onlyUnconfirmed:true});
            scrubAvoidedModelFromRecentSmartSettings(normalizedKind, provider, canonical);
            saveSmartModelMemory();
        } else {
            removeScopeHistory(state, provider, canonical, {onlyUnconfirmed:true});
            saveSmartModelMemory();
        }
        return {avoided:avoidable, category:resolvedCategory};
    },
    pickEntry({entries=[], scope='', kind='image', preferredFinder=null}={}){
        const list = Array.isArray(entries) ? entries.filter(Boolean) : [];
        if(!list.length) return null;
        const normalizedKind = normalizeModelMemoryKind(kind);
        const state = ensureSmartModelMemory();
        const healthy = list.filter(entry => !isSmartModelAvoided(normalizedKind, entry.provider_id, entry.model));
        const candidatePool = healthy.length ? healthy : list;
        const lookupScopes = [];
        if(scope) lookupScopes.push(String(scope));
        if(!lookupScopes.includes(normalizedKind)) lookupScopes.push(normalizedKind);
        for(const scopeKey of lookupScopes){
            const history = Array.isArray(state.scopes[scopeKey]) ? state.scopes[scopeKey] : [];
            for(const ref of history){
                const match = candidatePool.find(entry => modelMemoryMatchesEntry(entry, ref, normalizedKind));
                if(match) return match;
            }
        }
        if(typeof preferredFinder === 'function'){
            const preferred = preferredFinder(candidatePool);
            if(preferred) return preferred;
        }
        return candidatePool[0] || null;
    },
    snapshot(){
        return cloneSmartSettings(ensureSmartModelMemory());
    },
    reset(){
        smartModelMemoryState = emptySmartModelMemory();
        const storage = smartModelMemoryStorage();
        try { storage?.removeItem?.(SMART_MODEL_MEMORY_KEY); } catch(e) {}
    },
});

function smartSettingsModeKey(source=settings){
    const engine = ['api','volcengine'].includes(source?.engine) ? source.engine : 'api';
    if(engine === 'volcengine') return `volcengine:${source?.apiKind === 'video' ? 'video' : 'image'}`;
    return `api:${source?.apiKind === 'video' ? 'video' : 'image'}`;
}
function loadRecentSmartSettings(){
    loadSmartModelMemory();
    try {
        const data = JSON.parse(localStorage.getItem(RECENT_SMART_SETTINGS_KEY) || '{}');
        recentSmartSettingsByMode = data && typeof data === 'object' ? data : {};
    } catch(e) {
        recentSmartSettingsByMode = {};
    }
}
function saveRecentSmartSettings(){
    try {
        localStorage.setItem(RECENT_SMART_SETTINGS_KEY, JSON.stringify(recentSmartSettingsByMode));
    } catch(e) {}
}
function resolveHealthyModeModelSettings(target, modeKey=''){
    if(!target || typeof target !== 'object') return target;
    const isVideo = modeKey ? modeKey.endsWith(':video') : target.apiKind === 'video';
    const kind = isVideo ? 'video' : 'image';
    const providerField = isVideo ? 'videoProvider' : 'provider_id';
    const modelField = isVideo ? 'videoModel' : 'model';
    const currentProvider = String(target[providerField] || '').trim();
    const currentModel = String(target[modelField] || '').trim();
    const avoided = currentProvider && currentModel && isSmartModelAvoided(kind, currentProvider, currentModel);
    if(!avoided && currentProvider && currentModel) return target;
    if(typeof smartModelCatalog === 'function'){
        const entries = smartModelCatalog(kind);
        const preferred = smartModelMemory.pickEntry({
            entries,
            scope:`composer:${kind}`,
            kind,
            preferredFinder:kind === 'image' && typeof smartPreferredDefaultImageEntry === 'function'
                ? smartPreferredDefaultImageEntry
                : null,
        });
        if(preferred){
            target[providerField] = preferred.provider_id;
            target[modelField] = preferred.model;
            return target;
        }
    }
    if(avoided){
        target[providerField] = '';
        target[modelField] = '';
    }
    return target;
}
function recentSmartSettingsForMode(modeKey=''){
    const key = modeKey || recentSmartSettingsByMode.__lastKey || smartSettingsModeKey(settings);
    const saved = recentSmartSettingsByMode[key];
    const recent = saved && typeof saved === 'object' ? cloneSmartSettings(saved) : {};
    delete recent.generationBatchLayout;
    if(Object.keys(recent).length){
        resolveHealthyModeModelSettings(recent, key);
    }
    return recent;
}
function rememberRecentSmartSettings(source=settings, node=null){
    const clean = stripOutpaintDisplaySettings(settingsForStorage(source), node);
    sanitizeSmartApiSelection(clean);
    if(clean.outpaintResolutionLocked === true && clean.resolution === 'custom'){
        clean.resolution = '1k';
        clean.ratio = clean.ratio || 'square';
        clean.customWidth = '';
        clean.customHeight = '';
        clean.customSize = '';
    }
    delete clean.outpaintResolutionLocked;
    const key = smartSettingsModeKey(clean);
    const isVideo = key.endsWith(':video');
    const kind = isVideo ? 'video' : 'image';
    const providerField = isVideo ? 'videoProvider' : 'provider_id';
    const modelField = isVideo ? 'videoModel' : 'model';
    if(isSmartModelAvoided(kind, clean[providerField], clean[modelField])){
        const previous = recentSmartSettingsByMode[key];
        if(
            previous
            && previous[providerField]
            && previous[modelField]
            && !isSmartModelAvoided(kind, previous[providerField], previous[modelField])
        ){
            clean[providerField] = previous[providerField];
            clean[modelField] = previous[modelField];
        } else {
            clean[providerField] = '';
            clean[modelField] = '';
        }
    }
    recentSmartSettingsByMode[key] = settingsForStorage(clean);
    recentSmartSettingsByMode.__lastKey = key;
    saveRecentSmartSettings();
}
function applyRecentSmartSettingsForCurrentMode(){
    const requestedEngine = ['api','volcengine'].includes(settings.engine) ? settings.engine : 'api';
    const requestedApiKind = settings.apiKind === 'video' ? 'video' : 'image';
    const key = smartSettingsModeKey(settings);
    const saved = recentSmartSettingsForMode(key);
    if(!Object.keys(saved).length){
        settings.engine = requestedEngine;
        if(isApiLikeEngine(requestedEngine)) settings.apiKind = requestedApiKind;
        clearVolcengineSelectionOutsideVolcengine(settings);
        resolveHealthyModeModelSettings(settings, key);
        sanitizeSmartApiSelection(settings, {notify:true});
        return;
    }
    settings = {...settings, ...saved, engine:requestedEngine};
    if(isApiLikeEngine(requestedEngine)) settings.apiKind = requestedApiKind;
    clearVolcengineSelectionOutsideVolcengine(settings);
    sanitizeSmartApiSelection(settings, {notify:true});
}
function clearVolcengineSelectionOutsideVolcengine(target=settings){
    if(!target || typeof target !== 'object' || target.engine === 'volcengine') return target;
    if(target.provider_id === 'volcengine') target.provider_id = '';
    if(target.videoProvider === 'volcengine') target.videoProvider = '';
    return target;
}
function smartSettingsForNode(node){
    const nodeSettings = stripOutpaintDisplaySettings(node?.runSettings || {}, node);
    const recentSettings = Object.keys(nodeSettings).length ? {} : recentSmartSettingsForMode();
    let base = {
        ...cloneSmartSettings(canvasDefaultSmartSettings || initialSmartSettings),
        ...recentSettings,
        ...nodeSettings
    };
    if(!Object.prototype.hasOwnProperty.call(nodeSettings, 'transparentPng')){
        base.transparentPng = false;
    }
    if(!Object.keys(nodeSettings).length){
        resolveHealthyModeModelSettings(base, smartSettingsModeKey(base));
    }
    normalizeSmartVideoModeSettings(base, true);
    base = constrainSmartNodeGenerationSettings(node, base);
    return withOutpaintDisplaySettings(node, base);
}
function constrainSmartNodeGenerationSettings(node, source={}){
    const target = cloneSmartSettings(source);
    const eligibility = typeof smartNodeGenerationEligibility === 'function'
        ? smartNodeGenerationEligibility(node)
        : {forcedApiKind:''};
    if(eligibility.forcedApiKind !== 'video') return target;
    const requestedEngine = isApiLikeEngine(target.engine) ? target.engine : 'api';
    const modeSettings = {...target, engine:requestedEngine, apiKind:'video'};
    const recent = recentSmartSettingsForMode(smartSettingsModeKey(modeSettings));
    const constrained = {...modeSettings, ...recent, engine:requestedEngine, apiKind:'video'};
    normalizeSmartVideoModeSettings(constrained, true);
    clearVolcengineSelectionOutsideVolcengine(constrained);
    sanitizeSmartApiSelection(constrained);
    return constrained;
}
function reconcileSmartSettingsAfterCanvasSync({
    canvasSettings={},
    activeNodeId=''
}={}){
    canvasDefaultSmartSettings = {
        ...cloneSmartSettings(initialSmartSettings),
        ...cloneSmartSettings(canvasSettings)
    };
    normalizeSmartVideoModeSettings(canvasDefaultSmartSettings, true);
    const activeNode = activeNodeId
        ? nodes.find(node => String(node.id || '') === String(activeNodeId))
        : activeComposerNode();
    settings = activeNode
        ? smartSettingsForNode(activeNode)
        : resolveHealthyModeModelSettings(
            {...cloneSmartSettings(canvasDefaultSmartSettings), ...recentSmartSettingsForMode(smartSettingsModeKey(canvasDefaultSmartSettings))},
            smartSettingsModeKey(canvasDefaultSmartSettings)
        );
    return cloneSmartSettings(settings);
}
function smartGenerationSettingsForRun({
    nodeId='',
    node=null,
    context=null,
    overrides={},
    outpaintSize=null
}={}){
    const target = node || (nodeId ? nodes.find(item => item.id === nodeId) : null);
    const resolved = target ? smartSettingsForNode(target) : cloneSmartSettings(settings);
    let runSettings = smartLoopRoundSettings({
        ...cloneSmartSettings(settings),
        ...cloneSmartSettings(resolved),
        ...cloneSmartSettings(overrides)
    }, context);
    const outpaintWidth = Math.round(Number(outpaintSize?.width) || 0);
    const outpaintHeight = Math.round(Number(outpaintSize?.height) || 0);
    if(outpaintWidth > 0 && outpaintHeight > 0){
        runSettings = {
            ...runSettings,
            resolution:'custom',
            ratio:'',
            customWidth:outpaintWidth,
            customHeight:outpaintHeight,
            customSize:`${outpaintWidth}x${outpaintHeight}`
        };
        if(isApiLikeEngine(runSettings.engine)) runSettings.apiKind = 'image';
    }
    normalizeSmartVideoModeSettings(runSettings, true);
    const outputKind = isApiLikeEngine(runSettings.engine) && runSettings.apiKind === 'video' ? 'video' : 'image';
    const expectedCount = outputKind === 'video'
        ? 1
        : Math.max(1, Math.min(8, Number(runSettings.count || 1)));
    return {
        settings:cloneSmartSettings(runSettings),
        outputKind,
        expectedCount,
        concurrent:['api','volcengine'].includes(runSettings.engine)
    };
}
function activeSettingsSubject(){
    const active = activeComposerSubject?.id
        ? (nodes.find(n => n.id === activeComposerSubject.id) || activeComposerSubject)
        : window.SmartCanvasModules.viewportSelection.selection.node();
    return isSmartRunnableNode(active) ? active : null;
}
function activeComposerNode(){
    if(!lastComposerNodeId) return null;
    // Composer adds this suffix; colons inside the Node ID are part of its identity.
    const id = String(lastComposerNodeId).replace(/:node$/, '');
    const node = nodes.find(n => n.id === id);
    return isSmartRunnableNode(node) ? node : null;
}
function persistActiveSmartSettings(){
    if(!composer?.classList?.contains('open')) return;
    const subject = activeComposerNode();
    if(!subject) return;
    subject.runSettings = settingsForStorage(settings);
    if(
        referenceGenerationKind(subject)
        && !(subject.images || []).some(item => item?.url)
        && !smartNodeInFlight(subject)
    ){
        const outputKind = isApiLikeEngine(settings.engine) && settings.apiKind === 'video' ? 'video' : 'image';
        if(subject.referenceGenerationKind !== outputKind){
            subject.referenceGenerationKind = outputKind;
            render({syncVirtualization:false,nodeIds:[subject.id],skipDynamicParamsRefresh:true});
        }
    }
    rememberRecentSmartSettings(settings, subject);
}

window.SmartCanvasModules = window.SmartCanvasModules || {};
window.SmartCanvasModules.generationSettings = Object.freeze({
    snapshot(value=null){
        return cloneSmartSettings(value || settings);
    },
    forNode(nodeId=''){
        const node = nodeId ? nodes.find(item => item.id === nodeId) : activeSettingsSubject();
        return cloneSmartSettings(node ? smartSettingsForNode(node) : settings);
    },
    forRun(options={}){
        return smartGenerationSettingsForRun(options);
    },
    reconcileCanvasSync(options={}){
        return reconcileSmartSettingsAfterCanvasSync(options);
    },
    validateImageSize(value, options={}){
        return validateSmartImageSize(value, options);
    },
    remember(value, {nodeId='', node=null}={}){
        const target = node || (nodeId ? nodes.find(item => item.id === nodeId) : null);
        rememberRecentSmartSettings(value, target);
        return cloneSmartSettings(value);
    },
    saveForNode(nodeId, value, {remember=true}={}){
        const node = nodes.find(item => item.id === nodeId);
        if(!node) return null;
        const stored = settingsForStorage(value);
        node.runSettings = stored;
        if(remember) rememberRecentSmartSettings(stored, node);
        return cloneSmartSettings(stored);
    },
    modelMemory:smartModelMemory,
});
