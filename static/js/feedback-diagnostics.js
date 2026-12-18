(function(){
    if(window.StudioFeedbackDiagnostics) return;
    const failureFeedback = window.SmartCanvasModules.generationFailureFeedback;
    const {safeText, safeObject} = failureFeedback;
    const observers = new WeakMap();
    const diagnosticsScript = scriptPath(document.currentScript?.src);
    const endpoints = /^\/api\/(?:app-info|auth\/me|api-providers|available-models|canvases|canvas-(?:image|video|llm)(?:-tasks)?|generation-runs|image-task-query|jimeng\/query-media|prompt-optimization-settings)(?:$|\/)/;
    const errorNames = new Set([
        'Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError', 'URIError',
        'AbortError', 'NetworkError', 'NotFoundError', 'QuotaExceededError', 'SecurityError',
    ]);
    let lastApp = null;
    const text = (value, limit=160) => typeof value === 'string' ? safeText(value).slice(0, limit) : '';
    const identifier = value => typeof value === 'string' && /^[\w.:-]{1,160}$/.test(value) ? text(value) : undefined;
    function number(value){
        if(typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return undefined;
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : undefined;
    }

    function errorName(error, page){
        try {
            const isError = typeof page.Error.isError === 'function'
                ? page.Error.isError(error) : error instanceof page.Error;
            if(!isError && !(typeof page.DOMException === 'function' && error instanceof page.DOMException)) return 'Error';
            const name = error?.name;
            if(errorNames.has(name)) return name;
        } catch(_) {}
        return 'Error';
    }

    function sameOriginPage(page){
        try {
            return page?.location.origin === location.origin ? page : window;
        } catch(_) {
            return window;
        }
    }

    function scriptPath(value){
        try {
            const url = new URL(value, location.href);
            if(url.origin === location.origin && /^\/static\/js\/[\w./-]+\.js$/.test(url.pathname)) return url.pathname;
        } catch(_) {}
        return undefined;
    }

    function consoleLocation(){
        let stack;
        try { stack = new Error().stack; } catch(_) {}
        if(typeof stack !== 'string') return {};
        for(const frame of stack.split('\n', 12)){
            const match = /(https?:\/\/[^\s)]+):(\d+):(\d+)\)?$/.exec(frame);
            if(!match) continue;
            const [, url, line, column] = match;
            const source = scriptPath(url);
            if(source && source !== diagnosticsScript){
                return {source, line:number(line), column:number(column)};
            }
        }
        return {};
    }

    function requestPath(page, input){
        try {
            const address = typeof input === 'string' || input instanceof page.URL
                ? input
                : input instanceof page.Request ? input.url : '';
            const url = new URL(address, page.location.href);
            if(url.origin !== location.origin) return '';
            const route = endpoints.exec(url.pathname);
            if(!route) return '';
            // Dynamic path segments can contain document IDs, paths, or user data.
            const base = route[0].replace(/\/$/, '');
            if(base === '/api/canvases' && url.pathname !== base){
                const operation = url.pathname.split('/')[4];
                const known = ['logs','view-state','meta','prompt-templates','snapshot'].includes(operation);
                return '/api/canvases/:id' + (known ? '/' + operation : '');
            }
            return base + (url.pathname !== base ? '/:id' : '');
        } catch(_) {
            return '';
        }
    }

    function push(buffer, limit, value){
        if(buffer.length === limit) buffer.shift();
        buffer.push({at:new Date().toISOString(), ...value});
    }

    function observe(page=window){
        page = sameOriginPage(page);
        if(page !== window && page.StudioFeedbackDiagnostics) return page.StudioFeedbackDiagnostics.observe();
        const doc = page.document;
        if(observers.has(doc)) return observers.get(doc);

        const actions = [];
        const errors = [];
        const record = (kind, action) => push(actions, 40, {
            kind:text(kind, 24), action:text(action), path:text(page.location.pathname, 240),
        });
        const state = {
            record,
            events:() => ({actions:actions.slice(), errors:errors.slice()}),
        };
        observers.set(doc, state);

        doc.addEventListener('click', event => {
            if(!event.isTrusted) return;
            const path = event.composedPath();
            if(path.some(element => element.isContentEditable || element.matches?.('input:not([type=button]), textarea, ic-input, ic-textarea'))) return;
            const control = path.filter(element => element.matches?.(
                'button, ic-button, ic-icon-button, ic-nav-item, ic-menu-item, [role=menuitem]',
            )).at(-1);
            if(control){
                const key = control.getAttribute('data-i18n-label') || control.getAttribute('data-i18n');
                const menuItem = control.matches('ic-menu-item, [role=menuitem]');
                record(menuItem ? 'menu' : 'button', identifier(key) || control.localName);
            } else if(path.some(element => element.matches?.('#world'))){
                record('canvas', 'select or navigate');
            }
        }, {capture:true, passive:true});
        doc.addEventListener('ic-show', event => {
            if(event.target.matches?.('ic-dialog, ic-confirmation-dialog, ic-menu')){
                record(event.target.localName === 'ic-menu' ? 'menu' : 'dialog', identifier(event.target.id) || 'open');
            }
        }, true);

        const recordError = (kind, fields) => push(errors, 16, {kind, ...fields});
        const pageConsole = page.console;
        if(typeof pageConsole?.error === 'function'){
            let recordingConsoleError = false;
            pageConsole.error = new Proxy(pageConsole.error, {
                get apply(){
                    // The getter observes the call without seeing its arguments. An undefined
                    // trap lets the engine invoke the original console method at the call site.
                    if(!recordingConsoleError){
                        recordingConsoleError = true;
                        try { recordError('console error', consoleLocation()); }
                        catch(_) {}
                        finally { recordingConsoleError = false; }
                    }
                    return undefined;
                },
            });
        }
        page.addEventListener('error', event => {
            if(typeof event.message !== 'string') return;
            // Error messages and promise values can echo form or provider payloads.
            recordError('window error', {
                name:errorName(event.error, page),
                source:scriptPath(event.filename), line:number(event.lineno), column:number(event.colno),
            });
        });
        page.addEventListener('unhandledrejection', event => {
            recordError('unhandled rejection', {
                name:errorName(event.reason, page),
            });
        });
        if(typeof page.fetch === 'function'){
            const fetch = page.fetch;
            page.fetch = function(input){
                const response = Reflect.apply(fetch, this, arguments);
                const path = requestPath(page, input);
                if(!path) return response;
                return response.then(result => {
                    if(!result.ok) recordError('fetch', {path, status:result.status});
                    return result;
                }, error => {
                    if(errorName(error, page) !== 'AbortError') recordError('fetch', {path, status:'network error'});
                    throw error;
                });
            };
        }
        return state;
    }

    function describeFailure(log){
        if(!log) return undefined;
        log = failureFeedback.withRunDetails(log);
        const diagnostics = log.diagnostics || {};
        const failedTasks = Array.isArray(log.tasks) ? log.tasks.filter(task => task?.status === 'failed') : [];
        const primary = failedTasks[0];
        const summary = log.errorDetail || log.error_detail || primary?.errorDetail || primary?.error || primary || log;
        return {
            logId:identifier(log.id), runId:identifier(log.generationRunId || log.runId),
            nodeId:identifier(log.nodeId), nodeType:identifier(log.nodeType),
            status:log.status === 'partial' ? 'partial' : 'failed',
            createdAt:number(log.createdAt), durationMs:number(log.runMs || log.durationMs),
            providerId:identifier(log.request?.provider_id || diagnostics.provider_id || summary.providerId || primary?.providerId),
            model:text(diagnostics.parameters?.model) || text(log.request?.model) || text(log.model),
            outputCount:number(log.request?.n || log.request?.count || log.totalCount),
            // Single server runs can fail without spawning any child tasks.
            failedCount:number(log.failedCount || failedTasks.length || (log.status === 'failed' ? 1 : 0)),
            requestFingerprint:identifier(log.requestHash || diagnostics.request_fingerprint),
            ...describeError(summary, log, diagnostics.http_status || diagnostics.status_code || primary?.httpStatus),
            tasks:failedTasks.slice(0, 8).map(task => ({
                index:number(task.index),
                localTaskId:identifier(task.localTaskId || task.local_task_id || task.taskId),
                upstreamTaskId:identifier(task.upstreamTaskId || task.upstream_task_id),
                ...describeError(task.errorDetail || task.error || task, task, task.httpStatus),
            })),
        };
    }

    function describeError(raw, fallback, status){
        const error = typeof raw === 'string' ? {technicalError:raw} : raw;
        const technical = [error.technicalError, error.technical_error, error.error, fallback.error]
            .find(value => typeof value === 'string' && value) || '';
        const observedStatus = /\b(?:HTTP(?: error)?|(?:Client|Server) error ['"])\s*([45]\d\d)\b/i.exec(technical)?.[1];
        const httpStatus = number(error.httpStatus || error.http_status || error.status_code || status || observedStatus);
        const errorCode = identifier(error.errorCode || error.error_code || fallback.errorCode || fallback.diagnostics?.upstream_error_code);
        const classified = failureFeedback.classify({technicalError:technical, httpStatus, errorCode});
        const category = !failureFeedback.isMediaFailure(classified.category)
            && !['monthly_spending_cap','local_cli_timeout'].includes(classified.category)
            && classified.errorCode !== 'duplicate_parameter'
            && failureFeedback.rules.some(rule => rule.category === error.category)
            ? error.category : classified.category;
        return {category, httpStatus, errorCode:errorCode || identifier(classified.errorCode)};
    }

    function environment(page){
        const nav = page.navigator;
        const ua = nav.userAgent || '';
        const platform = nav.userAgentData?.platform || nav.platform || '';
        const ios = /iPhone|iPad|iPod/i.test(ua) || (platform === 'MacIntel' && nav.maxTouchPoints > 1);
        const os = ios ? 'iOS' : /Android/i.test(ua) ? 'Android' : /CrOS/i.test(ua) ? 'ChromeOS'
            : /Win/i.test(platform) ? 'Windows' : /Mac/i.test(platform) ? 'macOS'
                : /Linux/i.test(platform) ? 'Linux' : platform;
        const version = name => ua.match(new RegExp('(?:' + name + ')/([\\d.]+)'))?.[1];
        const chromium = version('Chrome|Chromium');
        const firefox = version('Firefox|FxiOS');
        const webkit = version('AppleWebKit');
        const browser = version('Edg|EdgA|EdgiOS') ? 'Edge' : version('OPR') ? 'Opera'
            : chromium || version('CriOS') ? 'Chrome' : firefox ? 'Firefox'
                : version('Version') && webkit ? 'Safari' : '';
        const browserVersion = version('Edg|EdgA|EdgiOS|OPR') ||
            chromium || version('CriOS') || firefox || version('Version');
        const engine = !ios && chromium ? 'Blink ' + chromium.split('.')[0]
            : !ios && firefox ? 'Gecko ' + firefox : webkit ? 'WebKit ' + webkit : '';
        return {
            path:page.location.pathname, language:page.document.documentElement.lang,
            theme:page.document.documentElement.dataset.uiTheme,
            os, platform, browser:{name:browser, version:browserVersion, engine, userAgent:ua},
            screen:{width:page.screen.width, height:page.screen.height},
            window:{width:page.outerWidth, height:page.outerHeight},
            viewport:{width:page.innerWidth, height:page.innerHeight},
            dpr:page.devicePixelRatio,
        };
    }

    function snapshot({page=window, identity, canvas, failure, recentFailures=[]}={}){
        page = sameOriginPage(page);
        const shell = observe().events();
        const child = page !== window ? observe(page).events() : {actions:[], errors:[]};
        return safeObject({
            ...identity,
            environment:environment(page),
            canvas,
            reportedFailure:failure,
            recentActions:shell.actions.concat(child.actions).sort((a,b) => a.at.localeCompare(b.at)).slice(-40),
            recentErrors:shell.errors.concat(child.errors).sort((a,b) => a.at.localeCompare(b.at)).slice(-16),
            recentGenerationFailures:recentFailures.slice(0, 6),
        });
    }

    function localIdentity(){
        const parent = sameOriginPage(window.parent);
        const user = window.__IC_USER || parent.__IC_USER;
        return {
            app:lastApp || {version:text(window.__IC_VERSION || parent.__IC_VERSION || window.document.documentElement.dataset.version)},
            account:user ? {username:text(user.username), role:identifier(user.role)} : undefined,
        };
    }

    async function readJson(path){
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 1800);
        try {
            const response = await window.fetch(path, {cache:'no-store', credentials:'same-origin', signal:controller.signal});
            return response.ok ? await response.json() : null;
        } catch(_) {
            return null;
        } finally {
            clearTimeout(timeout);
        }
    }

    async function loadIdentity(){
        const identity = localIdentity();
        const [info, session] = await Promise.all([
            readJson('/api/app-info'),
            identity.account ? null : readJson('/api/auth/me'),
        ]);
        if(info){
            identity.app = lastApp = {
                version:text(info.version) || identity.app.version,
                frontend_revision:identifier(info.frontend_revision),
            };
        }
        if(session?.user) identity.account = {username:text(session.user.username), role:identifier(session.user.role)};
        return identity;
    }

    window.StudioFeedbackDiagnostics = Object.freeze({
        observe, record:observe().record, describeFailure, snapshot, localIdentity, loadIdentity,
    });
})();
