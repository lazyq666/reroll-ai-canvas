/*
 * Smart Canvas Virtualization Module
 *
 * The complete Smart Canvas remains owned by the host data model. This module
 * owns only spatial lookup, the Canvas Viewport Render Set, temporary pins and
 * animation-frame coalescing. It never reads Node DOM as model state.
 */
(function installCanvasVirtualization(root, factory) {
    const virtualization = factory(root);
    if (typeof module === 'object' && module.exports) module.exports = virtualization;
    root.SmartCanvasModules = root.SmartCanvasModules || {};
    root.SmartCanvasModules.canvasVirtualization = virtualization;
})(typeof globalThis !== 'undefined' ? globalThis : window, function createCanvasVirtualization(root) {
    const DEFAULT_CELL_SIZE = 1024;
    const DEFAULT_OVERSCAN_VIEWPORTS = 1;
    const DEFAULT_MAX_NODE_CELLS = 256;
    const entries = new Map();
    const cells = new Map();
    const largeEntries = new Set();
    const explicitPins = new Map();
    let configuration = null;
    let renderSet = new Set();
    let expandedViewport = null;
    let scheduledFrame = 0;
    let scheduledModelIds = new Set();
    let scheduledFullSync = false;
    let lastViewportSignature = '';
    let lastDurationMs = 0;
    let lastSpatialIndexDurationMs = 0;
    let lastMaterializationDurationMs = 0;
    let lastActualMountedNodeCount = 0;
    let lastCandidateCount = 0;
    let lastConnectionCount = 0;
    let lastWarmNodeCount = 0;
    let lastWarmMediaCount = 0;

    function finite(value, fallback = 0) {
        const number = Number(value);
        return Number.isFinite(number) ? number : fallback;
    }

    function normalizedRect(rect = {}) {
        const width = Math.max(1, finite(rect.width, 1));
        const height = Math.max(1, finite(rect.height, 1));
        return Object.freeze({
            x: finite(rect.x),
            y: finite(rect.y),
            width,
            height,
        });
    }

    function plainRect(rect = {}) {
        return {
            x: finite(rect.x),
            y: finite(rect.y),
            width: Math.max(1, finite(rect.width, 1)),
            height: Math.max(1, finite(rect.height, 1)),
        };
    }

    function intersects(left, right) {
        return left.x < right.x + right.width
            && left.x + left.width > right.x
            && left.y < right.y + right.height
            && left.y + left.height > right.y;
    }

    function cellRange(rect) {
        const cellSize = Math.max(64, finite(configuration?.cellSize, DEFAULT_CELL_SIZE));
        return {
            minX: Math.floor(rect.x / cellSize),
            maxX: Math.floor((rect.x + rect.width) / cellSize),
            minY: Math.floor(rect.y / cellSize),
            maxY: Math.floor((rect.y + rect.height) / cellSize),
        };
    }

    function cellCountForRange(range) {
        return (range.maxX - range.minX + 1) * (range.maxY - range.minY + 1);
    }

    function maxNodeCells() {
        return Math.max(1, Math.floor(finite(configuration?.maxNodeCells, DEFAULT_MAX_NODE_CELLS)));
    }

    function cellKeys(rect) {
        const range = cellRange(rect);
        if (cellCountForRange(range) > maxNodeCells()) return null;
        const keys = [];
        for (let y = range.minY; y <= range.maxY; y += 1) {
            for (let x = range.minX; x <= range.maxX; x += 1) keys.push(`${x}:${y}`);
        }
        return keys;
    }

    function removeEntry(nodeId) {
        const key = String(nodeId || '');
        const previous = entries.get(key);
        if (!previous) return false;
        largeEntries.delete(key);
        previous.cells.forEach(cellKey => {
            const bucket = cells.get(cellKey);
            bucket?.delete(key);
            if (!bucket?.size) cells.delete(cellKey);
        });
        entries.delete(key);
        return true;
    }

    function geometrySignature(node = {}) {
        const images = Array.isArray(node.images) ? node.images : [];
        const items = Array.isArray(node.items) ? node.items : null;
        const manifest = node.layerDecompositionManifest;
        const promptTextLength = typeof node.text === 'string' ? node.text.trim().length : 0;
        let signature = `${finite(node.x)}|${finite(node.y)}|${finite(node.w)}|${finite(node.h)}|${finite(node.width)}|${finite(node.height)}|${finite(node.scale, 1)}|${String(node.type || 'smart-image')}|${node.pending ? 1 : 0}|${node.queued ? 1 : 0}|${node.generationOutputNode ? 1 : 0}|${finite(node.generationMediaW)}|${finite(node.generationMediaH)}|${String(node.activeOutputId || '')}|${node.llmEnabled ? 1 : 0}|${node.llmSystemEnabled ? 1 : 0}|${node.promptSplitEnabled ? 1 : 0}|${finite(node.llmInstructionHeight)}|${finite(node.promptSplitPreviewHeight)}|${promptTextLength}|${finite(manifest?.canvas_width)}|${finite(manifest?.canvas_height)}|`;
        if (items && items.length) {
            for (let i = 0; i < items.length; i += 1) {
                signature += `${String(items[i] ?? '')},`;
            }
        }
        signature += '|';
        for (let i = 0; i < images.length; i += 1) {
            const image = images[i];
            const grid = image?.grid;
            signature += `${String(image?.kind || '')},${String(image?.url || '')},${finite(image?.natural_w || image?.width || image?.w || image?.layout_w || image?.preview_w)},${finite(image?.natural_h || image?.height || image?.h || image?.layout_h || image?.preview_h)},${String(image?.outputId || '')},${String(grid?.type || '')},${finite(grid?.cols)},${finite(grid?.rows)};`;
        }
        return signature;
    }

    function now() {
        return root.performance?.now?.() ?? Date.now();
    }

    function upsert(
        node,
        measureNode = configuration?.measureNode,
        { forceMeasure = false } = {},
    ) {
        const nodeId = String(node?.id || '');
        if (!nodeId || typeof measureNode !== 'function') return false;
        const signature = geometrySignature(node);
        const previous = entries.get(nodeId);
        if (!forceMeasure && previous?.signature === signature) return false;
        const rect = plainRect(measureNode(node));
        if (
            previous
            && previous.rect.x === rect.x
            && previous.rect.y === rect.y
            && previous.rect.width === rect.width
            && previous.rect.height === rect.height
        ) {
            previous.signature = signature;
            return false;
        }
        const keys = cellKeys(rect);
        removeEntry(nodeId);
        if (keys === null) {
            entries.set(nodeId, { nodeId, rect, signature, cells: [] });
            largeEntries.add(nodeId);
        } else {
            entries.set(nodeId, { nodeId, rect, signature, cells: keys });
            keys.forEach(cellKey => {
                let bucket = cells.get(cellKey);
                if (!bucket) {
                    bucket = new Set();
                    cells.set(cellKey, bucket);
                }
                bucket.add(nodeId);
            });
        }
        return true;
    }

    function syncAll(
        nodes = configuration?.getNodes?.() || [],
        { forceMeasure = false } = {},
    ) {
        const liveIds = new Set();
        (nodes || []).forEach(node => {
            const nodeId = String(node?.id || '');
            if (!nodeId) return;
            liveIds.add(nodeId);
            upsert(node, configuration?.measureNode, { forceMeasure });
        });
        for (const nodeId of entries.keys()) {
            if (!liveIds.has(nodeId)) removeEntry(nodeId);
        }
    }

    function syncIds(nodeIds = []) {
        const nodes = configuration?.getNodes?.() || [];
        const byId = new Map();
        for (let i = 0; i < nodes.length; i += 1) {
            const node = nodes[i];
            byId.set(String(node?.id || ''), node);
        }
        [...new Set(nodeIds || [])].forEach(value => {
            const nodeId = String(value || '');
            const node = byId.get(nodeId);
            if (node) upsert(node);
            else removeEntry(nodeId);
        });
    }

    function viewportRect() {
        const viewport = configuration?.getViewport?.() || {};
        const shell = configuration?.getShellSize?.() || {};
        const scale = Math.max(0.0001, finite(viewport.scale, 1));
        const width = Math.max(1, finite(shell.width, 1) / scale);
        const height = Math.max(1, finite(shell.height, 1) / scale);
        return normalizedRect({
            x: -finite(viewport.x) / scale,
            y: -finite(viewport.y) / scale,
            width,
            height,
        });
    }

    function expandedRect() {
        const visible = viewportRect();
        const factor = Math.max(0, finite(
            configuration?.overscanViewports,
            DEFAULT_OVERSCAN_VIEWPORTS,
        ));
        return normalizedRect({
            x: visible.x - visible.width * factor,
            y: visible.y - visible.height * factor,
            width: visible.width * (1 + factor * 2),
            height: visible.height * (1 + factor * 2),
        });
    }

    function query(rect) {
        const ids = new Set();
        const range = cellRange(rect);
        const queryCells = cellCountForRange(range);
        if (queryCells > entries.size && queryCells > maxNodeCells()) {
            for (const [nodeId, entry] of entries) {
                if (intersects(entry.rect, rect)) ids.add(nodeId);
            }
            return ids;
        }
        for (const nodeId of largeEntries) {
            const entry = entries.get(nodeId);
            if (entry && intersects(entry.rect, rect)) ids.add(nodeId);
        }
        for (let y = range.minY; y <= range.maxY; y += 1) {
            for (let x = range.minX; x <= range.maxX; x += 1) {
                const bucket = cells.get(`${x}:${y}`);
                if (!bucket) continue;
                for (const nodeId of bucket) {
                    if (ids.has(nodeId)) continue;
                    const entry = entries.get(nodeId);
                    if (entry && intersects(entry.rect, rect)) ids.add(nodeId);
                }
            }
        }
        return ids;
    }

    function pinnedIds() {
        const pins = new Set();
        explicitPins.forEach((reasons, nodeId) => {
            if (reasons.size) pins.add(nodeId);
        });
        (configuration?.getPinnedNodeIds?.() || []).forEach(value => {
            const nodeId = String(value || '');
            if (nodeId) pins.add(nodeId);
        });
        return pins;
    }

    function setEquals(left, right) {
        if (left.size !== right.size) return false;
        for (const value of left) {
            if (!right.has(value)) return false;
        }
        return true;
    }

    function reconcile({ fullSync = false, nodeIds = [] } = {}) {
        const started = now();
        const runReconcile = () => {
        if (fullSync || entries.size === 0) {
            syncAll(undefined, { forceMeasure:Boolean(fullSync) });
        }
        else if (nodeIds?.length) syncIds(nodeIds);
        const nextExpandedViewport = expandedRect();
        const nextRenderSet = query(nextExpandedViewport);
        const candidateCount = nextRenderSet.size;
        const pins = pinnedIds();
        pins.forEach(nodeId => {
            if (entries.has(nodeId)) nextRenderSet.add(nodeId);
        });
        const changed = !setEquals(renderSet, nextRenderSet);
        const viewportSignature = [
            nextExpandedViewport.x,
            nextExpandedViewport.y,
            nextExpandedViewport.width,
            nextExpandedViewport.height,
        ].map(value => Math.round(value * 100) / 100).join(':');
        const viewportChanged = viewportSignature !== lastViewportSignature;
        renderSet = nextRenderSet;
        expandedViewport = nextExpandedViewport;
        lastViewportSignature = viewportSignature;
        lastCandidateCount = candidateCount;
        lastSpatialIndexDurationMs = now() - started;
        lastDurationMs = lastSpatialIndexDurationMs;
        return Object.freeze({
            ids: Object.freeze([...renderSet]),
            changed,
            viewportChanged,
            expandedViewport,
        });
        };
        return typeof configuration?.withSyncBatch === 'function'
            ? configuration.withSyncBatch(runReconcile)
            : runReconcile();
    }

    function request({ fullSync = false, nodeIds = [] } = {}) {
        scheduledFullSync = scheduledFullSync || Boolean(fullSync);
        (nodeIds || []).forEach(nodeId => scheduledModelIds.add(String(nodeId || '')));
        if (scheduledFrame) return scheduledFrame;
        const schedule = root.requestAnimationFrame || (callback => root.setTimeout(callback, 0));
        scheduledFrame = schedule(() => {
            scheduledFrame = 0;
            const ids = [...scheduledModelIds].filter(Boolean);
            scheduledModelIds = new Set();
            const shouldFullSync = scheduledFullSync;
            scheduledFullSync = false;
            const result = reconcile({ fullSync: shouldFullSync, nodeIds: ids });
            if (result.changed || result.viewportChanged) configuration?.onRefresh?.(result);
        });
        return scheduledFrame;
    }

    function pin(nodeIds, reason = 'interaction') {
        const values = Array.isArray(nodeIds) ? nodeIds : [nodeIds];
        values.forEach(value => {
            const nodeId = String(value || '');
            if (!nodeId) return;
            let reasons = explicitPins.get(nodeId);
            if (!reasons) {
                reasons = new Set();
                explicitPins.set(nodeId, reasons);
            }
            reasons.add(String(reason || 'interaction'));
        });
        request();
    }

    function unpin(nodeIds, reason = 'interaction') {
        const values = Array.isArray(nodeIds) ? nodeIds : [nodeIds];
        values.forEach(value => {
            const nodeId = String(value || '');
            const reasons = explicitPins.get(nodeId);
            if (!reasons) return;
            reasons.delete(String(reason || 'interaction'));
            if (!reasons.size) explicitPins.delete(nodeId);
        });
        request();
    }

    function connectionVisible({ fromRect, toRect, kind = 'flow', pinned = false } = {}) {
        if (pinned || !expandedViewport) return true;
        const fromX = finite(fromRect?.x);
        const fromY = finite(fromRect?.y);
        const fromW = Math.max(1, finite(fromRect?.width, 1));
        const fromH = Math.max(1, finite(fromRect?.height, 1));
        const toX = finite(toRect?.x);
        const toY = finite(toRect?.y);
        const toW = Math.max(1, finite(toRect?.width, 1));
        const toH = Math.max(1, finite(toRect?.height, 1));
        const history = kind === 'history';
        const fx = history ? fromX + fromW / 2 : fromX + fromW;
        const fy = history ? fromY + fromH : fromY + fromH / 2;
        const tx = history ? toX + toW / 2 : toX;
        const ty = history ? toY : toY + toH / 2;
        const dx = Math.max(50, Math.abs(tx - fx) * 0.45);
        const dy = Math.max(36, Math.abs(ty - fy) * 0.45);
        let minX;
        let maxX;
        let minY;
        let maxY;
        if (history) {
            minX = fx < tx ? fx : tx;
            maxX = fx > tx ? fx : tx;
            const c1y = fy + dy;
            const c2y = ty - dy;
            minY = Math.min(fy, c1y, c2y, ty);
            maxY = Math.max(fy, c1y, c2y, ty);
        } else {
            const c1x = fx + dx;
            const c2x = tx - dx;
            minX = Math.min(fx, c1x, c2x, tx);
            maxX = Math.max(fx, c1x, c2x, tx);
            minY = fy < ty ? fy : ty;
            maxY = fy > ty ? fy : ty;
        }
        const bx = minX - 12;
        const by = minY - 12;
        const bw = Math.max(1, maxX - minX + 24);
        const bh = Math.max(1, maxY - minY + 24);
        return bx < expandedViewport.x + expandedViewport.width
            && bx + bw > expandedViewport.x
            && by < expandedViewport.y + expandedViewport.height
            && by + bh > expandedViewport.y;
    }

    function noteConnections(count) {
        lastConnectionCount = Math.max(0, Number(count) || 0);
    }

    function noteMaterialization({
        duration = 0,
        mountedNodeCount = 0,
        warmNodeCount = 0,
        warmMediaCount = 0,
    } = {}) {
        lastMaterializationDurationMs = Math.max(0, Number(duration) || 0);
        lastActualMountedNodeCount = Math.max(0, Number(mountedNodeCount) || 0);
        lastWarmNodeCount = Math.max(0, Number(warmNodeCount) || 0);
        lastWarmMediaCount = Math.max(0, Number(warmMediaCount) || 0);
        lastDurationMs = Math.max(
            lastSpatialIndexDurationMs,
            lastMaterializationDurationMs,
        );
    }

    function diagnostics() {
        return Object.freeze({
            totalNodeCount: entries.size,
            mountedNodeCount: lastActualMountedNodeCount || renderSet.size,
            visibleCandidateCount: lastCandidateCount,
            pinnedCount: pinnedIds().size,
            reconciliationDuration: Math.max(
                lastDurationMs,
                lastSpatialIndexDurationMs,
                lastMaterializationDurationMs,
            ),
            spatialIndexDuration: lastSpatialIndexDurationMs,
            materializationDuration: lastMaterializationDurationMs,
            connectionCount: lastConnectionCount,
            warmNodeCount: lastWarmNodeCount,
            warmMediaCount: lastWarmMediaCount,
        });
    }

    function configure(options = {}) {
        configuration = {
            cellSize: DEFAULT_CELL_SIZE,
            overscanViewports: DEFAULT_OVERSCAN_VIEWPORTS,
            ...options,
        };
        return api;
    }

    function reset() {
        entries.clear();
        cells.clear();
        largeEntries.clear();
        explicitPins.clear();
        renderSet = new Set();
        expandedViewport = null;
        lastViewportSignature = '';
        lastCandidateCount = 0;
        lastConnectionCount = 0;
        lastDurationMs = 0;
        lastSpatialIndexDurationMs = 0;
        lastMaterializationDurationMs = 0;
        lastActualMountedNodeCount = 0;
        lastWarmNodeCount = 0;
        lastWarmMediaCount = 0;
    }

    const api = Object.freeze({
        configure,
        reconcile,
        request,
        pin,
        unpin,
        connectionVisible,
        noteConnections,
        noteMaterialization,
        diagnostics,
        reset,
    });
    return api;
});
