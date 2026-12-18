const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {spawnSync} = require('node:child_process');
const {test} = require('node:test');

function loadFeedback(scripts=[], globals={}){
    const context = vm.createContext({
        Blob, TextEncoder, URL, AbortController, setTimeout, clearTimeout,
        location:new URL('http://reroll.test/static/smart-canvas.html?id=canvas-7'),
        document:{addEventListener(){}, documentElement:{dataset:{uiTheme:'dark'}, lang:'en'}},
        addEventListener(){},
        navigator:{platform:'MacIntel', userAgent:'Macintosh AppleWebKit/537.36 Chrome/150.0.0.0'},
        screen:{width:1440, height:900}, innerWidth:1200, innerHeight:800, devicePixelRatio:2,
        ...globals,
    });
    context.window = context;
    for(const script of ['smart-canvas/generation-failure-feedback.js', ...scripts]){
        const file = path.join(__dirname, '../static/js', script);
        vm.runInContext(fs.readFileSync(file, 'utf8'), context, {filename:file});
    }
    return context;
}

test('shared redaction removes secrets from nested diagnostics and handwritten text', () => {
    const {safeText, safeObject} = loadFeedback().SmartCanvasModules.generationFailureFeedback;
    const text = [
        'HTTP 429. Bearer demo-bearer-value',
        '{"x-api-key":"demo-header-value", "accessToken":"demo-access-value"}',
        'Cookie: session=demo-session-value; another=demo-second-cookie',
        'Set-Cookie: app=demo-set-cookie; Path=/; HttpOnly',
        'Cookie: "pref"=demo-quoted-cookie;\n  another=demo-folded-cookie',
        'Bearer "demo-quoted-bearer"',
        'Authorization: Basic demo-basic-value',
        'GET /api/demo?%61pi_key=demo-query-value&sig=demo-signature-value',
        'GET /api/demo?flag&%61pi_key%3Ddemo-encoded-key',
        'For url https://name:demo-url-value@example.invalid/task?secret=demo-url-secret',
        'Open /Volumes/Private Workspace/demo-mac-file.png',
        'Open C:/Users/Test User/demo-windows-file.jpg',
        'Open \\\\server\\share\\demo-network-file.webp',
    ].join('\n');
    const redacted = safeText(text);
    assert.doesNotMatch(redacted, /demo-[\w-]+/);
    assert.match(redacted, /HTTP 429/);
    assert.match(redacted, /GET \/api\/demo/);
    assert.equal(safeText(redacted), redacted);
    const diagnostic = JSON.stringify(safeObject({
        connection: {cookie:'demo-structured-cookie', password:'demo-password', error:text},
        request: {url:'https://example.invalid/?test=demo-structured-url', status:429},
    }));
    assert.doesNotMatch(diagnostic, /demo-[\w-]+/);
    assert.match(diagnostic, /"status":429/);
});

test('automatic context keeps bounded actions, exact run identifiers and metadata only', () => {
    const page = loadFeedback(['feedback-diagnostics.js']);
    const observer = page.StudioFeedbackDiagnostics;
    for(let index = 1; index <= 50; index++) observer.record('canvas', 'action ' + index);
    const failure = observer.describeFailure({
        id:'log-current', generationRunId:'run-current', status:'partial',
        prompt:'private prompt', request:{prompt:'private prompt', n:2, api_key:'private key'},
        refs:[{name:'private reference'}],
        tasks:[{status:'failed', localTaskId:'current-task', errorDetail:{
            httpStatus:429, errorCode:'rate_limit', technicalError:'private prompt',
        }}],
    });
    const snapshot = observer.snapshot({failure, canvas:{canvasId:'canvas-7', nodeCount:3}});
    assert.equal(snapshot.environment.path, '/static/smart-canvas.html');
    assert.equal(snapshot.environment.browser.engine, 'Blink 150');
    assert.equal(snapshot.canvas.canvasId, 'canvas-7');
    assert.equal(snapshot.recentActions.length, 40);
    assert.equal(snapshot.recentActions.at(0).action, 'action 11');
    assert.equal(snapshot.recentActions.at(-1).action, 'action 50');
    assert.equal(snapshot.reportedFailure.runId, 'run-current');
    assert.equal(snapshot.reportedFailure.tasks[0].localTaskId, 'current-task');
    assert.equal(snapshot.reportedFailure.tasks[0].httpStatus, 429);
    assert.equal(snapshot.reportedFailure.httpStatus, 429);
    assert.doesNotMatch(JSON.stringify(snapshot), /private (prompt|reference|key)|[?]id=/);
});

test('a recovered generation failure reports the model from the task diagnostics', () => {
    const {StudioFeedbackDiagnostics:diagnostics} = loadFeedback(['feedback-diagnostics.js']);
    const failure = diagnostics.describeFailure({
        id:'log-recovered', generationRunId:'run-recovered', status:'failed',
        model:'API Image', request:{model:''},
        diagnostics:{
            provider_id:'local-provider', http_status:422, parameters:{model:'local-image-v1'},
            prompt:'private restored prompt',
        },
    });
    const report = diagnostics.snapshot({failure}).reportedFailure;
    assert.equal(report.runId, 'run-recovered');
    assert.equal(report.model, 'local-image-v1');
    assert.equal(report.httpStatus, 422);
    assert.doesNotMatch(JSON.stringify(report), /private restored prompt/);
});

test('a single failed server run with no child tasks keeps its count and HTTP status', () => {
    const {StudioFeedbackDiagnostics:diagnostics} = loadFeedback(['feedback-diagnostics.js']);
    const failure = diagnostics.describeFailure({
        runId:'run-image', status:'failed', request:{count:1}, tasks:[],
        diagnostics:{provider_id:'gemini',status_code:400},
        error:'Gemini HTTP 400 INVALID_ARGUMENT · Unable to process an image.',
    });
    assert.equal(failure.failedCount,1);
    assert.equal(failure.outputCount,1);
    assert.equal(failure.httpStatus,400);
    assert.equal(failure.errorCode,'INVALID_ARGUMENT');
    assert.equal(failure.category,'invalid_parameter');
    assert.doesNotMatch(JSON.stringify(failure),/Unable to process/);
    assert.equal(failure.tasks.length,0);
    const maskFailure = diagnostics.describeFailure({
        status:'failed', failedCount:0, tasks:[],
        error:'Gemini HTTP 400 INVALID_ARGUMENT · Mask image (1533x2735) exceeds the maximum 2K size for masked editing.',
    });
    assert.equal(maskFailure.failedCount,1);
    assert.equal(maskFailure.category,'repair_mask_too_large');
    assert.equal(maskFailure.httpStatus,400);
    assert.doesNotMatch(JSON.stringify(maskFailure), /1533x2735/);
});

test('upload timeouts use a readable notification and keep the original error in the report', () => {
    const feedback = loadFeedback().SmartCanvasModules.generationFailureFeedback;
    const technicalError = 'provider_network_timeout: WriteTimeout';
    const alert = feedback.aggregate([{status:'failed',technicalError}]);
    assert.equal(alert.reasons[0].category,'network_timeout');
    assert.match(alert.message,/network_timeout\.upload\.description/);
    assert.doesNotMatch(alert.message,/WriteTimeout/);
    assert.match(feedback.diagnosticReport({status:'failed',error:technicalError}),/WriteTimeout/);
    assert.equal(feedback.classify({technicalError:'ReadTimeout'}).titleKey,'smart.error.network_timeout.title');
});

test('Antigravity local waits stay distinct from gateway timeouts in alerts and saved failures', () => {
    const page = loadFeedback(['feedback-diagnostics.js']);
    const feedback = page.SmartCanvasModules.generationFailureFeedback;
    for (const technicalError of ['Antigravity CLI 执行超时。可设置 GEMINI_CLI_TIMEOUT 增大等待时间。',
        'Antigravity CLI 本地等待超时（900 秒）。任务结果未知，请先检查是否已生成。']) {
        const error = {httpStatus:504, technicalError, category:'network_timeout'};
        assert.equal(feedback.classify(error).retryability, 'unknown');
        assert.equal(feedback.localize(error).category, 'local_cli_timeout');
        assert.match(feedback.aggregate([{status:'failed',...error}]).message,/local_cli_timeout\.description/);
        const failure = page.StudioFeedbackDiagnostics.describeFailure({tasks:[{status:'failed',errorDetail:error}]});
        assert.equal(failure.category,'local_cli_timeout');
        assert.equal(failure.tasks[0].category,'local_cli_timeout');
    }
    assert.equal(feedback.classify({httpStatus:504,technicalError:'Gateway timeout'}).category,'network_timeout');
});

test('a recovered layer failure keeps the actual parameters and elapsed time without claiming cancellation', () => {
    const page = loadFeedback(['feedback-diagnostics.js']);
    const feedback = page.SmartCanvasModules.generationFailureFeedback;
    const technicalError = '图层拆分底图校验失败（base_transparency）：Background layer must be opaque';
    const error = {technicalError, httpStatus:409, category:'cancelled_or_replaced'};
    const task = {status:'failed', runMs:890573.96698, errorDetail:error};
    const log = {status:'failed', runMs:0, durationMs:0, tasks:[task],
        request:{provider_id:'', model:'', size:''},
        diagnostics:{provider_id:'gemini-cli',parameters:{model:'auto', resolution_tier:'2K', prompt:'private prompt'}}};
    const report = feedback.diagnosticReport(log);
    assert.match(report,/smart.diagnosticDuration: 890574 ms/);
    assert.match(report,/"provider_id":"gemini-cli".*"model":"auto".*"size":"2K"/);
    assert.doesNotMatch(report,/cancelled_or_replaced|private prompt/);
    assert.equal(feedback.classify({technicalError,httpStatus:502}).category,'layer_output_invalid');
    const failure = page.StudioFeedbackDiagnostics.describeFailure(log);
    assert.equal(failure.category,'layer_output_invalid');
    assert.equal(failure.durationMs,890574);
    assert.equal(feedback.classify({technicalError:'用户取消了生成任务以立即重启',httpStatus:409}).category,'cancelled_or_replaced');
});

test('repair failures explain blocked downloads and invalid patches without suggesting a new job', () => {
    const page = loadFeedback(['feedback-diagnostics.js']);
    const feedback = page.SmartCanvasModules.generationFailureFeedback;
    for(const category of ['repair_download_blocked','repair_download_failed','repair_result_dimensions','repair_result_invalid']){
        const error = {technicalError:category, httpStatus:502, category:'provider_internal_error'};
        assert.equal(feedback.localize(error).category,category);
        const log = {status:'failed', tasks:[{status:'failed',errorDetail:error}]};
        assert.equal(page.StudioFeedbackDiagnostics.describeFailure(log).category,category);
        assert.match(feedback.aggregate(log.tasks).message, new RegExp(category + '.description'));
    }
});

test('layer downloads and file formats have distinct alerts, including saved runs', () => {
    const page = loadFeedback(['feedback-diagnostics.js']);
    const feedback = page.SmartCanvasModules.generationFailureFeedback;
    for(const [technicalError,category] of [
        ['layer_source_invalid: 无法读取分层原图，任务未提交','layer_source_invalid'],
        ['layer_submission_unknown: 65535 未确认分层任务','layer_submission_unknown'],
        ['layer_task_failed: 65535 分层任务失败','layer_task_failed'],
        ['layer_output_invalid: response_incomplete','layer_output_invalid'],
        ['图层拆分底图校验失败（download_failed）：image_download_failed','layer_download_failed'],
        ['图层拆分底图校验失败（layer_download_blocked）：Blocked','layer_download_blocked'],
        ['第 1 个图层下载或校验失败（layer_download_failed）：HTTP 403','layer_download_failed'],
        ['第 1 个图层下载或校验失败（layer_mime）：Expected PNG','layer_format_invalid'],
        ['第 1 个图层下载或校验失败（alpha_transparency_required）：Invalid alpha','layer_output_invalid'],
    ]){
        const error = {technicalError, httpStatus:502, category:'layer_output_invalid'};
        assert.equal(feedback.localize(error).category, category);
        assert.ok(feedback.aggregate([{status:'failed',...error}]).message.includes(category + '.description'));
        const log = {status:'failed',tasks:[{status:'failed',errorDetail:error}]};
        const failure = page.StudioFeedbackDiagnostics.describeFailure(log);
        assert.equal(failure.category,category);
        assert.equal(failure.tasks[0].category,category);
        assert.ok(feedback.diagnosticReport(log).includes(category));
    }
    assert.equal(feedback.classify({technicalError:'image_download_failed',httpStatus:502}).category,'provider_internal_error');
});

test('Antigravity accounts switched off are distinct from cancelled jobs and quota errors', () => {
    const feedback = loadFeedback().SmartCanvasModules.generationFailureFeedback;
    const technicalError = 'Antigravity CLI 账号已全部停用，请在模型供应商中启用一个账号。';
    const result = feedback.classify({httpStatus:409, technicalError});
    assert.equal(result.titleKey, 'smart.error.agy_accounts_disabled.title');
    assert.equal(result.retryability, 'modify_then_retry');
    const alert = feedback.aggregate([{status:'failed',technicalError}]);
    assert.match(alert.message,/agy_accounts_disabled\.description/);
});

test('Antigravity account exhaustion points to CLI settings and keeps raw details in diagnostics', () => {
    const feedback = loadFeedback(['feedback-diagnostics.js']).SmartCanvasModules.generationFailureFeedback;
    const technicalError = 'Antigravity CLI 额度已用尽（RESOURCE_EXHAUSTED · insufficient quota）';
    const result = feedback.classify({httpStatus:429, technicalError});
    assert.equal(result.titleKey, 'smart.error.quota_insufficient.agy.title');
    assert.equal(feedback.classify({httpStatus:429,technicalError:'rate limit'}).category,'rate_limited');
    const alert = feedback.aggregate([{status:'failed',technicalError}]);
    assert.match(alert.message,/quota_insufficient\.agy\.description/);
    assert.doesNotMatch(alert.message,/RESOURCE_EXHAUSTED/);
});

test('a Gemini project spending cap is distinct from temporary rate limits in saved and live errors', () => {
    const page = loadFeedback(['feedback-diagnostics.js']);
    const feedback = page.SmartCanvasModules.generationFailureFeedback;
    const technicalError = 'Gemini HTTP 429 RESOURCE_EXHAUSTED · Your project has exceeded its monthly spending cap. Please go to AI Studio.';
    const log = {status:'failed',tasks:[],error:technicalError,diagnostics:{status_code:429},
        errorDetail:{technicalError,httpStatus:429,category:'rate_limited'}};
    assert.equal(feedback.classify({technicalError}).category,'monthly_spending_cap');
    assert.equal(feedback.classify({technicalError:'Gemini HTTP 429 RESOURCE_EXHAUSTED · Too many requests'}).category,'rate_limited');
    assert.equal(page.StudioFeedbackDiagnostics.describeFailure(log).category,'monthly_spending_cap');
    assert.match(feedback.diagnosticReport(log),/smart.diagnosticCategory: monthly_spending_cap/);
    const alert = feedback.aggregate([{status:'failed',technicalError}]);
    assert.match(alert.message,/monthly_spending_cap\.description/);
    assert.doesNotMatch(alert.message,/RESOURCE_EXHAUSTED/);
});

test('a single OpenAI edit rejection with two references has one failure, a status and an error code', () => {
    const page = loadFeedback(['feedback-diagnostics.js']);
    const feedback = page.SmartCanvasModules.generationFailureFeedback;
    const error = 'OpenAI 图片接口错误（HTTP 400）：' + JSON.stringify({error:{
        type:'invalid_request_error',param:'image',code:'duplicate_parameter',
        message:"Duplicate parameter: 'image'. Use the array syntax instead.",
    }});
    const log = {runId:'run-edit',status:'failed',platform:'openai',model:'gpt-image-2.5-sunburst',
        request:{count:1},refs:[{},{}],tasks:[],error,diagnostics:{status_code:400,request_fingerprint:'a1b2c3'}};
    const result = feedback.classify({technicalError:error});
    assert.equal(result.category,'invalid_parameter');
    assert.equal(result.httpStatus,400);
    assert.equal(result.errorCode,'duplicate_parameter');
    const alert = feedback.aggregate([{status:'failed',technicalError:error}]);
    assert.match(alert.message,/invalid_parameter\.duplicateImage\.description/);
    assert.doesNotMatch(alert.message,/invalid_request_error|Duplicate parameter/);
    const report = feedback.diagnosticReport(log);
    assert.match(report,/smart.diagnosticCounts: 0\/1\/1/);
    assert.match(report,/smart.diagnosticHttpStatus: 400/);
    assert.match(report,/smart.diagnosticErrorCode: duplicate_parameter/);
    assert.match(report,/smart.diagnosticRequestFingerprint: a1b2c3/);
    assert.match(report,/smart.diagnosticReferenceCount: 2/);
    assert.doesNotMatch(report,/smart.diagnosticTasks\s*$/);
    assert.equal(page.StudioFeedbackDiagnostics.describeFailure(log).errorCode,'duplicate_parameter');
    const previous = feedback.classify({httpStatus:502,technicalError:`GPT-Image-2 编辑接口 /images/edits 调用失败：Duplicate parameter: 'image'.`});
    assert.equal(previous.category,'invalid_parameter');
    assert.equal(previous.errorCode,'duplicate_parameter');
    assert.equal(previous.httpStatus,502);
    assert.equal(feedback.localize({...previous,category:'provider_internal_error'}).category,'invalid_parameter');
});

test('diagnostics use stored provider metadata and count child tasks only when present', () => {
    const page = loadFeedback(['feedback-diagnostics.js']);
    const feedback = page.SmartCanvasModules.generationFailureFeedback;
    const log = {status:'failed',tasks:[],error:'Request failed',failedCount:0,totalCount:0,
        diagnostics:{status_code:400,upstream_error_code:'duplicate_parameter'}};
    const report = feedback.diagnosticReport(log);
    assert.match(report,/smart.diagnosticErrorCode: duplicate_parameter/);
    assert.match(report,/smart.diagnosticHttpStatus: 400/);
    assert.match(report,/smart.diagnosticCounts: 0\/1\/1/);
    assert.doesNotMatch(report,/duplicateImage/);
    assert.equal(page.StudioFeedbackDiagnostics.describeFailure(log).errorCode,'duplicate_parameter');
    const success = feedback.diagnosticReport({status:'success',tasks:[],outputs:[{},{}]});
    assert.match(success,/smart.diagnosticCounts: 2\/0\/2/);
    const batch = feedback.diagnosticReport({status:'partial',failedCount:5,
        tasks:[{status:'succeeded'},{status:'failed',technicalError:'ReadTimeout'}]});
    assert.match(batch,/smart.diagnosticCounts: 1\/1\/2/);
    assert.match(batch,/smart.diagnosticTasks\n#1/);
});

test('console-only errors share the bounded history and forward untouched console arguments', () => {
    const listeners = new Map();
    const printed = [];
    const nativeResult = {};
    const nativeConsole = {
        error(...args){
            printed.push({receiver:this, args});
            return nativeResult;
        },
    };
    const page = loadFeedback(['feedback-diagnostics.js'], {
        console:nativeConsole,
        addEventListener(type, listener){ listeners.set(type, listener); },
    });
    const observer = page.StudioFeedbackDiagnostics;
    observer.observe();
    let inspected = false;
    const privateObject = new Proxy({prompt:'unlabeled private prompt'}, {
        get(){ inspected = true; return 'private object field'; },
        getPrototypeOf(){ inspected = true; return Object.prototype; },
        ownKeys(){ inspected = true; return []; },
    });
    const message = 'unlabeled private input and Bearer demo-console-secret';
    assert.equal(page.console.error(message, '%o', privateObject), nativeResult);
    assert.equal(printed.length, 1);
    assert.equal(printed[0].receiver, nativeConsole);
    assert.deepEqual(printed[0].args, [message, '%o', privateObject]);
    assert.equal(inspected, false);
    assert.equal(observer.snapshot().recentErrors[0]?.kind, 'console error');
    assert.equal(observer.snapshot().recentErrors.length, 1);

    listeners.get('unhandledrejection')({reason:{get name(){ inspected = true; return 'TypeError'; }}});
    assert.equal(inspected, false);
    const rejection = observer.snapshot().recentErrors.at(-1);
    assert.equal(rejection.kind, 'unhandled rejection');
    assert.equal(rejection.name, 'Error');
    for(let index = 0; index < 18; index++) page.console.error(message, privateObject);
    assert.equal(printed.length, 19);
    assert.equal(inspected, false);
    const latest = observer.snapshot().recentErrors;
    assert.equal(latest.length, 16);
    assert.ok(latest.every(error => error.kind === 'console error'));
    assert.doesNotMatch(JSON.stringify(latest), /unlabeled private|private object field|demo-console-secret/);
});

const labels = {
    'feedback.bug':'Bug report', 'feedback.suggestion':'Feature suggestion',
    'feedback.type':'Type', 'feedback.diagnostics':'Diagnostics',
    'feedback.screenshots':'Screenshots', 'feedback.screenshot':'Screenshot {number}',
};
const tr = key => labels[key] || key;

test('diagnostics are redacted in preview and excluded from opt-out Markdown', async () => {
    const report = loadFeedback(['feedback-report.js']).StudioFeedbackReport;
    const request = {
        kind:'suggestion', title:'A shorter workflow', body:'Please keep the menu open.\nAPI key: demo-manual-key',
        diagnostics:{app:{version:'demo-private-version'}, events:[{error:'Bearer demo-diagnostic-token', status:403}]},
    };
    const preview = report.previewDiagnostics(request.diagnostics);
    assert.match(preview, /"status": 403/);
    assert.doesNotMatch(preview, /demo-diagnostic-token/);
    const copy = report.markdown(request, tr);
    assert.match(copy, /^# A shorter workflow\n/);
    assert.match(copy, /Feature suggestion/);
    assert.ok(copy.includes(preview));
    assert.doesNotMatch(copy, /demo-manual-key|demo-diagnostic-token/);

    request.includeDiagnostics = false;
    const download = await report.downloadFile(request, tr, new Date('2026-12-12T02:03:04Z'));
    assert.equal(download.filename, 'reroll-feedback-2026-12-12T02-03-04Z.md');
    assert.equal(await download.blob.text(), report.markdown(request, tr));
    assert.doesNotMatch(await download.blob.text(), /Diagnostics|demo-private-version|403|demo-manual-key/);
});

test('ZIP downloads contain readable Markdown and image files matching their bytes', async () => {
    const report = loadFeedback(['feedback-report.js']).StudioFeedbackReport;
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jffkAAAAASUVORK5CYII=', 'base64');
    const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
    const screenshots = await Promise.all([
        report.readScreenshot(new Blob([png], {type:'image/jpeg'})),
        report.readScreenshot(new Blob([gif])),
    ]);
    assert.equal(screenshots[0].blob.type, 'image/png');
    assert.equal(await report.readScreenshot(new Blob(['<svg/>'], {type:'image/png'})), null);
    const download = await report.downloadFile({
        title:'中文标题', body:'A local export', screenshots, includeDiagnostics:false,
        diagnostics:{canvasId:'demo-excluded-canvas'},
    }, tr, new Date('2026-12-12T02:03:04Z'));
    assert.equal(download.filename, 'reroll-feedback-2026-12-12T02-03-04Z.zip');
    const archive = Buffer.from(await download.blob.arrayBuffer());
    const extract = spawnSync(process.env.PYTHON || 'python3', ['-c', `
import base64, io, json, sys, zipfile
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as report:
    assert report.testzip() is None
    print(json.dumps({name: base64.b64encode(report.read(name)).decode() for name in report.namelist()}))
`], {input:archive, encoding:'utf8'});
    assert.equal(extract.status, 0, extract.error?.message || extract.stderr);
    const files = JSON.parse(extract.stdout);
    assert.deepEqual(Object.keys(files), ['report.md', 'screenshots/1.png', 'screenshots/2.gif']);
    assert.deepEqual(Buffer.from(files['screenshots/1.png'], 'base64'), png);
    assert.deepEqual(Buffer.from(files['screenshots/2.gif'], 'base64'), gif);
    const markdown = Buffer.from(files['report.md'], 'base64').toString('utf8');
    assert.match(markdown, /中文标题/);
    assert.match(markdown, /!\[Screenshot 1\]\(screenshots\/1\.png\)/);
    assert.match(markdown, /!\[Screenshot 2\]\(screenshots\/2\.gif\)/);
    assert.doesNotMatch(markdown, /Diagnostics|demo-excluded-canvas/);
});
