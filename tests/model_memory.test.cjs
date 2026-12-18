const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const feedbackSource = fs.readFileSync(path.join(root, 'static/js/smart-canvas/generation-failure-feedback.js'), 'utf8');
const settingsSource = fs.readFileSync(path.join(root, 'static/js/smart-canvas/generation-settings.js'), 'utf8');
const smartCanvasSource = fs.readFileSync(path.join(root, 'static/js/smart-canvas.js'), 'utf8');

function extractFunction(source, name) {
    const start = source.indexOf(`function ${name}(`);
    assert.notEqual(start, -1, `missing function ${name}`);
    const end = source.indexOf('\nfunction ', start + 1);
    return source.slice(start, end < 0 ? undefined : end).replace(/\n(?:let|const) [^\n]*$/g, '');
}

function createMemoryHarness({storageData = {}, imageEntries = [], videoEntries = [], textEntries = []} = {}) {
    const store = new Map(Object.entries(storageData));
    const localStorage = {
        getItem(key) { return store.has(key) ? store.get(key) : null; },
        setItem(key, value) { store.set(key, String(value)); },
        removeItem(key) { store.delete(key); },
    };
    const sandbox = {
        console,
        Date,
        localStorage,
        window: { SmartCanvasModules: {} },
        nodes: [],
        smartLoopContext: null,
        activeComposerSubject: null,
        lastComposerNodeId: '',
        composer: { classList: { contains: () => false } },
        stripOutpaintDisplaySettings: value => ({ ...(value || {}) }),
        withOutpaintDisplaySettings: (_node, value) => ({ ...(value || {}) }),
        smartModelCatalog: kind => {
            if (kind === 'video') return videoEntries;
            if (kind === 'text') return textEntries;
            return imageEntries;
        },
        smartPreferredDefaultImageEntry: entries => (entries || []).find(e => /nano[-_\s]*banana[-_\s]*3/i.test(`${e.model} ${e.name || ''}`)) || null,
        sanitizeSmartApiSelection: target => target,
        isSmartRunnableNode: node => Boolean(node),
        referenceGenerationKind: () => '',
        smartNodeInFlight: () => false,
        render: () => {},
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(feedbackSource, sandbox);
    vm.runInContext(settingsSource, sandbox);
    vm.runInContext(`
        ${extractFunction(smartCanvasSource, 'smartCatalogEntry')}
        ${extractFunction(smartCanvasSource, 'recordModelOutcomeFromGenerationLog')}
    `, sandbox);
    return {
        sandbox,
        store,
        modelMemory: sandbox.window.SmartCanvasModules.generationSettings.modelMemory,
        generationSettings: sandbox.window.SmartCanvasModules.generationSettings,
        eval: code => vm.runInContext(code, sandbox),
    };
}

const IMAGE_MODELS = [
    { id: 'p1|nano-banana-3', provider_id: 'p1', model: 'nano-banana-3', name: 'Nano Banana 3 (P1)' },
    { id: 'p2|nano-banana-3', provider_id: 'p2', model: 'nano-banana-3', name: 'Nano Banana 3 (P2)' },
    { id: 'p3|gpt-image-2', provider_id: 'p3', model: 'gpt-image-2', name: 'GPT Image 2' },
];

const TEXT_MODELS = [
    { id: 't1|gemini-2.5-pro', provider_id: 't1', model: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
    { id: 't2|gpt-4o', provider_id: 't2', model: 'gpt-4o', name: 'GPT-4o' },
];

const VIDEO_MODELS = [
    { id: 'v1|veo3', provider_id: 'v1', model: 'veo3', name: 'Veo 3' },
    { id: 'v2|seedance-2.5', provider_id: 'v2', model: 'seedance-2.5', name: 'Seedance 2.5' },
];

test('monthly spending cap failure avoids the broken default across outpaint, other AI processors, and composer', () => {
    const h = createMemoryHarness({ imageEntries: IMAGE_MODELS });
    h.eval('loadRecentSmartSettings()');

    // Initially picks first preferred Nano Banana 3 (p1)
    const initial = h.modelMemory.pickEntry({
        entries: IMAGE_MODELS,
        scope: 'outpaint',
        kind: 'image',
        preferredFinder: h.sandbox.smartPreferredDefaultImageEntry,
    });
    assert.equal(initial.id, 'p1|nano-banana-3');

    // Outpaint fails with monthly spending cap
    const outcome = h.modelMemory.recordFailure({
        scope: 'outpaint',
        kind: 'image',
        provider_id: 'p1',
        model: 'nano-banana-3',
        error: new Error('Your project has exceeded its monthly spending cap'),
    });
    assert.equal(outcome.avoided, true);
    assert.equal(outcome.category, 'monthly_spending_cap');

    // Next open of outpaint skips p1 and picks healthy preferred p2
    const afterFailure = h.modelMemory.pickEntry({
        entries: IMAGE_MODELS,
        scope: 'outpaint',
        kind: 'image',
        preferredFinder: h.sandbox.smartPreferredDefaultImageEntry,
    });
    assert.equal(afterFailure.id, 'p2|nano-banana-3');

    // Composer default selection (smartCatalogEntry with no explicit model) also avoids p1
    const composerDefault = h.eval("smartCatalogEntry('image', '', '')");
    assert.equal(composerDefault.id, 'p2|nano-banana-3');

    // Reloading from localStorage preserves avoidance
    const h2 = createMemoryHarness({
        storageData: Object.fromEntries(h.store.entries()),
        imageEntries: IMAGE_MODELS,
    });
    h2.eval('loadRecentSmartSettings()');
    const afterReload = h2.modelMemory.pickEntry({
        entries: IMAGE_MODELS,
        scope: 'angle-control',
        kind: 'image',
        preferredFinder: h2.sandbox.smartPreferredDefaultImageEntry,
    });
    assert.equal(afterReload.id, 'p2|nano-banana-3');
});

test('switching to another model and succeeding is remembered across reloads for processors and composer', () => {
    const h = createMemoryHarness({ imageEntries: IMAGE_MODELS });
    h.eval('loadRecentSmartSettings()');

    // Record failure on p1, then user switches to p3|gpt-image-2 in outpaint and succeeds
    h.modelMemory.recordFailure({
        scope: 'outpaint',
        kind: 'image',
        provider_id: 'p1',
        model: 'nano-banana-3',
        error: '已达月度支出上限',
    });
    h.modelMemory.recordSuccess({
        scope: 'outpaint',
        kind: 'image',
        provider_id: 'p3',
        model: 'gpt-image-2',
    });

    // Reload in a fresh session
    const h2 = createMemoryHarness({
        storageData: Object.fromEntries(h.store.entries()),
        imageEntries: IMAGE_MODELS,
    });
    h2.eval('loadRecentSmartSettings()');

    assert.equal(
        h2.modelMemory.pickEntry({ entries: IMAGE_MODELS, scope: 'outpaint', kind: 'image', preferredFinder: h2.sandbox.smartPreferredDefaultImageEntry }).id,
        'p3|gpt-image-2',
    );
    // Shared image scope also benefits local-repair and composer when they have no newer model
    assert.equal(
        h2.modelMemory.pickEntry({ entries: IMAGE_MODELS, scope: 'local-repair', kind: 'image', preferredFinder: h2.sandbox.smartPreferredDefaultImageEntry }).id,
        'p3|gpt-image-2',
    );
    assert.equal(h2.eval("smartCatalogEntry('image', '', '')").id, 'p3|gpt-image-2');
});

test('composer recentSmartSettings scrubs avoided models and falls back to healthy remembered model', () => {
    const h = createMemoryHarness({ imageEntries: IMAGE_MODELS });
    h.eval('loadRecentSmartSettings()');

    // Composer saves p1|nano-banana-3 as recent settings
    h.eval("rememberRecentSmartSettings({engine:'api',apiKind:'image',provider_id:'p1',model:'nano-banana-3',ratio:'square',resolution:'1k'})");
    assert.equal(h.eval("recentSmartSettingsForMode('api:image').provider_id"), 'p1');

    // Later p3 succeeds in outpaint, and p1 hits quota exhaustion
    h.modelMemory.recordSuccess({ scope: 'outpaint', kind: 'image', provider_id: 'p3', model: 'gpt-image-2' });
    h.modelMemory.recordFailure({
        scope: 'composer:image',
        kind: 'image',
        provider_id: 'p1',
        model: 'nano-banana-3',
        error: 'insufficient quota',
    });

    // Recent composer settings and new node settings automatically switch off p1 to healthy p3
    const recent = h.eval("recentSmartSettingsForMode('api:image')");
    assert.equal(recent.provider_id, 'p3');
    assert.equal(recent.model, 'gpt-image-2');

    const newNodeSettings = h.eval("smartSettingsForNode({id:'fresh-node'})");
    assert.equal(newNodeSettings.provider_id, 'p3');
    assert.equal(newNodeSettings.model, 'gpt-image-2');

    // Existing node with explicit saved runSettings is NOT silently rewritten
    const existingNodeSettings = h.eval("smartSettingsForNode({id:'saved-node', runSettings:{engine:'api',apiKind:'image',provider_id:'p1',model:'nano-banana-3'}})");
    assert.equal(existingNodeSettings.provider_id, 'p1');
    assert.equal(existingNodeSettings.model, 'nano-banana-3');
});

test('transient errors do not avoid a model, and later success clears avoidance', () => {
    const h = createMemoryHarness({ imageEntries: IMAGE_MODELS });
    h.eval('loadRecentSmartSettings()');

    h.modelMemory.recordSuccess({ scope: 'outpaint', kind: 'image', provider_id: 'p3', model: 'gpt-image-2' });
    const transient = h.modelMemory.recordFailure({
        scope: 'outpaint',
        kind: 'image',
        provider_id: 'p3',
        model: 'gpt-image-2',
        error: 'network timeout',
    });
    assert.equal(transient.avoided, false);
    assert.equal(h.modelMemory.isAvoided('image', 'p3', 'gpt-image-2'), false);
    assert.equal(
        h.modelMemory.pickEntry({ entries: IMAGE_MODELS, scope: 'outpaint', kind: 'image' }).id,
        'p3|gpt-image-2',
    );

    // Account error marks avoided, then subsequent success clears it
    h.modelMemory.recordFailure({
        scope: 'outpaint',
        kind: 'image',
        provider_id: 'p3',
        model: 'gpt-image-2',
        error: 'invalid api key',
    });
    assert.equal(h.modelMemory.isAvoided('image', 'p3', 'gpt-image-2'), true);

    h.modelMemory.recordSuccess({ scope: 'outpaint', kind: 'image', provider_id: 'p3', model: 'gpt-image-2' });
    assert.equal(h.modelMemory.isAvoided('image', 'p3', 'gpt-image-2'), false);
    assert.equal(
        h.modelMemory.pickEntry({ entries: IMAGE_MODELS, scope: 'outpaint', kind: 'image' }).id,
        'p3|gpt-image-2',
    );
});

test('text and video scopes track memory and avoidance independently via generation logs', () => {
    const h = createMemoryHarness({ imageEntries: IMAGE_MODELS, textEntries: TEXT_MODELS, videoEntries: VIDEO_MODELS });
    h.eval('loadRecentSmartSettings()');

    // Text model t1 fails with monthly spending cap via log hook
    h.sandbox.recordModelOutcomeFromGenerationLog({
        run: { kind: 'text', processorKind: 'reverse-prompt', settings: { provider_id: 't1', model: 'gemini-2.5-pro' } },
        entry: { status: 'failed', error: 'Your project has exceeded its monthly spending cap' },
        errorDetail: { category: 'monthly_spending_cap' },
    });
    assert.equal(h.modelMemory.pickEntry({ entries: TEXT_MODELS, scope: 'reverse-prompt', kind: 'text' }).id, 't2|gpt-4o');
    assert.equal(h.modelMemory.pickEntry({ entries: TEXT_MODELS, scope: 'composer:text', kind: 'text' }).id, 't2|gpt-4o');

    // Video model v2 succeeds via log hook
    h.sandbox.recordModelOutcomeFromGenerationLog({
        run: { kind: 'video', settings: { apiKind: 'video', videoProvider: 'v2', videoModel: 'seedance-2.5' } },
        entry: { status: 'success' },
    });
    assert.equal(h.modelMemory.pickEntry({ entries: VIDEO_MODELS, scope: 'composer:video', kind: 'video' }).id, 'v2|seedance-2.5');
});
