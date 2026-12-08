/*
 * Permanent invariant regression tests converted from frontend counterexamples
 * (CE-13 through CE-18).
 *
 * Every test replays the previously discovered minimal counterexamples (plus
 * edge cases) against production code and asserts the invariant holds.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

globalThis.HTMLElement = globalThis.HTMLElement || class {};
const minimapMod = await import('../static/js/infinite-canvas-ui/canvas-navigation/smart-minimap.js');

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadScripts(relPaths, extraGlobals = {}) {
    const context = {
        console,
        Math,
        Number,
        String,
        Boolean,
        Array,
        Object,
        Set,
        Map,
        WeakMap,
        Date,
        RegExp,
        JSON,
        Error,
        TypeError,
        RangeError,
        Uint8ClampedArray,
        Intl,
        AbortController,
        setTimeout,
        clearTimeout,
        Promise,
        performance,
        ...extraGlobals,
    };
    context.window = context.window || context;
    context.globalThis = context;
    context.self = context;
    vm.createContext(context);
    for (const relPath of relPaths) {
        const absPath = path.join(REPO_ROOT, relPath);
        const code = fs.readFileSync(absPath, 'utf8');
        vm.runInContext(code, context, { filename: absPath });
    }
    return context;
}

// =========================================================================
// CE-13: image-repair-geometry.js:44-54
// Implicit invariant: resize(box, factor, minimum) must never slice off any
// pixel inside `minimum`.
// =========================================================================
test('CE-13: image-repair-geometry.resize always contains fractional minimum rectangles', () => {
    const ctx = loadScripts(['static/js/smart-canvas/image-repair-geometry.js']);
    const repair = ctx.SmartCanvasModules.imageRepairGeometry;

    const cases = [
        { box: { ratio: '1:1', x: 0, y: 0, width: 10, height: 10 }, factor: 0.1, minimum: { x: 0.6, y: 2, width: 8.8, height: 6 } },
        { box: { ratio: '1:1', x: 0, y: 0, width: 10, height: 10 }, factor: 0.1, minimum: { x: 0.6, y: 2, width: 7.4, height: 6 } },
        { box: { ratio: '3:2', x: 10, y: 20, width: 30, height: 20 }, factor: 0.2, minimum: { x: 11.4, y: 21.7, width: 25.9, height: 15.2 } },
        { box: { ratio: '16:9', x: -10, y: -10, width: 32, height: 18 }, factor: 0.5, minimum: { x: -8.3, y: -7.9, width: 20.6, height: 11.5 } },
    ];
    for (const { box, factor, minimum } of cases) {
        const res = repair.resize(box, factor, minimum);
        const [a, b] = box.ratio.split(':').map(Number);
        assert.equal(Number.isInteger(res.x), true);
        assert.equal(Number.isInteger(res.y), true);
        assert.equal(res.width * b, res.height * a);
        assert.ok(res.x <= minimum.x, `left clipped: ${res.x} > ${minimum.x}`);
        assert.ok(res.y <= minimum.y, `top clipped: ${res.y} > ${minimum.y}`);
        assert.ok(res.x + res.width >= minimum.x + minimum.width, `right clipped: ${res.x + res.width} < ${minimum.x + minimum.width}`);
        assert.ok(res.y + res.height >= minimum.y + minimum.height, `bottom clipped: ${res.y + res.height} < ${minimum.y + minimum.height}`);
    }
});

// =========================================================================
// CE-14: canvas-virtualization.js:77-84, 99-114, 129
// Implicit invariants:
// 14a: If a node's true nodeGeometry footprint intersects the viewport,
//      reconcile({ dirtyNodeIds }) MUST include that node in renderSet.
// 14b: Spatial index cell allocation per node is bounded via large-node fallback.
// =========================================================================
test('CE-14: canvas-virtualization tracks text/manifest/grid geometry changes and bounds huge-node buckets', () => {
    const ctx = loadScripts([
        'static/js/smart-canvas/node-geometry.js',
        'static/js/smart-canvas/canvas-virtualization.js',
    ]);
    const geom = ctx.SmartCanvasModules.nodeGeometry;
    const virt = ctx.SmartCanvasModules.canvasVirtualization;

    // --- 14a(i): smart-prompt text grows taller, virtualization re-measures & keeps node visible ---
    const promptNode = { id: 'p1', type: 'smart-prompt', x: 0, y: 0, text: '' };
    let viewport = { x: 0, y: 0, scale: 1 };
    const shell = { width: 400, height: 100 };
    const nodes = [promptNode];

    virt.reset();
    virt.configure({
        overscanViewports: 0,
        getNodes: () => nodes,
        getViewport: () => viewport,
        getShellSize: () => shell,
        measureNode: node => geom.createSession({ nodes }).measure(node.id).footprint,
    });

    const initialFootprint = geom.createSession({ nodes }).measure('p1').footprint;
    assert.equal(initialFootprint.height, 180);
    const initialRender = virt.reconcile({ fullSync: true });
    assert.ok(initialRender.ids.includes('p1'));

    promptNode.text = 'A'.repeat(400);
    const expandedFootprint = geom.createSession({ nodes }).measure('p1').footprint;
    assert.ok(expandedFootprint.height > 350, `expanded height=${expandedFootprint.height}`);

    viewport = { x: 0, y: -260, scale: 1 };
    const afterTextGrow = virt.reconcile({ nodeIds: ['p1'] });
    assert.equal(afterTextGrow.ids.includes('p1'), true);

    // --- 14a(ii): smart-layer-decomposition manifest size grows, virtualization re-measures & keeps node visible ---
    const layerNode = {
        id: 'ld1',
        type: 'smart-layer-decomposition',
        x: 0,
        y: 0,
        images: [{ url: '/layer.png', kind: 'image' }],
        layerDecompositionManifest: { canvas_width: 600, canvas_height: 100 },
    };
    const layerNodes = [layerNode];
    viewport = { x: 0, y: 0, scale: 1 };
    virt.reset();
    virt.configure({
        overscanViewports: 0,
        getNodes: () => layerNodes,
        getViewport: () => viewport,
        getShellSize: () => ({ width: 400, height: 100 }),
        measureNode: node => geom.createSession({ nodes: layerNodes }).measure(node.id).footprint,
    });
    const smallLayer = geom.createSession({ nodes: layerNodes }).measure('ld1').footprint;
    const initialLayerRender = virt.reconcile({ fullSync: true });
    assert.ok(initialLayerRender.ids.includes('ld1'));
    layerNode.layerDecompositionManifest = { canvas_width: 100, canvas_height: 600 };
    const tallLayer = geom.createSession({ nodes: layerNodes }).measure('ld1').footprint;
    assert.ok(tallLayer.height > smallLayer.height + 50);
    viewport = { x: 0, y: -(smallLayer.height + 30), scale: 1 };
    const afterManifestGrow = virt.reconcile({ nodeIds: ['ld1'] });
    assert.equal(afterManifestGrow.ids.includes('ld1'), true);

    // --- 14a(iii): grid-split layout rows/cols change invalidates geometrySignature ---
    const gridNode = {
        id: 'g1',
        type: 'smart-image',
        x: 0,
        y: 0,
        images: [
            { url: '/a.png', kind: 'image', natural_w: 100, natural_h: 100, grid: { type: 'grid-split', cols: 2, rows: 1 } },
            { url: '/b.png', kind: 'image', natural_w: 100, natural_h: 100, grid: { type: 'grid-split', cols: 2, rows: 1 } },
        ],
    };
    const gridNodes = [gridNode];
    viewport = { x: 0, y: 0, scale: 1 };
    virt.reset();
    virt.configure({
        overscanViewports: 0,
        getNodes: () => gridNodes,
        getViewport: () => viewport,
        getShellSize: () => ({ width: 400, height: 100 }),
        measureNode: node => geom.createSession({ nodes: gridNodes }).measure(node.id).footprint,
    });
    const oneRow = geom.createSession({ nodes: gridNodes }).measure('g1').footprint;
    virt.reconcile({ fullSync: true });
    gridNode.images[0].grid = { type: 'grid-split', cols: 1, rows: 2 };
    gridNode.images[1].grid = { type: 'grid-split', cols: 1, rows: 2 };
    const twoRows = geom.createSession({ nodes: gridNodes }).measure('g1').footprint;
    assert.ok(twoRows.height > oneRow.height + 50);
    viewport = { x: 0, y: -(oneRow.height + 20), scale: 1 };
    const afterGridChange = virt.reconcile({ nodeIds: ['g1'] });
    assert.equal(afterGridChange.ids.includes('g1'), true);

    // --- 14b: huge nodes use bounded fallback instead of quadratic cell buckets ---
    let spatialBucketAllocations = 0;
    class CountingMap extends Map {
        set(key, value) {
            if (typeof key === 'string' && /^-?\d+:-?\d+$/.test(key)) {
                spatialBucketAllocations += 1;
            }
            return super.set(key, value);
        }
    }
    const ctx14b = loadScripts(['static/js/smart-canvas/canvas-virtualization.js'], {
        Map: CountingMap,
    });
    const virt14b = ctx14b.SmartCanvasModules.canvasVirtualization;
    const hugeNode = { id: 'huge', type: 'smart-image', x: 0, y: 0, w: 64_000, h: 6_400, images: [] };
    let hugeViewport = { x: 0, y: 0, scale: 1 };
    virt14b.reset();
    virt14b.configure({
        cellSize: 64,
        overscanViewports: 0,
        getNodes: () => [hugeNode],
        getViewport: () => hugeViewport,
        getShellSize: () => ({ width: 800, height: 600 }),
        measureNode: () => ({ x: 0, y: 0, width: 64_000, height: 6_400 }),
    });
    const hugeVisible = virt14b.reconcile({ fullSync: true });
    const diag = virt14b.diagnostics();
    assert.equal(diag.totalNodeCount, 1);
    assert.ok(hugeVisible.ids.includes('huge'));
    assert.ok(spatialBucketAllocations <= 256, `expected bounded bucket allocations, got ${spatialBucketAllocations}`);
    hugeViewport = { x: -100_000, y: 0, scale: 1 };
    const hugeCulled = virt14b.reconcile();
    assert.equal(hugeCulled.ids.includes('huge'), false);
});

// =========================================================================
// CE-15: static/js/infinite-canvas-ui/canvas-navigation/smart-minimap.js:60-61
// Implicit invariant: Minimap framing should be translation-invariant (shifting
// all items and viewport by the same offset preserves scale and padding).
// =========================================================================
test('CE-15: smart-minimap framing is translation-invariant in positive and negative space', () => {
    const { projectSmartMinimapScene } = minimapMod;

    const baseItems = [
        { id: 'a', kind: 'media', x: 0, y: 0, width: 300, height: 200 },
        { id: 'b', kind: 'media', x: 500, y: 300, width: 300, height: 200 },
    ];
    const baseViewport = { x: 0, y: 0, width: 1000, height: 600 };
    const nearOrigin = projectSmartMinimapScene({
        items: baseItems,
        viewport: baseViewport,
        width: 170,
        height: 108,
        padding: 200,
    });

    const shift = 50_000;
    const farPositive = projectSmartMinimapScene({
        items: baseItems.map(i => ({ ...i, x: i.x + shift, y: i.y + shift })),
        viewport: { ...baseViewport, x: baseViewport.x + shift, y: baseViewport.y + shift },
        width: 170,
        height: 108,
        padding: 200,
    });

    assert.equal(farPositive.minX, nearOrigin.minX + shift);
    assert.equal(farPositive.minY, nearOrigin.minY + shift);
    assert.equal(farPositive.maxX, nearOrigin.maxX + shift);
    assert.equal(farPositive.maxY, nearOrigin.maxY + shift);
    assert.ok(Math.abs(farPositive.fitScale - nearOrigin.fitScale) < 1e-12);
    assert.ok(Math.abs(farPositive.scale - nearOrigin.scale) < 1e-12);
    assert.deepEqual(farPositive.viewport, nearOrigin.viewport);

    const farNegative = projectSmartMinimapScene({
        items: baseItems.map(i => ({ ...i, x: i.x - shift, y: i.y - shift })),
        viewport: { ...baseViewport, x: baseViewport.x - shift, y: baseViewport.y - shift },
        width: 170,
        height: 108,
        padding: 200,
    });
    assert.equal(farNegative.minX, nearOrigin.minX - shift);
    assert.equal(farNegative.minY, nearOrigin.minY - shift);
    assert.equal(farNegative.maxX, nearOrigin.maxX - shift);
    assert.equal(farNegative.maxY, nearOrigin.maxY - shift);
    assert.ok(Math.abs(farNegative.fitScale - nearOrigin.fitScale) < 1e-12);
    assert.ok(Math.abs(farNegative.scale - nearOrigin.scale) < 1e-12);
    assert.deepEqual(farNegative.viewport, nearOrigin.viewport);
});

// =========================================================================
// CE-16: static/js/smart-canvas/node-reference.js:48
// Implicit invariant: copy notification count must equal the number of unique
// node IDs actually written to the clipboard by format().
// =========================================================================
test('CE-16: node-reference copy notifies deduplicated node count written to clipboard', async () => {
    const ctx = loadScripts(['static/js/smart-canvas/node-reference.js']);
    const refMod = ctx.SmartCanvasModules.nodeReference;

    let copiedText = '';
    const calls = [];
    const copy = refMod.createCopyAction({
        capture: () => ({ workspace_id: 'ws1', canvas_id: 'c1', node_ids: ['a', 'a'] }),
        save: async () => {},
        validate: async () => {},
        write: async textPromise => { copiedText = await textPromise; },
        notify: (code, count) => calls.push({ code, count }),
    });

    const ok = await copy();
    assert.equal(ok, true);
    assert.equal(copiedText, 'Reroll workspace=ws1 canvas=c1 nodes=a');
    assert.deepEqual(calls, [{ code: 'referenceCopiedOne', count: 1 }]);

    const manyCalls = [];
    let manyText = '';
    const copyMany = refMod.createCopyAction({
        capture: () => ({ workspace_id: 'ws1', canvas_id: 'c1', node_ids: ['a', 'b', 'a', 'b'] }),
        save: async () => {},
        validate: async () => {},
        write: async textPromise => { manyText = await textPromise; },
        notify: (code, count) => manyCalls.push({ code, count }),
    });
    assert.equal(await copyMany(), true);
    assert.equal(manyText, 'Reroll workspace=ws1 canvas=c1 nodes=a,b');
    assert.deepEqual(manyCalls, [{ code: 'referenceCopiedMany', count: 2 }]);
});

// =========================================================================
// CE-17: static/js/smart-canvas/prompt-authoring.js:182-189
// Implicit invariant: `storedOnlyReferencesOwnOutput` guard blocks a
// node's self-referencing stored snapshot from overriding defaultReferenceImagesFor
// =========================================================================
test('CE-17: prompt-authoring self-reference guard falls through to defaultReferenceImagesFor', () => {
    const promptInput = { childNodes: [], innerHTML: '' };
    const selfNode = {
        id: 'node-self',
        images: [{ url: '/assets/output/old-self.png', kind: 'image', outputId: 'out-self' }],
        runInputRefs: [{ url: '/assets/output/old-self.png', kind: 'image', nodeId: 'node-self', outputId: 'out-self' }],
    };
    const externalStoredNode = {
        id: 'node-ext',
        images: [{ url: '/assets/output/result.png', kind: 'image', outputId: 'out-ext' }],
        runInputRefs: [{ url: '/assets/output/source-a.png', kind: 'image', nodeId: 'node-source', outputId: 'out-source' }],
    };
    const fallbackRef = { url: '/assets/output/fresh-default.png', kind: 'image', nodeId: 'node-other', outputId: 'out-fresh' };

    const ctx = loadScripts(['static/js/smart-canvas/prompt-authoring.js'], {
        Node: { TEXT_NODE: 3, ELEMENT_NODE: 1 },
        nodes: [selfNode, externalStoredNode],
        promptInput,
        settings: { engine: 'api', apiKind: 'image' },
        blockedInputRefKeys: () => new Set(),
        inputRefKey: ref => ref.outputId ? `output|${ref.outputId}` : `url|${ref.url || ''}`,
        activeInputImagesFor: () => [],
        manualReferenceImagesFor: () => [],
        defaultReferenceImagesFor: () => [fallbackRef],
        uniqueReferenceImages: items => {
            const seen = new Set();
            return items.filter(item => {
                const k = ctx.inputRefKey(item);
                return item?.url && !seen.has(k) && seen.add(k);
            });
        },
        composerTextReferenceNodesFor: () => [],
        textForNode: () => '',
        mediaKindForItem: item => item?.kind || 'image',
        promptHtmlWithMentionTokens: text => String(text || ''),
        setPromptText: () => {},
        tr: key => key,
        window: { SmartCanvasModules: { smartContainer: { isGroup: () => false } } },
    });

    const authoring = ctx.window.SmartCanvasModules.promptAuthoring;
    const resolved = authoring.resolve({ node: selfNode });
    assert.deepEqual(Array.from(resolved.refs, r => r.url), ['/assets/output/fresh-default.png']);

    // Non-self stored references on a disconnected node are still preserved.
    const resolvedExternal = authoring.resolve({ node: externalStoredNode });
    assert.deepEqual(Array.from(resolvedExternal.refs, r => r.url), ['/assets/output/source-a.png']);
});

// =========================================================================
// CE-18: static/js/smart-canvas/generation-failure-feedback.js:35-43
// Implicit invariant: safeText() and diagnosticReport() must never leak API
// keys in provider error messages copied by users for support/bug reports.
// =========================================================================
test('CE-18: generation-failure-feedback safeText & diagnosticReport redact provider API keys', () => {
    const ctx = loadScripts(['static/js/smart-canvas/generation-failure-feedback.js']);
    const fb = ctx.SmartCanvasModules.generationFailureFeedback;

    const secrets = [
        'sk-proj-' + 'SyntheticTestKey'.repeat(2),
        'sk-1234567890abcdef1234',
        'AIzaSyDummySecretKey1234567890abcdef',
        'reroll_agent_secretTokenValue12345678',
        'custom-provider-raw-key-9999',
    ];
    for (const secret of secrets) {
        const providerMsg = `Incorrect API key provided: ${secret}. You can find your API key in settings.`;
        const sanitized = fb.safeText(providerMsg);
        const report = fb.diagnosticReport({
            generationRunId: 'run-leak',
            status: 'failed',
            error: providerMsg,
            tasks: [{ taskId: 't1', status: 'failed', httpStatus: 401, technicalError: providerMsg }],
        });

        assert.equal(sanitized.includes(secret), false, `secret leaked in safeText: ${secret}`);
        assert.equal(report.includes(secret), false, `secret leaked in diagnosticReport: ${secret}`);
        assert.ok(sanitized.includes('[REDACTED]'), `expected [REDACTED] in safeText for ${secret}`);
        // Error classification must still recognize credential_invalid after redaction.
        assert.equal(fb.classify({ httpStatus: 401, technicalError: providerMsg }).category, 'credential_invalid');
    }

    // Standalone token prefix without "API key:" framing must also be redacted, while non-secrets survive.
    const standalone = 'Auth rejected (sk-proj-AnotherSecret12345678) for task-1234567890';
    const sanitizedStandalone = fb.safeText(standalone);
    assert.equal(sanitizedStandalone.includes('sk-proj-AnotherSecret12345678'), false);
    assert.ok(sanitizedStandalone.includes('[REDACTED]'));
    assert.ok(sanitizedStandalone.includes('task-1234567890'));
});
