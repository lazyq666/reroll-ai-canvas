/*
 * Smart Canvas Opening Module
 *
 * Owns the transient page-opening state, progressive NDJSON reader, and
 * presentation-only Node skeletons. It never writes to Canvas state.
 */
function rememberCanvasListProject(projectId){
    const pid = projectId || 'default';
    try { localStorage.setItem('canvasListCurrentProjectId',pid); } catch(e){}
    return pid;
}

(function(){
    const PHASE_ATTRIBUTE = 'canvasOpeningPhase';
    const TERMINAL_STATUSES = new Set([401,403,404]);
    const MAX_SKELETON_NODES = 240;
    const MIN_SKELETON_VISIBLE_MS = 240;
    const TRANSITION_MS = 320;
    let outlineIdentity = null;
    let layer = null;
    let skeletonShownAt = 0;
    let readyTimer = 0;
    let activeRequest = null;

    function openingText(key,fallback){
        const value = window.StudioI18n?.t?.(key);
        return value && value !== key ? value : fallback;
    }

    function setStatus(key,fallback){
        const status = document.getElementById('canvasOpeningStatus');
        if(!status) return;
        status.dataset.i18n = key;
        status.textContent = openingText(key,fallback);
    }

    function setPhase(value){
        document.documentElement.dataset[PHASE_ATTRIBUTE] = value;
    }

    function openingError(message,status=0){
        const error = new Error(message || 'Smart Canvas opening failed');
        error.status = Number(status || 0);
        return error;
    }

    function safeNumber(value,fallback,minimum,maximum){
        const number = Number(value);
        if(!Number.isFinite(number)) return fallback;
        return Math.max(minimum,Math.min(maximum,number));
    }

    function clearLayer(){
        window.clearTimeout(readyTimer);
        readyTimer = 0;
        layer?.remove?.();
        layer = null;
        outlineIdentity = null;
        skeletonShownAt = 0;
    }

    function skeleton(shape='text',className=''){
        const element = document.createElement('ic-skeleton');
        element.setAttribute('shape',shape);
        if(className) element.className = className;
        return element;
    }

    function outlineMeasurementNode(rawNode){
        const node = {...(rawNode || {})};
        if(Array.isArray(rawNode?.images)){
            node.images = rawNode.images.map(rawMedia => ({
                ...(rawMedia || {}),
                url:rawMedia?.is_still_image === false
                    ? 'canvas-outline.mp4'
                    : 'canvas-outline.png',
            }));
        }
        return node;
    }

    function showOutline(event,canvasId){
        if(
            !event
            || event.type !== 'canvas_outline'
            || String(event.canvas_id || '') !== String(canvasId || '')
            || !Array.isArray(event.nodes)
        ){
            throw openingError('Invalid Canvas outline');
        }
        clearLayer();
        outlineIdentity = Object.freeze({
            canvasId:String(event.canvas_id || ''),
            revision:Math.max(0,Number(event.revision || 0)),
        });
        if(!event.nodes.length) return false;
        const world = document.getElementById('world');
        if(!world) throw openingError('Canvas world is unavailable');
        layer = document.createElement('div');
        layer.className = 'canvas-opening-layer';
        layer.dataset.outlineTotal = String(event.nodes.length);
        layer.setAttribute('aria-hidden','true');
        const measurementNodes = event.nodes.map(outlineMeasurementNode);
        const geometry = window.SmartCanvasModules?.nodeGeometry;
        const geometrySession = geometry?.createSession?.({
            nodes:measurementNodes,
            connections:[],
        });
        const fragment = document.createDocumentFragment();
        event.nodes.slice(0,MAX_SKELETON_NODES).forEach(rawNode => {
            const id = String(rawNode?.id || '').trim();
            if(!id) return;
            const measurement = geometrySession?.measure?.(id);
            const footprint = measurement?.supported
                ? measurement.footprint
                : rawNode;
            const node = document.createElement('div');
            node.className = 'canvas-opening-node';
            node.dataset.outlineNodeId = id;
            node.dataset.outlineNodeType = String(rawNode?.type || 'smart-image');
            node.style.left = `${safeNumber(footprint?.x,0,-1000000,1000000)}px`;
            node.style.top = `${safeNumber(footprint?.y,0,-1000000,1000000)}px`;
            node.style.width = `${safeNumber(footprint?.width ?? rawNode?.w,280,1,1000000)}px`;
            node.style.height = `${safeNumber(footprint?.height ?? rawNode?.h,180,1,1000000)}px`;
            const header = document.createElement('div');
            header.className = 'canvas-opening-node-header';
            header.append(
                skeleton('circle','canvas-opening-node-icon'),
                skeleton('text','canvas-opening-node-title')
            );
            const body = document.createElement('div');
            body.className = 'canvas-opening-node-body';
            body.append(skeleton('rectangle','canvas-opening-node-media'));
            node.append(header,body);
            fragment.append(node);
        });
        layer.append(fragment);
        world.prepend(layer);
        skeletonShownAt = globalThis.performance?.now?.() ?? Date.now();
        setPhase('skeleton');
        setStatus('smart.openingContent','正在打开画布内容…');
        return Boolean(layer.childElementCount);
    }

    function nextPaint(){
        if(typeof requestAnimationFrame !== 'function'){
            return Promise.resolve();
        }
        return new Promise(resolve => {
            requestAnimationFrame(() => requestAnimationFrame(resolve));
        });
    }

    function validateDocument(documentValue,canvasId){
        if(!documentValue || typeof documentValue !== 'object'){
            throw openingError('Canvas document is missing');
        }
        const documentId = String(
            documentValue.id || documentValue.canvas_id || ''
        );
        if(documentId !== String(canvasId || '')){
            throw openingError('Canvas document identity changed while opening');
        }
        if(outlineIdentity){
            const revision = Math.max(0,Number(documentValue.revision || 0));
            if(
                outlineIdentity.canvasId !== String(canvasId || '')
                || outlineIdentity.revision !== revision
            ){
                throw openingError('Canvas revision changed while opening');
            }
        }
        return documentValue;
    }

    async function readOpeningStream(
        response,
        canvasId,
        signal,
        outlineReady,
        outlineTransform
    ){
        if(!response.body?.getReader){
            throw openingError('Streaming response is unavailable');
        }
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let documentValue = null;
        let paintedOutline = false;
        let seenOutline = false;
        let seenDocument = false;
        let finishedReading = false;
        const outlineReadyPromise = Promise.resolve(outlineReady).catch(() => undefined);
        async function consumeLine(line){
            const text = line.trim();
            if(!text) return;
            let event;
            try {
                event = JSON.parse(text);
            } catch(error){
                throw openingError('Canvas opening stream contains invalid JSON');
            }
            if(event?.type === 'canvas_outline'){
                if(seenOutline || seenDocument){
                    throw openingError('Canvas opening events are out of order');
                }
                seenOutline = true;
                await outlineReadyPromise;
                const preparedEvent = typeof outlineTransform === 'function'
                    ? await outlineTransform(event)
                    : event;
                signal.throwIfAborted();
                const visible = showOutline(preparedEvent,canvasId);
                if(visible && !paintedOutline){
                    paintedOutline = true;
                    await nextPaint();
                }
                return;
            }
            if(event?.type === 'canvas_document'){
                if(!seenOutline || seenDocument){
                    throw openingError('Canvas opening events are out of order');
                }
                seenDocument = true;
                documentValue = validateDocument(event.canvas,canvasId);
            }
            if(event?.type === 'error'){
                throw openingError('Canvas opening stream reported an error',event.status);
            }
        }
        try {
            while(!finishedReading){
                signal.throwIfAborted();
                const {done,value} = await reader.read();
                signal.throwIfAborted();
                finishedReading = done;
                buffer += decoder.decode(value || new Uint8Array(),{stream:!done});
                const lines = buffer.split('\n');
                buffer = lines.pop() || '';
                for(const line of lines) await consumeLine(line);
            }
            if(buffer.trim()) await consumeLine(buffer);
            if(!seenOutline || !seenDocument || !documentValue){
                throw openingError('Canvas opening stream ended before the document');
            }
            signal.throwIfAborted();
            return documentValue;
        } finally {
            if(!finishedReading) reader.cancel?.().catch(() => {});
            reader.releaseLock?.();
        }
    }

    async function fetchCompleteCanvas(canvasId,signal){
        const response = await fetch(`/api/canvases/${encodeURIComponent(canvasId)}`,{signal});
        signal.throwIfAborted();
        if(!response.ok){
            throw openingError('Canvas request failed',response.status);
        }
        const data = await response.json().catch(() => ({}));
        signal.throwIfAborted();
        return validateDocument(data.canvas,canvasId);
    }

    async function open({canvasId,outlineReady=null,outlineTransform=null}={}){
        const id = String(canvasId || '').trim();
        if(!id) throw openingError('Canvas id is required');
        activeRequest?.abort();
        activeRequest = new AbortController();
        const {signal} = activeRequest;
        const stream = new AbortController();
        const cancelStream = () => stream.abort(signal.reason);
        signal.addEventListener('abort',cancelStream,{once:true});
        const deadline = window.setTimeout(() => {
            stream.abort(new DOMException('Canvas opening stream timed out','TimeoutError'));
        },15000);
        clearLayer();
        setPhase('awaiting-outline');
        try {
            const response = await fetch(
                `/api/canvases/${encodeURIComponent(id)}/open`,
                {headers:{Accept:'application/x-ndjson'},signal:stream.signal}
            );
            signal.throwIfAborted();
            if(!response.ok){
                throw openingError('Canvas opening request failed',response.status);
            }
            const contentType = String(response.headers.get('content-type') || '');
            if(!contentType.includes('application/x-ndjson')){
                throw openingError('Canvas opening stream is unavailable');
            }
            return await readOpeningStream(response,id,stream.signal,outlineReady,outlineTransform);
        } catch(error){
            signal.throwIfAborted();
            if(TERMINAL_STATUSES.has(Number(error?.status))){
                clearLayer();
                throw error;
            }
            console.warn('Canvas opening stream failed. Retrying the complete canvas.',error);
            clearLayer();
            setPhase('awaiting-outline');
        } finally {
            window.clearTimeout(deadline);
            signal.removeEventListener('abort',cancelStream);
        }
        return fetchCompleteCanvas(id,signal);
    }

    function prepare(){
        const error = document.getElementById('canvasOpeningError');
        const shell = document.getElementById('shell');
        error?.setAttribute?.('aria-hidden','true');
        shell?.removeAttribute?.('aria-hidden');
        shell?.setAttribute?.('aria-busy','true');
        document.documentElement.classList.remove('smart-canvas-booting');
        setPhase('awaiting-outline');
    }

    function hydrating(){
        setPhase('hydrating');
    }

    function ready(){
        const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches
            || document.documentElement.dataset.uiMotion === 'reduced';
        const completePage = () => {
            setPhase('ready');
            document.getElementById('shell')?.removeAttribute?.('aria-busy');
            setStatus('smart.openingReady','画布已打开');
        };
        if(!layer){
            completePage();
            return;
        }
        const activeLayer = layer;
        const elapsed = skeletonShownAt
            ? (globalThis.performance?.now?.() ?? Date.now()) - skeletonShownAt
            : MIN_SKELETON_VISIBLE_MS;
        const hold = reduced
            ? 0
            : Math.max(0,MIN_SKELETON_VISIBLE_MS - elapsed);
        readyTimer = window.setTimeout(() => {
            readyTimer = 0;
            completePage();
            activeLayer.classList.add('is-completing');
            if(reduced){
                if(layer === activeLayer) clearLayer();
                else activeLayer.remove();
                return;
            }
            const remove = event => {
                if(event && event.target !== activeLayer) return;
                activeLayer.removeEventListener('transitionend',remove);
                if(layer === activeLayer) clearLayer();
                else activeLayer.remove();
            };
            activeLayer.addEventListener('transitionend',remove);
            readyTimer = window.setTimeout(remove,TRANSITION_MS + 80);
        },hold);
    }

    function fail(error){
        clearLayer();
        document.documentElement.classList.remove('smart-canvas-booting');
        setPhase('error');
        const shell = document.getElementById('shell');
        const panel = document.getElementById('canvasOpeningError');
        const message = document.getElementById('canvasOpeningErrorMessage');
        shell?.setAttribute?.('aria-hidden','true');
        shell?.removeAttribute?.('aria-busy');
        panel?.removeAttribute?.('aria-hidden');
        if(message){
            const status = Number(error?.status || 0);
            const [key,fallback] = status === 401
                ? ['smart.openingErrorSession',"登录已过期，请重新登录。"]
                : status === 403
                    ? ['smart.openingErrorPermission','你没有打开此画布的权限。']
                    : status === 404
                        ? ['smart.openingErrorMissing','画布不存在或已被移除。']
                        : ['smart.openingErrorGeneric','画布暂时无法打开，请重试。'];
            message.dataset.i18n = key;
            message.textContent = openingText(key,fallback);
        }
        document.getElementById('canvasOpeningRetry')?.focus?.({preventScroll:true});
    }

    document.getElementById('canvasOpeningRetry')?.addEventListener('click',() => {
        window.location.reload();
    });
    function backToList(projectId){
        const pid = rememberCanvasListProject(projectId);
        if(window.top === window){
            try {
                sessionStorage.removeItem('studio_canvas_route');
                sessionStorage.setItem('studio_active_page','canvas');
            } catch(e){}
            window.location.href = '/';
            return;
        }
        window.location.href = `/static/canvas-list.html?project=${encodeURIComponent(pid)}&v=${Date.now()}`;
    }
    document.getElementById('canvasOpeningBack')?.addEventListener('click',() => {
        backToList(new URLSearchParams(window.location.search).get('project'));
    });
    window.addEventListener('pagehide',() => {
        activeRequest?.abort();
        clearLayer();
    });

    window.SmartCanvasModules = window.SmartCanvasModules || {};
    window.SmartCanvasModules.canvasOpening = Object.freeze({
        prepare,
        open,
        hydrating,
        ready,
        fail,
        backToList,
    });
})();
