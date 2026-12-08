/*
 * Executable minimal counterexamples proving implicit-invariant violations in
 * frontend production modules (CE-13 through CE-17).
 *
 * Every test constructs the smallest reproducible input against unmodified
 * production code and asserts that the invariant violation currently triggers.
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
// Counterexample: fractional `minimum.x = 0.6` gets clipped to `res.x = 1`
// (loses 0.4px on the left edge) because Math.round(cx - a*step/2) shifts by
// +0.5 when a*step is odd while `lower` only checked unrounded symmetry.
// =========================================================================
test('CE-13: image-repair-geometry.resize clips fractional minimum selection left edge', () => {
    const ctx = loadScripts(['static/js/smart-canvas/image-repair-geometry.js']);
    const repair = ctx.SmartCanvasModules.imageRepairGeometry;

    const box = { ratio: '1:1', x: 0, y: 0, width: 10, height: 10 };
    const minimum = { x: 0.6, y: 2, width: 8.8, height: 6 };
    const res = repair.resize(box, 0.1, minimum);

    // Counterexample: res = { ratio:'1:1', x:1, y:1, width:9, height:9 }
    // res.x (1) > minimum.x (0.6) -> left 0.4px of selection is clipped!
    assert.deepEqual({ ...res }, { ratio: '1:1', x: 1, y: 1, width: 9, height: 9 });
    assert.ok(res.x > minimum.x, `expected clipping counterexample: ${res.x} > ${minimum.x}`);
});

// =========================================================================
// CE-14: canvas-virtualization.js:77-84, 99-114, 129
// Implicit invariants:
// 14a: If a node's true nodeGeometry footprint intersects the viewport,
//      reconcile({ dirtyNodeIds }) MUST include that node in renderSet.
//      Violated because geometrySignature() omits node.text,
//      node.layerDecompositionManifest, and image.grid!
// 14b: Spatial index cell allocation per node should be bounded; cellKeys()
//      has no cap and allocates O((W/cellSize) * (H/cellSize)) buckets.
// =========================================================================
test('CE-14: canvas-virtualization stale geometrySignature drops visible nodes & unbounded cellKeys', () => {
    const ctx = loadScripts([
        'static/js/smart-canvas/node-geometry.js',
        'static/js/smart-canvas/canvas-virtualization.js',
    ]);
    const geom = ctx.SmartCanvasModules.nodeGeometry;
    const virt = ctx.SmartCanvasModules.canvasVirtualization;

    // --- 14a(i): smart-prompt text grows taller, virtualization skips re-measure & drops node ---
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
    assert.equal(afterTextGrow.ids.includes('p1'), false);

    // --- 14a(ii): smart-layer-decomposition manifest size grows, signature stays identical ---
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
    assert.equal(afterManifestGrow.ids.includes('ld1'), false);

    // --- 14b: unbounded cellKeys allocates quadratic cell buckets with no cap ---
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
    virt14b.reset();
    virt14b.configure({
        cellSize: 64,
        overscanViewports: 0,
        getNodes: () => [hugeNode],
        getViewport: () => ({ x: 0, y: 0, scale: 1 }),
        getShellSize: () => ({ width: 800, height: 600 }),
        measureNode: () => ({ x: 0, y: 0, width: 64_000, height: 6_400 }),
    });
    virt14b.reconcile({ fullSync: true });
    const diag = virt14b.diagnostics();
    assert.equal(diag.totalNodeCount, 1);
    assert.equal(spatialBucketAllocations, 1001 * 101);
});

// =========================================================================
// CE-15: static/js/infinite-canvas-ui/canvas-navigation/smart-minimap.js:60-61
// Implicit invariant: Minimap framing should be translation-invariant (shifting
// all items and viewport by the same offset preserves scale and padding).
// Counterexample: minX = Math.min(..., -safePadding) forgets normalizedViewport.x,
// pinning minX <= -200 forever -> far-positive scenes collapse into a tiny corner,
// and far-negative scenes lose left/top padding!
// =========================================================================
test('CE-15: smart-minimap pins minX/minY to -padding, collapsing far-positive scenes and dropping negative padding', () => {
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

    assert.equal(farPositive.minX, -200);
    assert.equal(farPositive.minY, -200);
    assert.ok(farPositive.fitScale < nearOrigin.fitScale / 25);
    assert.ok(farPositive.scale < nearOrigin.scale / 10);

    const farNegative = projectSmartMinimapScene({
        items: baseItems.map(i => ({ ...i, x: i.x - shift, y: i.y - shift })),
        viewport: { ...baseViewport, x: baseViewport.x - shift, y: baseViewport.y - shift },
        width: 170,
        height: 108,
        padding: 200,
    });
    assert.equal(farNegative.minX, -shift);
    assert.equal(farNegative.minY, -shift);
});

// =========================================================================
// CE-16: static/js/smart-canvas/node-reference.js:48
// Implicit invariant: copy notification count must equal the number of unique
// node IDs actually written to the clipboard by format().
// Counterexample: duplicate IDs ['a', 'a'] serialize to 1 node ("ws1/c1:a")
// yet notify('referenceCopiedMany', 2)!
// =========================================================================
test('CE-16: node-reference copy notifies raw duplicate count instead of deduplicated count', async () => {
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
    assert.deepEqual(calls, [{ code: 'referenceCopiedMany', count: 2 }]);
});

// =========================================================================
// CE-17: static/js/smart-canvas/prompt-authoring.js:182-189
// Implicit invariant: `storedOnlyReferencesOwnOutput` guard should block a
// node's self-referencing stored snapshot from overriding defaultReferenceImagesFor
// (or at minimum be reachable).
// Counterexample: line 182 already returned whenever `connected.length > 0`,
// so at line 187 `connected.length` is ALWAYS 0 and `!(storedOnlyReferencesOwnOutput
// && connected.length)` is tautologically true (dead guard). Thus a disconnected
// node whose runInputRefs only point to its own output feeds its own stale output
// back instead of falling through to defaultReferenceImagesFor!
// =========================================================================
test('CE-17: prompt-authoring dead self-reference guard feeds node own output instead of default fallback', () => {
    const promptInput = { childNodes: [], innerHTML: '' };
    const selfNode = {
        id: 'node-self',
        images: [{ url: '/assets/output/old-self.png', kind: 'image', outputId: 'out-self' }],
        runInputRefs: [{ url: '/assets/output/old-self.png', kind: 'image', nodeId: 'node-self', outputId: 'out-self' }],
    };
    const fallbackRef = { url: '/assets/output/fresh-default.png', kind: 'image', nodeId: 'node-other', outputId: 'out-fresh' };

    const ctx = loadScripts(['static/js/smart-canvas/prompt-authoring.js'], {
        Node: { TEXT_NODE: 3, ELEMENT_NODE: 1 },
        nodes: [selfNode],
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
    assert.deepEqual(Array.from(resolved.refs, r => r.url), ['/assets/output/old-self.png']);
});

// =========================================================================
// CE-18: static/js/smart-canvas/generation-failure-feedback.js:35-43
// Implicit invariant: safeText() and diagnosticReport() must never leak API
// keys in provider error messages copied by users for support/bug reports.
// Counterexample: line 38 only matches `api[_-]?key\s*[:=]` (no space, no
// intervening words, no `sk-` prefix pattern), so standard OpenAI/APIMart 401
// errors like "Incorrect API key provided: sk-proj-..." leak the full secret!
// =========================================================================
test('CE-18: generation-failure-feedback safeText & diagnosticReport leak provider sk- API keys', () => {
    const ctx = loadScripts(['static/js/smart-canvas/generation-failure-feedback.js']);
    const fb = ctx.SmartCanvasModules.generationFailureFeedback;

    const secret = 'sk-proj-' + 'SyntheticTestKey'.repeat(2);
    const providerMsg = `Incorrect API key provided: ${secret}. You can find your API key in settings.`;
    const sanitized = fb.safeText(providerMsg);
    const report = fb.diagnosticReport({
        generationRunId: 'run-leak',
        status: 'failed',
        error: providerMsg,
        tasks: [{ taskId: 't1', status: 'failed', httpStatus: 401, technicalError: providerMsg }],
    });

    // Counterexample: full API key survives both safeText() and diagnosticReport() unredacted!
    assert.ok(sanitized.includes(secret), 'expected unredacted sk- secret in safeText');
    assert.ok(report.includes(secret), 'expected unredacted sk- secret in diagnosticReport');
});
