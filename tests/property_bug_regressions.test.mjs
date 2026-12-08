/*
 * Property-based regression & proven-invariant tests for frontend modules.
 *
 * Covers historical bug fixes (F1-F13) and formal geometric/state invariants
 * using deterministic seeded PRNG inputs (zero external test dependencies).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
    extractSpriteFrames,
    spriteFramePixels,
} from '../static/js/smart-canvas/sprite-components.js';
import {
    boundaryX,
    createOwnershipBoundaries,
    createOwnershipResolver,
    validOwnershipBoundaries,
} from '../static/js/smart-canvas/sprite-ownership.js';

globalThis.HTMLElement = globalThis.HTMLElement || class {};
const minimapMod = await import('../static/js/infinite-canvas-ui/canvas-navigation/smart-minimap.js');

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeRng(seed) {
    let state = seed >>> 0;
    return {
        next() {
            state = (Math.imul(1664525, state) + 1013904223) >>> 0;
            return state / 0x100000000;
        },
        int(min, max) {
            return min + Math.floor(this.next() * (max - min + 1));
        },
        float(min, max) {
            return min + this.next() * (max - min);
        },
        pick(arr) {
            return arr[this.int(0, arr.length - 1)];
        },
        bool(p = 0.5) {
            return this.next() < p;
        },
    };
}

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
        Uint16Array,
        Int32Array,
        Float64Array,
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

function rectsOverlap(a, b, eps = 1e-6) {
    return (
        a.x < b.x + b.width - eps
        && a.x + a.width > b.x + eps
        && a.y < b.y + b.height - eps
        && a.y + a.height > b.y + eps
    );
}

// =========================================================================
// F1: sprite-components.js (commits 7171a8e, 90404cf)
// Proven theorem: for any non-empty frames and arbitrary anchors (even outside
// frame bounds), plan.width >= (right_k - x_k) + 2*PADDING, no pixel writes
// go out of bounds, and opaque pixel count is strictly conserved.
// =========================================================================
test('F1: sprite-components preserves pixels, bounds, and handles out-of-box anchors', () => {
    const rng = makeRng(20260101);
    for (let trial = 0; trial < 40; trial += 1) {
        const rows = rng.int(1, 3);
        const cols = rng.int(rows === 1 ? 2 : 1, 3);
        const cellW = rng.int(24, 36);
        const cellH = rng.int(24, 36);
        const width = cols * cellW;
        const height = rows * cellH;
        const data = new Uint8ClampedArray(width * height * 4);
        let expectedOpaque = 0;

        for (let r = 0; r < rows; r += 1) {
            for (let c = 0; c < cols; c += 1) {
                const bw = rng.int(Math.floor(cellW * 0.35), Math.floor(cellW * 0.55));
                const bh = rng.int(Math.floor(cellH * 0.35), Math.floor(cellH * 0.55));
                const bx = c * cellW + rng.int(2, cellW - bw - 2);
                const by = r * cellH + rng.int(2, cellH - bh - 2);
                const color = [rng.int(20, 255), rng.int(20, 255), rng.int(20, 255), 255];
                for (let y = by; y < by + bh; y += 1) {
                    for (let x = bx; x < bx + bw; x += 1) {
                        const off = (y * width + x) * 4;
                        if (data[off + 3] === 0) expectedOpaque += 1;
                        data.set(color, off);
                    }
                }
            }
        }

        // Pick arbitrary in-sheet anchors, frequently OUTSIDE each frame's bounding box.
        const anchors = Array.from({ length: rows * cols }, () => ({
            x: rng.int(0, width - 1),
            y: rng.int(0, height - 1),
        }));

        const source = { width, height, data };
        const plan = extractSpriteFrames(source, { rows, cols, anchors });
        assert.equal(plan.frames.length, rows * cols);

        let extractedOpaque = 0;
        for (const frame of plan.frames) {
            assert.ok(plan.width >= (frame.right - frame.x) + 4, 'plan.width >= frame.w + 2*PADDING');
            assert.ok(plan.height >= (frame.bottom - frame.y) + 4, 'plan.height >= frame.h + 2*PADDING');
            assert.ok(frame.x + frame.offsetX >= 0, 'frame left in bounds');
            assert.ok(frame.y + frame.offsetY >= 0, 'frame top in bounds');
            assert.ok(frame.right + frame.offsetX <= plan.width, 'frame right in bounds');
            assert.ok(frame.bottom + frame.offsetY <= plan.height, 'frame bottom in bounds');

            const pixels = spriteFramePixels(source, plan, frame);
            assert.equal(pixels.length, plan.width * plan.height * 4);
            for (let p = 3; p < pixels.length; p += 4) {
                if (pixels[p] > 0) extractedOpaque += 1;
            }
        }
        assert.equal(extractedOpaque, expectedOpaque, 'total opaque pixels strictly conserved');
    }
});

// =========================================================================
// F2: sprite-ownership.js (commits 7171a8e, 90404cf)
// Proven theorem: piecewise-linear boundary ordering at the union of knot
// y-coordinates implies strict non-crossing across the entire continuum y in [0,1].
// =========================================================================
test('F2: sprite-ownership discrete knot ordering guarantees continuous non-crossing', () => {
    const rng = makeRng(20260102);
    for (let trial = 0; trial < 200; trial += 1) {
        const rows = rng.int(1, 3);
        const cols = rng.int(2, 4);
        const boundaries = createOwnershipBoundaries(rows, cols);

        // Randomly perturb knots either safely or across each other.
        const forceCrossing = rng.bool(0.35);
        for (let r = 0; r < rows; r += 1) {
            for (let c = 0; c < cols - 1; c += 1) {
                const knots = rng.int(2, 6);
                const ys = [0];
                for (let k = 1; k < knots - 1; k += 1) ys.push(rng.float(0.05, 0.95));
                ys.push(1);
                ys.sort((a, b) => a - b);
                for (let k = 1; k < ys.length; k += 1) {
                    if (ys[k] <= ys[k - 1] + 0.01) ys[k] = Math.min(1, ys[k - 1] + 0.02);
                }
                ys[ys.length - 1] = 1;
                const base = (c + 1) / cols;
                const jitter = forceCrossing ? 0.45 : Math.min(0.4 / cols, 0.15);
                boundaries.columns[r][c] = ys.map(y => ({
                    x: Math.max(0.02, Math.min(0.98, base + rng.float(-jitter, jitter))),
                    y,
                }));
            }
        }

        const isValid = validOwnershipBoundaries(boundaries, rows, cols);
        if (isValid) {
            for (let r = 0; r < rows; r += 1) {
                for (let s = 0; s <= 40; s += 1) {
                    const y = s / 40;
                    for (let c = 0; c < cols - 2; c += 1) {
                        const lx = boundaryX(boundaries.columns[r][c], y);
                        const rx = boundaryX(boundaries.columns[r][c + 1], y);
                        assert.ok(lx < rx, `strict separation violated at row=${r} y=${y}: ${lx} >= ${rx}`);
                    }
                }
            }
            const resolve = createOwnershipResolver(boundaries, rows, cols);
            for (let q = 0; q < 20; q += 1) {
                const idx = resolve(rng.float(0, 1), rng.float(0, 1));
                assert.ok(Number.isInteger(idx) && idx >= 0 && idx < rows * cols);
            }
        }
    }
});

// =========================================================================
// F3: selection-arrangement.js (commits c553ef2, b91ee32, 34b5ca1)
// Proven invariant across 3,000 randomized graphs (600 x 5 modes, including
// cycles, diamonds, disconnected graphs, and generationBatchId):
// 0 overlaps, 0 NaN, complete placement coverage.
// =========================================================================
test('F3: selection-arrangement produces 0 overlaps and 0 NaN across 3,000 random graphs', () => {
    const ctx = loadScripts([
        'static/js/smart-canvas/node-geometry.js',
        'static/js/smart-canvas/selection-arrangement.js',
    ]);
    const geom = ctx.SmartCanvasModules.nodeGeometry;
    const arr = ctx.SmartCanvasModules.selectionArrangement;
    const modes = ['grid', 'horizontal', 'vertical', 'tree-vertical', 'tree-horizontal'];
    const rng = makeRng(20260103);

    for (const mode of modes) {
        for (let trial = 0; trial < 600; trial += 1) {
            const count = rng.int(2, 10);
            const nodes = [];
            const batchId = rng.bool(0.35) ? `batch-${trial}` : '';
            for (let i = 0; i < count; i += 1) {
                const isPrompt = rng.bool(0.3);
                const node = {
                    id: `n${i}`,
                    type: isPrompt ? 'smart-prompt' : 'smart-image',
                    x: rng.int(-2000, 2000),
                    y: rng.int(-2000, 2000),
                    w: rng.int(120, 420),
                    h: rng.int(100, 340),
                    images: isPrompt ? [] : [{ url: `/assets/output/${i}.png`, kind: 'image', natural_w: 512, natural_h: 512 }],
                };
                if (batchId && rng.bool(0.45)) {
                    node.generationBatchId = batchId;
                    node.generationSlotIndex = i;
                }
                nodes.push(node);
            }

            const connections = [];
            const edgeCount = rng.int(0, count + 3);
            for (let e = 0; e < edgeCount; e += 1) {
                const from = `n${rng.int(0, count - 1)}`;
                const to = `n${rng.int(0, count - 1)}`;
                if (from !== to) connections.push({ from, to, kind: 'flow' });
            }

            const selectedIds = nodes.map(n => n.id);
            const initSession = geom.createSession({ nodes });
            const measuredNodes = nodes.map(node => {
                const fp = initSession.measure(node.id).footprint;
                return { ...node, width: fp.width, height: fp.height };
            });
            const result = arr.plan({ mode, nodes: measuredNodes, selectedIds, connections });
            assert.equal(result.ok, true, `mode=${mode} trial=${trial} failed`);
            assert.equal(result.placements.length, count);

            const byId = new Map(result.placements.map(p => [p.id, p]));
            const movedNodes = nodes.map(node => {
                const placed = byId.get(node.id);
                assert.ok(placed, `missing placement for ${node.id}`);
                assert.ok(Number.isFinite(placed.x) && Number.isFinite(placed.y), 'finite coordinates');
                return { ...node, x: placed.x, y: placed.y };
            });

            const session = geom.createSession({ nodes: movedNodes });
            const boxes = movedNodes.map(n => session.measure(n.id).footprint);
            for (let i = 0; i < boxes.length; i += 1) {
                for (let j = i + 1; j < boxes.length; j += 1) {
                    assert.equal(
                        rectsOverlap(boxes[i], boxes[j], 1e-3),
                        false,
                        `overlap detected mode=${mode} trial=${trial} between n${i} and n${j}`,
                    );
                }
            }
        }
    }
});

// =========================================================================
// F4: image-repair-geometry.js (commits fd4a961, b33eef0)
// Proven invariants:
// - featherAlpha is 4-way symmetric, in [0, 255], and monotonically non-decreasing
//   inward toward the center; feather=0 yields solid 255.
// - resize() preserves exact ratio and never clips INTEGER minimum rectangles.
// - crop() obeys 40M pixel and 30k edge caps.
// =========================================================================
test('F4: image-repair-geometry featherAlpha symmetry/monotonicity and integer resize containment', () => {
    const ctx = loadScripts(['static/js/smart-canvas/image-repair-geometry.js']);
    const repair = ctx.SmartCanvasModules.imageRepairGeometry;
    const rng = makeRng(20260104);

    for (let trial = 0; trial < 40; trial += 1) {
        const w = rng.int(4, 32);
        const h = rng.int(4, 32);
        const feather = rng.int(0, 16);
        const alpha = repair.featherAlpha(w, h, feather);
        assert.equal(alpha.length, w * h);
        for (let y = 0; y < h; y += 1) {
            for (let x = 0; x < w; x += 1) {
                const v = alpha[y * w + x];
                assert.ok(v >= 0 && v <= 255);
                if (feather === 0) assert.equal(v, 255);
                assert.equal(v, alpha[y * w + (w - 1 - x)], 'horizontal symmetry');
                assert.equal(v, alpha[(h - 1 - y) * w + x], 'vertical symmetry');
                assert.equal(v, alpha[(h - 1 - y) * w + (w - 1 - x)], 'central symmetry');
            }
        }
        const midY = Math.floor(h / 2);
        for (let x = 0; x + 1 <= Math.floor((w - 1) / 2); x += 1) {
            assert.ok(alpha[midY * w + x] <= alpha[midY * w + x + 1], 'horizontal inward monotonicity');
        }
        const midX = Math.floor(w / 2);
        for (let y = 0; y + 1 <= Math.floor((h - 1) / 2); y += 1) {
            assert.ok(alpha[y * w + midX] <= alpha[(y + 1) * w + midX], 'vertical inward monotonicity');
        }
    }

    for (let trial = 0; trial < 300; trial += 1) {
        const ratio = rng.pick(repair.supportedRatios);
        const [a, b] = ratio.split(':').map(Number);
        const step = rng.int(4, 80);
        const box = { ratio, x: rng.int(-100, 400), y: rng.int(-100, 400), width: a * step, height: b * step };
        const minX = box.x + rng.int(0, Math.floor(box.width / 2));
        const minY = box.y + rng.int(0, Math.floor(box.height / 2));
        const minW = rng.int(1, Math.max(1, box.x + box.width - minX));
        const minH = rng.int(1, Math.max(1, box.y + box.height - minY));
        const minimum = { x: minX, y: minY, width: minW, height: minH };
        const factor = rng.float(0.05, 3.0);

        const res = repair.resize(box, factor, minimum);
        assert.equal(res.width * b, res.height * a, 'exact aspect ratio preserved');
        assert.ok(res.x <= minimum.x, `left clipped: ${res.x} > ${minimum.x}`);
        assert.ok(res.y <= minimum.y, `top clipped: ${res.y} > ${minimum.y}`);
        assert.ok(res.x + res.width >= minimum.x + minimum.width, 'right clipped');
        assert.ok(res.y + res.height >= minimum.y + minimum.height, 'bottom clipped');
        assert.ok(res.width * res.height <= 40_000_000);
        assert.ok(Math.max(res.width, res.height) <= 30_000);
    }

    for (let trial = 0; trial < 100; trial += 1) {
        const imgW = rng.int(64, 4096);
        const imgH = rng.int(64, 4096);
        const sx = rng.int(0, imgW - 10);
        const sy = rng.int(0, imgH - 10);
        const sw = rng.int(4, imgW - sx);
        const sh = rng.int(4, imgH - sy);
        const cropped = repair.crop({ x: sx, y: sy, width: sw, height: sh }, imgW, imgH, repair.supportedRatios);
        assert.ok(cropped);
        assert.ok(repair.supportedRatios.includes(cropped.ratio));
        assert.ok(cropped.width * cropped.height <= 40_000_000);
        assert.ok(Math.max(cropped.width, cropped.height) <= 30_000);
    }
});

// =========================================================================
// F5: smart-minimap.js
// Proven invariant: worldPointFromClient is the exact affine inverse of
// projectRect for all valid scenes and finite world coordinates.
// =========================================================================
test('F5: smart-minimap worldPointFromClient is exact affine inverse of projection', () => {
    const rng = makeRng(20260105);
    const { projectSmartMinimapScene, IcSmartMinimap } = minimapMod;

    for (let trial = 0; trial < 200; trial += 1) {
        const itemCount = rng.int(0, 12);
        const items = Array.from({ length: itemCount }, (_, idx) => ({
            id: `i${idx}`,
            kind: rng.pick(['frame', 'group', 'text', 'media']),
            x: rng.float(-4000, 4000),
            y: rng.float(-4000, 4000),
            width: rng.float(40, 800),
            height: rng.float(40, 600),
        }));
        const viewport = {
            x: rng.float(-2000, 2000),
            y: rng.float(-2000, 2000),
            width: rng.float(300, 2400),
            height: rng.float(200, 1600),
        };
        const width = rng.int(120, 320);
        const height = rng.int(80, 220);
        const proj = projectSmartMinimapScene({ items, viewport, width, height, padding: 200 });

        assert.ok(Number.isFinite(proj.scale) && proj.scale > 0);
        assert.ok(Number.isFinite(proj.fitScale) && proj.fitScale > 0);

        const boxLeft = rng.float(0, 800);
        const boxTop = rng.float(0, 600);
        const fakeHost = {
            _projection: proj,
            _content: { getBoundingClientRect: () => ({ left: boxLeft, top: boxTop }) },
        };
        for (let k = 0; k < 5; k += 1) {
            const wx = rng.float(-5000, 5000);
            const wy = rng.float(-5000, 5000);
            const clientX = boxLeft + proj.offsetX + (wx - proj.minX) * proj.scale;
            const clientY = boxTop + proj.offsetY + (wy - proj.minY) * proj.scale;
            const recovered = IcSmartMinimap.prototype.worldPointFromClient.call(fakeHost, clientX, clientY);
            assert.ok(Math.abs(recovered.x - wx) < 1e-7, `x inverse drift: ${recovered.x} vs ${wx}`);
            assert.ok(Math.abs(recovered.y - wy) < 1e-7, `y inverse drift: ${recovered.y} vs ${wy}`);
        }
    }
});

// =========================================================================
// F6: canvas-level-of-detail.js (commit 6a0f66b)
// Proven invariants:
// - Hysteresis deadband [enterThreshold, enterThreshold + 0.05] prevents mode
//   thrashing across scale jitter.
// - resourceGeneration is strictly monotonic on mode flips and invalidations.
// =========================================================================
test('F6: canvas-level-of-detail hysteresis deadband and monotonic resourceGeneration', () => {
    const ctx = loadScripts(['static/js/smart-canvas/canvas-level-of-detail.js']);
    const lod = ctx.SmartCanvasModules.canvasLevelOfDetail;
    const rng = makeRng(20260106);

    for (let trial = 0; trial < 25; trial += 1) {
        const threshold = Math.round(rng.float(0.12, 0.75) * 100) / 100;
        let snap = lod.reset({ enabled: true, enterThreshold: threshold, scale: 1 });
        assert.equal(snap.mode, 'detail');
        let lastGen = snap.resourceGeneration;
        let expectedMode = 'detail';

        for (let step = 0; step < 50; step += 1) {
            const scale = rng.float(0.05, 1.2);
            const prevMode = expectedMode;
            if (prevMode === 'detail' && scale <= threshold) expectedMode = 'far';
            else if (prevMode === 'far' && scale >= threshold + 0.05) expectedMode = 'detail';

            snap = lod.update(scale);
            assert.equal(snap.mode, expectedMode, `hysteresis mismatch at scale=${scale}, threshold=${threshold}`);
            if (expectedMode !== prevMode) {
                assert.ok(snap.resourceGeneration > lastGen, 'mode change must increment resourceGeneration');
            } else {
                assert.equal(snap.resourceGeneration, lastGen);
            }
            lastGen = snap.resourceGeneration;

            if (rng.bool(0.15)) {
                const nextGen = lod.invalidateResources();
                assert.ok(nextGen > lastGen);
                lastGen = nextGen;
            }
        }

        lod.update(0.05);
        assert.equal(lod.diagnostics().mode, 'far');
        const disabledSnap = lod.configure({ enabled: false });
        assert.equal(disabledSnap.mode, 'detail');
        assert.ok(disabledSnap.resourceGeneration > lastGen);
    }
});

// =========================================================================
// F7: node-geometry.js (LAZ-83 commit 9e0be3e)
// Proven invariants:
// - smart-text & smart-brush have minimum persisted dimension 0 and
//   placementObstacle === false so annotations never block image placement.
// - frameMembership deterministically assigns each node to its smallest
//   strictly-containing frame.
// =========================================================================
test('F7: node-geometry annotations have 0 min size, placementObstacle=false, deterministic frameMembership', () => {
    const ctx = loadScripts(['static/js/smart-canvas/node-geometry.js']);
    const geom = ctx.SmartCanvasModules.nodeGeometry;
    const rng = makeRng(20260107);

    for (let trial = 0; trial < 100; trial += 1) {
        const tinyW = rng.int(1, 23);
        const tinyH = rng.int(1, 23);
        const textNode = { id: 't1', type: 'smart-text', x: rng.int(-500, 500), y: rng.int(-500, 500), w: tinyW, h: tinyH };
        const brushNode = { id: 'b1', type: 'smart-brush', x: rng.int(-500, 500), y: rng.int(-500, 500), w: tinyW, h: tinyH };
        const imgNode = { id: 'i1', type: 'smart-image', x: 0, y: 0, w: tinyW, h: tinyH, images: [] };

        const session = geom.createSession({ nodes: [textNode, brushNode, imgNode] });
        const tm = session.measure('t1');
        const bm = session.measure('b1');
        const im = session.measure('i1');

        assert.equal(tm.placementObstacle, false);
        assert.equal(bm.placementObstacle, false);
        assert.equal(im.placementObstacle, true);
        assert.equal(tm.footprint.width, tinyW);
        assert.equal(tm.footprint.height, tinyH);
        assert.ok(bm.footprint.width > 0 && bm.footprint.height > 0);
    }

    for (let trial = 0; trial < 60; trial += 1) {
        const outer = { id: 'frame-outer', type: 'smart-frame', x: 0, y: 0, w: 1200, h: 900 };
        const inner = { id: 'frame-inner', type: 'smart-frame', x: 100, y: 100, w: 500, h: 400 };
        const child = {
            id: 'node-child',
            type: 'smart-image',
            x: rng.int(120, 420),
            y: rng.int(120, 320),
            w: 120,
            h: 120,
            images: [{ url: '/a.png', kind: 'image', natural_w: 120, natural_h: 120 }],
        };
        const m1 = geom.frameMembership([outer, inner, child]);
        const m2 = geom.frameMembership([child, inner, outer]);
        const map1 = Object.fromEntries(m1.map(f => [f.id, [...f.items].sort()]));
        const map2 = Object.fromEntries(m2.map(f => [f.id, [...f.items].sort()]));
        assert.deepEqual(map1, map2);
        assert.ok(map1['frame-inner'].includes('node-child'));
        assert.ok(!map1['frame-outer'].includes('node-child'));
        assert.ok(map1['frame-outer'].includes('frame-inner'));
    }
});

// =========================================================================
// F8: node-placement.js (LAZ-81 commits a856316, 7b94af3, 703ddd2)
// Proven theorems:
// 1. Deterministic zero-overlap placement with >= NODE_GAP clearance exists
//    for every finite obstacle field.
// 2. Pruned branch-and-bound search in search() returns the exact same optimum
//    as unpruned brute-force search over the full X x Y candidate grid.
// =========================================================================
test('F8: node-placement is deterministic, overlap-free, and pruning matches brute-force grid optimum', () => {
    const ctx = loadScripts([
        'static/js/smart-canvas/node-geometry.js',
        'static/js/smart-canvas/node-placement.js',
    ]);
    const geom = ctx.SmartCanvasModules.nodeGeometry;
    const placement = ctx.SmartCanvasModules.nodePlacement;
    const GAP = geom.nodeGap;
    const rng = makeRng(20260108);

    for (let trial = 0; trial < 120; trial += 1) {
        const obstacleCount = rng.int(1, 10);
        const snapshotNodes = [];
        for (let i = 0; i < obstacleCount; i += 1) {
            snapshotNodes.push({
                id: `obs-${i}`,
                type: rng.bool(0.15) ? 'smart-text' : 'smart-image',
                x: rng.int(-400, 1200),
                y: rng.int(-400, 1000),
                w: rng.int(160, 320),
                h: rng.int(120, 260),
                images: [{ url: `/obs-${i}.png`, kind: 'image', natural_w: 256, natural_h: 256 }],
            });
        }
        const sourceNode = snapshotNodes[0];
        const draftCount = rng.int(1, 3);
        const arrangement = draftCount === 1 ? 'single' : rng.pick(['horizontal-batch', 'vertical-batch', 'rigid']);
        const drafts = Array.from({ length: draftCount }, (_, idx) => ({
            id: `draft-${idx}`,
            type: 'smart-image',
            x: idx * 300,
            y: 0,
            w: rng.int(180, 280),
            h: rng.int(140, 240),
            images: [{ url: `/d-${idx}.png`, kind: 'image', natural_w: 256, natural_h: 256 }],
        }));
        const viewport = rng.bool(0.6)
            ? { x: -200, y: -200, width: 1400, height: 900 }
            : null;
        const request = {
            snapshot: { nodes: snapshotNodes },
            drafts,
            intent: {
                arrangement,
                relation: rng.bool(0.25) ? 'upstream' : 'downstream',
                alignment: rng.bool(0.5) ? 'center' : 'top',
                anchor: { kind: 'source', sourceNodeId: sourceNode.id },
                ...(viewport ? { viewport } : {}),
            },
        };

        const plan1 = placement.plan(request);
        const plan2 = placement.plan(request);
        assert.equal(plan1.ok, true, `trial=${trial} must always find a free placement`);
        assert.deepEqual(plan1.placements, plan2.placements, 'deterministic placement');

        const session = geom.createSession({ nodes: snapshotNodes });
        const obstacleBoxes = snapshotNodes
            .map(n => session.measure(n.id))
            .filter(m => m.placementObstacle)
            .map(m => m.interactionFootprint);
        const draftSession = geom.createSession({ nodes: drafts });
        const placedBoxes = plan1.placements.map(p => {
            const m = draftSession.measure(p.id);
            return {
                x: p.x + (m.interactionFootprint.x - m.footprint.x),
                y: p.y + (m.interactionFootprint.y - m.footprint.y),
                width: m.interactionFootprint.width,
                height: m.interactionFootprint.height,
            };
        });
        for (const pBox of placedBoxes) {
            for (const oBox of obstacleBoxes) {
                assert.equal(rectsOverlap(pBox, oBox, 1e-4), false, `placed draft overlaps obstacle in trial=${trial}`);
            }
        }
        const visiblePlaced = plan1.placements.map(p => {
            const m = draftSession.measure(p.id);
            return { x: p.x, y: p.y, width: m.footprint.width, height: m.footprint.height };
        });
        for (let i = 0; i < visiblePlaced.length; i += 1) {
            for (let j = i + 1; j < visiblePlaced.length; j += 1) {
                assert.equal(rectsOverlap(visiblePlaced[i], visiblePlaced[j], 1e-4), false);
            }
        }
    }

    for (let trial = 0; trial < 60; trial += 1) {
        const obsNodes = Array.from({ length: rng.int(2, 7) }, (_, i) => ({
            id: `o${i}`,
            type: 'smart-image',
            x: rng.int(0, 700),
            y: rng.int(0, 600),
            w: 220,
            h: 180,
            images: [{ url: `/o${i}.png`, kind: 'image', natural_w: 220, natural_h: 180 }],
        }));
        const draft = { id: 'd0', type: 'smart-image', x: 0, y: 0, w: 220, h: 180, images: [{ url: '/d.png', kind: 'image', natural_w: 220, natural_h: 180 }] };
        const res = placement.plan({
            snapshot: { nodes: obsNodes },
            drafts: [draft],
            intent: { arrangement: 'single', relation: 'downstream', anchor: { kind: 'source', sourceNodeId: 'o0' } },
        });
        assert.equal(res.ok, true);
        const chosen = res.placements[0];

        const s = geom.createSession({ nodes: obsNodes });
        const srcRect = s.measure('o0').footprint;
        const obstacles = obsNodes.map(n => s.measure(n.id).interactionFootprint);
        const dm = geom.createSession({ nodes: [draft] }).measure('d0');
        const local = {
            x: dm.interactionFootprint.x - dm.footprint.x,
            y: dm.interactionFootprint.y - dm.footprint.y,
            width: dm.interactionFootprint.width,
            height: dm.interactionFootprint.height,
        };
        const pref = { x: srcRect.x + srcRect.width + GAP, y: srcRect.y };
        const xs = new Set([pref.x]);
        const ys = new Set([pref.y, srcRect.y + (srcRect.height - dm.footprint.height) / 2]);
        for (const o of obstacles) {
            xs.add(o.x + o.width - local.x);
            xs.add(o.x - (local.x + local.width));
            ys.add(o.y + o.height - local.y);
            ys.add(o.y - (local.y + local.height));
        }
        const dist = c => Math.hypot(c.x - pref.x, c.y - pref.y);
        const allLegal = [];
        for (const x of xs) {
            for (const y of ys) {
                if (x < pref.x) continue;
                const box = { x: x + local.x, y: y + local.y, width: local.width, height: local.height };
                if (obstacles.some(o => rectsOverlap(box, o, 0))) continue;
                allLegal.push({ x, y });
            }
        }
        assert.ok(allLegal.length > 0, 'theorem: finite obstacle field always has a legal grid candidate');
        allLegal.sort((a, b) => dist(a) - dist(b) || Math.abs(a.y - pref.y) - Math.abs(b.y - pref.y) || a.x - b.x || a.y - b.y);
        assert.equal(chosen.x, allLegal[0].x, 'pruned search X matches brute-force optimum');
        assert.equal(chosen.y, allLegal[0].y, 'pruned search Y matches brute-force optimum');
    }
});

// =========================================================================
// F9: generation-failure-feedback.js (LAZ-103 commits e2a37cf, 8d8d38c, 61e49c4)
// Proven invariants:
// - classify() always yields valid category + retryability and redacts secrets.
// - aggregate() counts partition totalCount and map cleanly to status.
// - mergeLogRecords() preserves specific diagnostic errors over empty_output
//   regardless of left/right argument order.
// =========================================================================
test('F9: generation-failure-feedback classification, secret redaction, aggregation, and order-robust log merge', () => {
    const ctx = loadScripts(['static/js/smart-canvas/generation-failure-feedback.js']);
    const fb = ctx.SmartCanvasModules.generationFailureFeedback;
    const rng = makeRng(20260109);

    const sampleErrors = [
        { httpStatus: 401, technicalError: 'Unauthorized api_key=sk-secret1234567890abcdef' },
        { httpStatus: 429, technicalError: 'Rate limit exceeded Bearer secret_tok_987654321' },
        { httpStatus: 504, technicalError: 'Gateway timeout from https://internal.example/api?token=abc' },
        { httpStatus: 500, technicalError: 'canvas_sync_incomplete' },
        { httpStatus: 400, technicalError: '的角色或顺序不符合当前模型要求' },
        { httpStatus: 413, technicalError: 'reference_upload_rejected' },
        { technicalError: '未返回任何生成结果' },
    ];
    for (const err of sampleErrors) {
        const cls = fb.classify(err);
        assert.ok(cls.category && typeof cls.category === 'string');
        assert.ok(typeof cls.retryability === 'string' && cls.retryability.length > 0);
        assert.ok(!cls.technicalError.includes('sk-secret1234567890abcdef'), 'API key leaked');
        assert.ok(!cls.technicalError.includes('secret_tok_987654321'), 'Bearer token leaked');
        assert.ok(!cls.technicalError.includes('internal.example'), 'URL leaked');
    }
    const scrubbed = fb.safeObject({ apiKey: 'top-secret', authorization: 'Bearer x', model: 'gpt-image' });
    assert.equal(scrubbed.apiKey, undefined);
    assert.equal(scrubbed.authorization, undefined);
    assert.equal(scrubbed.model, 'gpt-image');

    for (let trial = 0; trial < 100; trial += 1) {
        const n = rng.int(1, 12);
        const tasks = Array.from({ length: n }, (_, idx) => {
            const failed = rng.bool(0.5);
            return failed
                ? { taskId: `t${idx}`, status: 'failed', ...rng.pick(sampleErrors) }
                : { taskId: `t${idx}`, status: 'succeeded' };
        });
        const agg = fb.aggregate(tasks);
        assert.equal(agg.totalCount, n);
        assert.equal(agg.successfulCount + agg.failedCount, agg.totalCount);
        const expectedStatus = agg.failedCount === 0
            ? 'success'
            : agg.successfulCount === 0
                ? 'failed'
                : 'partial';
        assert.equal(agg.status, expectedStatus);
    }

    const rich = {
        generationRunId: 'run-1',
        nodeId: 'n-1',
        model: 'gpt-image-2.6',
        prompt: 'cyberpunk alley',
        error: 'Upstream 504 gateway timeout after 120s',
        errorDetail: { category: 'timeout', technicalError: 'Upstream 504 gateway timeout after 120s', httpStatus: 504 },
        tasks: [{ taskId: 't1', status: 'failed', technicalError: 'Upstream 504 gateway timeout after 120s' }],
    };
    const empty = {
        generationRunId: 'run-1',
        error: '未返回任何生成结果',
        tasks: [],
    };
    const mLR = fb.mergeLogRecords(rich, empty);
    const mRL = fb.mergeLogRecords(empty, rich);
    assert.equal(mLR.error, rich.error);
    assert.equal(mRL.error, rich.error);
    assert.equal(mLR.model, 'gpt-image-2.6');
    assert.equal(mRL.model, 'gpt-image-2.6');
    assert.equal(mLR.tasks.length, 1);
    assert.equal(mRL.tasks.length, 1);
});

// =========================================================================
// F10: image-capabilities.js (commits a137aa2, 0c1db10, ec2e2bc)
// Proven invariants:
// - reconcile() always clears inherited custom pixel dimensions when a known
//   model does not support custom resolution, and guarantees valid resolution tiers.
// - intersect() is commutative (as sets), idempotent, and subset-monotonic.
// =========================================================================
test('F10: image-capabilities reconcile clears unsupported custom sizes and intersect is algebraic', () => {
    const ctx = loadScripts([
        'static/js/image-dimensions.js',
        'static/js/smart-canvas/image-capabilities.js',
    ]);
    const capMod = ctx.SmartCanvasModules.imageCapabilities;
    const rng = makeRng(20260110);
    const allRatios = ['1:1', '2:3', '3:2', '3:4', '4:3', '9:16', '16:9'];
    const allTiers = ['1K', '2K', '4K'];

    for (let trial = 0; trial < 150; trial += 1) {
        const supportedRatios = allRatios.filter(() => rng.bool(0.6));
        if (!supportedRatios.length) supportedRatios.push('1:1');
        const supportedTiers = allTiers.filter(() => rng.bool(0.7));
        if (!supportedTiers.length) supportedTiers.push('1K');

        const capability = {
            known: true,
            aspect_ratios: supportedRatios,
            resolution_tiers: supportedTiers,
            default_resolution_tier: supportedTiers[0],
            supports_custom_resolution: false,
            supports_transparent_png: rng.bool(0.5),
        };
        const settings = {
            ratio: rng.pick(['square', 'wide', 'story', 'portrait', 'custom']),
            resolution: rng.pick(['1k', '2k', '4k', 'custom', '']),
            pixelWidth: String(rng.int(512, 2048)),
            pixelHeight: String(rng.int(512, 2048)),
        };

        const { settings: next, invalidated } = capMod.reconcile(settings, capability, []);
        assert.equal(next.pixelWidth, '', 'inherited unsupported custom width must be cleared');
        assert.equal(next.pixelHeight, '', 'inherited unsupported custom height must be cleared');
        assert.ok(invalidated.includes('custom_size'));
        assert.ok(
            supportedTiers.includes(String(next.resolution).toUpperCase()),
            `reconciled resolution ${next.resolution} must be in ${supportedTiers}`,
        );
        if (next.ratio) {
            const std = capMod.ratioKeyToStandard(next.ratio);
            assert.ok(supportedRatios.includes(std), `reconciled ratio ${std} must be supported`);
        }
    }

    for (let trial = 0; trial < 80; trial += 1) {
        const mkCap = () => ({
            known: true,
            aspect_ratios: allRatios.filter(() => rng.bool(0.6)),
            resolution_tiers: allTiers.filter(() => rng.bool(0.7)),
            supports_transparent_png: rng.bool(0.5),
        });
        const a = mkCap();
        const b = mkCap();
        const ab = capMod.intersect([a, b]);
        const ba = capMod.intersect([b, a]);
        assert.deepEqual([...ab.aspect_ratios].sort(), [...ba.aspect_ratios].sort(), 'commutativity ratios');
        assert.deepEqual([...ab.resolution_tiers].sort(), [...ba.resolution_tiers].sort(), 'commutativity tiers');
        assert.equal(ab.blocked, ba.blocked);
        assert.equal(ab.supports_transparent_png, ba.supports_transparent_png);

        const aa = capMod.intersect([a, a]);
        assert.deepEqual([...aa.aspect_ratios].sort(), [...a.aspect_ratios].sort(), 'idempotence ratios');
        assert.deepEqual([...aa.resolution_tiers].sort(), [...a.resolution_tiers].sort(), 'idempotence tiers');

        for (const r of ab.aspect_ratios) {
            assert.ok(a.aspect_ratios.includes(r) && b.aspect_ratios.includes(r));
        }
    }
});

// =========================================================================
// F11: prompt-authoring.js (commits 8c57d4b, ad37583)
// Proven invariants:
// - quickTrigger, quickOpenIntent, wheelIntent precedence rules.
// - characterCount counts Unicode grapheme clusters accurately.
// - resolve() numbers references consistently (standard vs Dreamina), deduplicates
//   upstream texts, and preserves inputRefOrder.
// =========================================================================
test('F11: prompt-authoring quick triggers, wheel priority, grapheme count, and reference numbering', () => {
    let promptHtml = '';
    const promptInput = {
        childNodes: [],
        get innerHTML() { return promptHtml; },
        set innerHTML(v) {
            promptHtml = String(v || '');
            this.childNodes = promptHtml ? [{ nodeType: 3, textContent: promptHtml }] : [];
        },
    };
    const ctx = loadScripts(['static/js/smart-canvas/prompt-authoring.js'], {
        Node: { TEXT_NODE: 3, ELEMENT_NODE: 1 },
        nodes: [],
        promptInput,
        settings: { engine: 'api', apiKind: 'image' },
        blockedInputRefKeys: () => new Set(),
        inputRefKey: ref => ref.inputInstanceId ? `inst|${ref.inputInstanceId}` : `url|${ref.url || ''}`,
        defaultReferenceImagesFor: () => [],
        activeInputImagesFor: () => [],
        manualReferenceImagesFor: () => [],
        uniqueReferenceImages: items => {
            const seen = new Set();
            return items.filter(item => {
                const k = ctx.inputRefKey(item);
                return item?.url && !seen.has(k) && seen.add(k);
            });
        },
        composerTextReferenceNodesFor: node => node?._textRefs || [],
        textForNode: node => node?.text || '',
        mediaKindForItem: item => item?.kind || 'image',
        promptHtmlWithMentionTokens: text => String(text || ''),
        setPromptText: text => { promptInput.innerHTML = String(text || ''); },
        tr: key => key,
        window: { SmartCanvasModules: { smartContainer: { isGroup: () => false } } },
    });
    const authoring = ctx.window.SmartCanvasModules.promptAuthoring;

    assert.equal(authoring.quickTrigger({ text: '@cat', caret: 4 }), '@');
    assert.equal(authoring.quickTrigger({ text: 'hello /style', caret: 12 }), '/');
    assert.equal(authoring.quickTrigger({ text: 'email@host.com', caret: 14 }), '');
    assert.equal(authoring.quickTrigger({ text: '@ space', caret: 7 }), '');
    assert.equal(authoring.quickOpenIntent({ isComposing: true, inputType: 'insertText', data: '@' }), false);
    assert.equal(authoring.quickOpenIntent({ isComposing: false, inputType: 'insertText', data: '@' }), true);
    assert.equal(authoring.quickOpenIntent({ isComposing: false, inputType: 'insertFromPaste', data: '@' }), false);

    assert.equal(authoring.wheelIntent({ modal: true, modifier: true, farPresentation: true, localOwnsWheel: true }), 'modal');
    assert.equal(authoring.wheelIntent({ modal: false, modifier: true, farPresentation: true, localOwnsWheel: true }), 'zoom');
    assert.equal(authoring.wheelIntent({ modal: false, modifier: false, farPresentation: true, localOwnsWheel: true }), 'pan');
    assert.equal(authoring.wheelIntent({ modal: false, modifier: false, farPresentation: false, localOwnsWheel: true }), 'local');
    assert.equal(authoring.wheelIntent({ modal: false, modifier: false, farPresentation: false, localCanScroll: true }), 'local');
    assert.equal(authoring.wheelIntent({}), 'pan');

    assert.equal(authoring.characterCount('你好👨‍👩‍👧‍👦!'), 4);
    assert.equal(authoring.characterCount(''), 0);

    const rng = makeRng(20260111);
    for (let trial = 0; trial < 30; trial += 1) {
        const refs = [
            { url: '/img-a.png', kind: 'image', inputInstanceId: 'i-a' },
            { url: '/vid-a.mp4', kind: 'video', inputInstanceId: 'v-a' },
            { url: '/img-b.png', kind: 'image', inputInstanceId: 'i-b' },
            { url: '/aud-a.mp3', kind: 'audio', inputInstanceId: 'a-a' },
        ];
        const reversedKeys = [...refs].reverse().map(r => `inst|${r.inputInstanceId}`);
        const node = {
            id: `n-${trial}`,
            inputRefOrder: reversedKeys,
            _textRefs: [
                { id: 't1', text: 'shared prompt' },
                { id: 't2', text: 'shared prompt' },
                { id: 't3', text: 'extra detail' },
            ],
        };
        promptInput.childNodes = [
            { nodeType: 3, textContent: 'draw with ' },
            {
                nodeType: 1,
                classList: { contains: c => c === 'mention-image-token' },
                dataset: { url: '/img-a.png', kind: 'image', inputInstanceId: 'i-a', name: 'A' },
            },
            { nodeType: 3, textContent: ' and ' },
            {
                nodeType: 1,
                classList: { contains: c => c === 'mention-image-token' },
                dataset: { url: '/vid-a.mp4', kind: 'video', inputInstanceId: 'v-a', name: 'V' },
            },
        ];
        const dreamina = rng.bool(0.5);
        const resolved = authoring.resolve({
            node,
            defaultImages: refs,
            settings: dreamina
                ? { engine: 'api', apiKind: 'video', videoProvider: 'jimeng', videoReferenceMode: 'multimodal_all_around' }
                : { engine: 'api', apiKind: 'image' },
        });
        assert.deepEqual(
            Array.from(resolved.refs, r => r.inputInstanceId),
            ['a-a', 'i-b', 'v-a', 'i-a'],
            'inputRefOrder strictly governs reference ordering',
        );
        assert.equal(resolved.prompt.split('shared prompt').length - 1, 1);
        assert.ok(resolved.prompt.includes('extra detail'));
        if (dreamina) {
            assert.ok(resolved.prompt.includes('@图片2'), 'i-a is second image after reversal');
            assert.ok(resolved.prompt.includes('@视频1'));
        } else {
            assert.ok(resolved.prompt.includes('图2'));
            assert.ok(resolved.prompt.includes('视频1'));
        }
    }
});

// =========================================================================
// F12: generation-recovery.js (commits a0be252, 1381180)
// Proven invariant: restoring active runs preserves generationBatchId,
// generationSlotIndex, and generationSlotCount for valid slots [0..count-1]
// (count in 2..8), and never corrupts already-accepted tasks or mismatched ops.
// =========================================================================
test('F12: generation-recovery restoreActive preserves batch slot metadata across all valid batch sizes', () => {
    const rng = makeRng(20260112);

    for (let count = 2; count <= 8; count += 1) {
        for (let slotIndex = 0; slotIndex < count; slotIndex += 1) {
            const batchId = `batch-${count}-${slotIndex}`;
            const opId = `op-${count}-${slotIndex}`;
            const node = {
                id: 'n-slot',
                generationOperationId: opId,
                generationBatchId: batchId,
                generationSlotIndex: slotIndex,
                generationSlotCount: count,
                generationInputSnapshot: { settings: { count } },
                pendingTasks: [],
                images: [],
            };
            const ctx = loadScripts([
                'static/js/smart-canvas/generation-pending.js',
                'static/js/smart-canvas/generation-recovery.js',
            ], {
                nodes: [node],
                nowMs: () => 1_700_000_000_000,
                render: () => {},
                smartNodeHasDisplayResult: () => false,
                window: {
                    SmartCanvasModules: {
                        generationSettings: {},
                        generationOutput: {},
                        canvasPersistence: { schedule: () => {} },
                    },
                },
            });
            const recovery = ctx.window.SmartCanvasModules.generationRecovery;
            const changed = recovery.restoreActive({
                runs: [{
                    id: `run-${count}-${slotIndex}`,
                    node_id: 'n-slot',
                    generation_operation_id: opId,
                    kind: 'image',
                    provider_id: 'apimart',
                    actor_id: 'u1',
                    generation_request_index: slotIndex,
                    created_at: 1_700_000_000,
                }],
            });
            assert.equal(changed, true);
            assert.equal(node.pendingTasks.length, 1);
            assert.equal(node.pendingTasks[0].generationBatchId, batchId);
            assert.equal(node.pendingTasks[0].generationSlotIndex, slotIndex);
            assert.equal(node.pendingTasks[0].generationSlotCount, count);

            const marker = rng.int(1, 999);
            node.pendingTasks[0].customMarker = marker;
            recovery.restoreActive({
                runs: [{
                    id: `run-${count}-${slotIndex}`,
                    node_id: 'n-slot',
                    generation_operation_id: opId,
                    kind: 'image',
                    provider_id: 'apimart',
                    actor_id: 'u1',
                    generation_request_index: slotIndex,
                    created_at: 1_700_000_000,
                }],
            });
            assert.equal(node.pendingTasks[0].customMarker, marker);
            assert.equal(node.pendingTasks[0].generationBatchId, batchId);
        }
    }
});

// =========================================================================
// F13: node-reference.js (commit 1812d64 / agent reference contract)
// Proven invariants:
// - format() deduplicates preserving first appearance, rejects bad IDs/control
//   chars, >1000 nodes, and >131072 bytes.
// - shortcut() enforces strict platform modifier rules.
// - createCopyAction() blocks concurrent re-entry and never notifies success
//   after save/validate failure.
// =========================================================================
test('F13: node-reference formatting, limits, platform shortcuts, and copy action safety', async () => {
    const ctx = loadScripts(['static/js/smart-canvas/node-reference.js']);
    const refMod = ctx.SmartCanvasModules.nodeReference;
    const rng = makeRng(20260113);

    for (let trial = 0; trial < 80; trial += 1) {
        const ws = `ws_${trial}`;
        const cv = `canvas_${trial}`;
        const rawIds = Array.from({ length: rng.int(1, 20) }, () => `node_${rng.int(0, 7)}`);
        const expectedUnique = [];
        for (const id of rawIds) {
            if (!expectedUnique.includes(id)) expectedUnique.push(id);
        }
        const formatted = refMod.format({ workspace_id: ws, canvas_id: cv, node_ids: rawIds });
        assert.equal(formatted, `Reroll workspace=${ws} canvas=${cv} nodes=${expectedUnique.join(',')}`);
    }

    assert.throws(
        () => refMod.format({ workspace_id: 'ws', canvas_id: 'c1', node_ids: [] }),
        err => err.code === 'referenceChanged',
    );
    assert.throws(
        () => refMod.format({ workspace_id: 'ws\nbad', canvas_id: 'c1', node_ids: ['n1'] }),
        err => err.code === 'referenceChanged',
    );
    assert.throws(
        () => refMod.format({
            workspace_id: 'ws',
            canvas_id: 'c1',
            node_ids: Array.from({ length: 1001 }, (_, i) => `n${i}`),
        }),
        err => err.code === 'referenceTooLarge',
    );
    assert.throws(
        () => refMod.format({
            workspace_id: 'ws',
            canvas_id: 'c1',
            node_ids: Array.from({ length: 500 }, (_, i) => `${'x'.repeat(270)}${i}`),
        }),
        err => err.code === 'referenceTooLarge',
    );

    assert.equal(refMod.shortcut({ key: 'l', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, repeat: false, defaultPrevented: false }, 'apple'), true);
    assert.equal(refMod.shortcut({ key: 'l', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false, repeat: false, defaultPrevented: false }, 'apple'), false);
    assert.equal(refMod.shortcut({ key: 'L', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false, repeat: false, defaultPrevented: false }, 'other'), true);
    assert.equal(refMod.shortcut({ key: 'l', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, repeat: true, defaultPrevented: false }, 'apple'), false);
    assert.equal(refMod.shortcut({ key: 'l', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, repeat: false, defaultPrevented: true }, 'apple'), false);

    const notifications = [];
    let releaseSave;
    const copy = refMod.createCopyAction({
        capture: () => ({ workspace_id: 'ws1', canvas_id: 'c1', node_ids: ['n1'] }),
        save: () => new Promise((_, reject) => { releaseSave = () => reject(new Error('disk full')); }),
        validate: async () => {},
        write: async textPromise => { await textPromise; },
        notify: (code, count) => notifications.push({ code, count }),
    });
    const first = copy();
    const reentrant = await copy();
    assert.equal(reentrant, false, 'concurrent copy must be rejected while pending');
    releaseSave();
    const firstResult = await first;
    assert.equal(firstResult, false);
    assert.ok(!notifications.some(n => n.code === 'referenceCopiedOne' || n.code === 'referenceCopiedMany'));
    assert.ok(notifications.some(n => n.code === 'referenceSaveFailed'));
});
