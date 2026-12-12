const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const {test} = require('node:test');

test('a claimed request stops offering wait/cancel while generation is in flight', async () => {
    const sent = [];
    let runs = 0;
    let finish;
    const modules = {
        canvasPersistence: {sendPresence: message => sent.push(message), online: () => false, synced: async () => {}},
        generationRun: {run: async () => { runs++; await new Promise(resolve => { finish = resolve; }); }},
    };
    vm.runInNewContext(fs.readFileSync('static/js/smart-canvas/agent-editor.js', 'utf8'), {
        window: {SmartCanvasModules: modules, addEventListener() {}},
        document: {addEventListener() {}},
        setInterval() {}, setTimeout() {}, render() {}, toast() {},
    });
    const editor = modules.agentEditor;
    editor.receive({type:'agent_run_requests', requests:[{id:'request', node_id:'task', state:'queued'}]});
    assert.equal(editor.waiting('task'), true);
    assert.equal(sent[0].type, 'agent_run_claim');
    const claim = {type:'agent_run_claim', id:'request', node_id:'task', state:'claimed', claimed:true};
    editor.receive(claim);
    await new Promise(setImmediate);
    assert.equal(runs, 1);
    assert.equal(editor.waiting('task'), false);
    editor.receive(claim);
    await new Promise(setImmediate);
    assert.equal(runs, 1, 'renewal acknowledgement must not submit twice');
    finish();
    await new Promise(setImmediate);
    await new Promise(setImmediate);
});

function agentEditorHarness(run) {
    const sent = [], errors = [];
    const modules = {
        canvasPersistence: {sendPresence: message => sent.push(message), online: () => false, synced: async () => {}},
        generationRun: {run},
    };
    vm.runInNewContext(fs.readFileSync('static/js/smart-canvas/agent-editor.js', 'utf8'), {
        window: {SmartCanvasModules: modules, addEventListener() {}, StudioI18n: {t: key => key}},
        document: {addEventListener() {}},
        setInterval() {}, setTimeout() {}, render() {}, toast: message => errors.push(message),
    });
    const editor = modules.agentEditor;
    return {
        editor, sent, errors,
        queue(id = 'request', nodeId = 'task') {
            editor.receive({type:'agent_run_requests', requests:[{id, node_id:nodeId, state:'queued'}]});
        },
        reply(id = 'request', nodeId = 'task', fields = {}) {
            editor.receive({type:'agent_run_claim', id, node_id:nodeId, state:'claimed', claimed:true, ...fields});
        },
    };
}

test('completed Agent requests ignore late renewal replies, stale queues and reconnect replays', async () => {
    let runs = 0;
    const h = agentEditorHarness(async options => { runs++; options.onAccepted(); });
    h.queue(); h.reply();
    await new Promise(setImmediate);
    assert.equal(runs, 1);
    assert.equal(h.sent.at(-1).type, 'agent_run_report');
    assert.equal(h.sent.at(-1).submitted, true);

    // Old servers use the claim message for renewals. It can arrive after the
    // run's finally block, before the server receives its completion report.
    h.reply();
    h.reply('request', 'task', {type:'agent_run_status'});
    await new Promise(setImmediate);
    assert.equal(runs, 1, 'a late renewal reply must not create a second output');
    h.editor.reconnect(); h.queue(); h.reply();
    await new Promise(setImmediate);
    assert.equal(runs, 1, 'reconnect must retain consumed request identities');
    assert.equal(h.editor.waiting('task'), false);
    assert.equal(h.sent.filter(message => message.type === 'agent_run_claim').length, 1);

    h.queue('new-request'); h.reply('new-request');
    await new Promise(setImmediate);
    assert.equal(runs, 2, 'a new explicitly requested run on the same node still executes');
});

test('only a matching outstanding claim can start generation; status replies cannot grant it', async () => {
    const runs = [];
    const h = agentEditorHarness(async options => { runs.push(options.nodeId); options.onAccepted(); });
    h.reply();
    await new Promise(setImmediate);
    assert.deepEqual(runs, [], 'unsolicited claims do not execute');
    h.queue();
    h.reply('request', 'other-task');
    h.reply('request', 'task', {type:'agent_run_status'});
    await new Promise(setImmediate);
    assert.deepEqual(runs, [], 'wrong node and renewal status cannot consume the real claim');
    h.reply(); h.reply();
    await new Promise(setImmediate);
    assert.deepEqual(runs, ['task']);
});

test('a queued claim denied by concurrency limits can be claimed on the next queue update', async () => {
    let runs = 0;
    const h = agentEditorHarness(async options => { runs++; options.onAccepted(); });
    h.queue(); h.reply('request', 'task', {claimed:false, state:'queued'});
    await new Promise(setImmediate);
    assert.equal(runs, 0);
    h.queue(); h.reply();
    await new Promise(setImmediate);
    assert.equal(runs, 1);
    assert.equal(h.sent.filter(message => message.type === 'agent_run_claim').length, 2);
});

test('a cancellation status retires an outstanding claim before its late grant arrives', async () => {
    let runs = 0;
    const h = agentEditorHarness(async () => { runs++; });
    h.queue();
    h.reply('request', 'task', {type:'agent_run_status', state:'cancelled', claimed:false});
    assert.equal(h.editor.waiting('task'), false);
    h.reply(); h.queue(); h.reply();
    await new Promise(setImmediate);
    assert.equal(runs, 0);
    assert.equal(h.sent.filter(message => message.type === 'agent_run_claim').length, 1);
});

test('validation failure is reported once and stale replies cannot automatically retry it', async () => {
    let runs = 0;
    const h = agentEditorHarness(async options => {
        runs++;
        if (runs === 1) throw Error('preflight failed');
        options.onLocalAccepted();
    });
    h.queue(); h.reply();
    await new Promise(setImmediate);
    assert.equal(h.sent.at(-1).submitted, false);
    assert.equal(h.errors.length, 1);
    h.reply(); h.queue(); h.reply();
    await new Promise(setImmediate);
    assert.equal(runs, 1);
    h.queue('retry-request'); h.reply('retry-request');
    await new Promise(setImmediate);
    assert.equal(runs, 2);
    assert.equal(h.sent.at(-1).submitted, true);
});

function accessHarness({origin = 'http://127.0.0.1:4317', addresses = [], enabled = true} = {}) {
    const copied = [], reads = [], decisions = [], events = {};
    const fields = {'#agent-save-status': {innerHTML: ''}, '#agent-device-code': {value: ''}};
    let dictionary, language = 'zh', dialog;
    let expiresAt = 0;
    const window = {
        location: {origin},
        StudioI18n: {register(bundle) { dictionary = bundle; }, t(key) { return dictionary[key]?.[language] || key; },
            format(key, values) { return this.t(key).replace(/\{([^{}]+)\}/g, (match, name) => values[name] ?? match); }},
        addEventListener(key, listener) { events[key] = listener; },
    };
    const context = {
        window, URL, navigator: {clipboard: {async writeText(value) { copied.push(value); }}},
        document: {body: {appendChild() {}}, createElement: () => dialog = {
            listeners: {}, setAttribute() {}, addEventListener(type, listener) { this.listeners[type] = listener; },
            querySelector: query => fields[query] || null, async show() { this.open = true; },
        }},
        customElements: {get() {}, whenDefined: async () => {}}, setTimeout() {}, clearTimeout() {},
        fetch: async (path, options) => {
            reads.push([path, options.method]);
            if (path.endsWith('/code')) {
                expiresAt = Date.now() / 1000 + 300;
                return {ok: true, json: async () => ({code: 'rp_0123456789abcdABCDEFGHIJKLMNOPQR', expires_at: expiresAt})};
            }
            if (path.endsWith('/decision')) {
                const decision = JSON.parse(options.body);
                decisions.push(decision);
                if (decision.approve) expiresAt = 0;
                return {ok: true, json: async () => ({state: decision.approve ? 'approved' : 'denied'})};
            }
            return {ok: true, json: async () => path.endsWith('/me') ? {user: {role: 'designer'}}
                : path.endsWith('/agent-pairings') ? {requests: expiresAt ? [{expires_at: expiresAt}] : []}
                : {enabled, concurrency: 3, confirmation: false, lan_addresses: addresses, tokens: [{name: 'Private name'}]}};
        },
    };
    vm.createContext(context);
    for (const file of ['i18n/preferences.js', 'agent-access.js']) vm.runInContext(fs.readFileSync('static/js/' + file, 'utf8'), context);
    return {copied, reads, decisions, fields, show: window.openAgentAccess,
        get html() { return dialog.innerHTML; },
        lang(value) { language = value; events['studio-lang-change'](); },
        hide() { dialog.open = false; dialog.listeners['ic-after-hide'](); },
        mode(value) { return dialog.listeners['ic-change']({target: {id: 'agent-install-mode'}, detail: {value}}); },
        click(action) { return dialog.listeners.click({target: {closest: () => ({dataset: {action}})}}); },
    };
}

test('installation copies localized prompts for the selected local or LAN service', async () => {
    const h = accessHarness({addresses: ['http://192.168.1.25:4317']});
    await h.show();
    assert.match(h.html, /复制安装 Prompt/);
    assert.doesNotMatch(h.html, /Private name/);
    await h.click('copy-prompt');
    assert.match(h.copied[0], /请.*安装.*Reroll/);
    const posix = url => `(set -o pipefail && curl -fsSL ${url}/api/agent/installer/install.sh | bash) && export PATH="$HOME/.local/bin:$PATH"`;
    assert.ok(h.copied[0].split('\n').includes(posix('http://127.0.0.1:4317')), 'the local command configures the calling shell');
    assert.match(h.copied[0], /reroll doctor --target http:\/\/127\.0\.0\.1:4317/);
    h.mode('lan');
    h.lang('en');
    assert.match(h.html, /LAN colleague/);
    await h.click('copy-prompt');
    assert.match(h.copied[1], /Install the Reroll CLI/);
    assert.ok(h.copied[1].split('\n').includes(posix('http://192.168.1.25:4317')), 'the LAN command configures the calling shell');
    assert.match(h.copied[1], /irm http:\/\/192\.168\.1\.25:4317\/api\/agent\/installer\/install\.ps1 \| iex/);
    assert.match(h.copied[1], /curl\.exe -fsSLO http:\/\/192\.168\.1\.25:4317\/api\/agent\/installer\/install\.bat/);
    assert.match(h.copied[1], /SKILL\.md/);
    assert.match(h.copied[1], /reroll login/);
    assert.doesNotMatch(h.copied[1], /127\.0\.0\.1|localhost|Private name/);
});

test('LAN mode refuses loopback fallbacks and only issues pairing codes on request', async () => {
    const unavailable = accessHarness({addresses: ['http://127.0.0.1:4317']});
    await unavailable.show();
    unavailable.mode('lan');
    assert.match(unavailable.html, /未检测到/);
    await unavailable.click('copy-prompt');
    assert.deepEqual(unavailable.copied, []);
    assert.equal(unavailable.reads.some(([path]) => path.endsWith('/code')), false);
    unavailable.mode('local');
    await unavailable.click('pair-code');
    assert.match(unavailable.html, /rp_0123456789abcdABCDEFGHIJKLMNOPQR/);
    assert.equal(unavailable.reads.filter(([path, method]) => path.endsWith('/code') && method === 'POST').length, 1);
    await unavailable.click('copy-prompt');
    assert.doesNotMatch(unavailable.copied[0], /rp_0123456789/);
});

test('the initiating account can reopen the dialog and explicitly approve a device code', async () => {
    const h = accessHarness();
    await h.show();
    assert.doesNotMatch(h.html, /data-action="approve-device"/);
    await h.click('pair-code');
    assert.match(h.html, /终端显示的设备确认码/);
    assert.equal(h.decisions.length, 0);
    h.hide();
    await h.show();
    assert.match(h.html, /data-action="approve-device"/);
    assert.doesNotMatch(h.html, /rp_0123456789/);
    await h.click('approve-device');
    assert.equal(h.decisions.length, 0);
    h.fields['#agent-device-code'].value = '1111-2222-3333-4444';
    await h.click('deny-device');
    assert.deepEqual(h.decisions[0], {device_code: '1111-2222-3333-4444', approve: false});
    assert.match(h.html, /data-action="approve-device"/);
    h.fields['#agent-device-code'].value = 'AAAA-BBBB-CCCC-DDDD';
    await h.click('approve-device');
    assert.deepEqual(h.decisions[1], {device_code: 'AAAA-BBBB-CCCC-DDDD', approve: true});
    assert.match(h.html, /设备已确认/);
    assert.doesNotMatch(h.html, /data-action="approve-device"/);
});

test('autosave serializes edits, retains failed changes across closing, and retries the latest values', async () => {
    const writes=[], releases=[];
    const status={innerHTML:''};
    let dialog, failed=false;
    let stored={enabled:true,concurrency:2,confirmation:false};
    const window={StudioI18n:{t:key=>key},addEventListener(){}};
    vm.runInNewContext(fs.readFileSync('static/js/agent-access.js','utf8'),{
        window,document:{createElement:()=>dialog={listeners:{},setAttribute(){},addEventListener(k,fn){this.listeners[k]=fn;},querySelector:s=>s==='#agent-save-status'?status:null,async show(){this.open=true;},async hide(){this.open=false;}},body:{appendChild(){}}},
        customElements:{whenDefined:async()=>{}},
        fetch:async(path,options)=>{
            if(options.method==='PATCH') {
                const values=JSON.parse(options.body);writes.push(values);
                await new Promise(resolve=>releases.push(resolve));
                if(failed)return {ok:false,json:async()=>({code:'failed'})};
                stored={...stored,...values};
            }
            return {ok:true,json:async()=>path.endsWith('/me')?{user:{role:'admin'}}:{...stored}};
        },
    });
    await window.openAgentAccess();
    const change=(id,value)=>{const host={id,...value};return dialog.listeners.change({type:'change',target:{id:'input'},composedPath:()=>[{id:'input'},host]});};
    const first=change('agent-concurrency',{value:'3'});
    await change('agent-concurrency',{value:'4'});
    await change('agent-confirmation',{checked:true});
    assert.deepEqual(writes,[{concurrency:3}]);
    assert.match(status.innerHTML,/agent.saving/);
    releases.shift()();await new Promise(setImmediate);
    assert.deepEqual(writes,[{concurrency:3},{concurrency:4,confirmation:true}]);
    releases.shift()();await first;
    assert.equal(stored.concurrency,4);assert.equal(stored.confirmation,true);
    assert.equal(status.innerHTML,'');
    await change('agent-concurrency',{value:'9'});
    assert.equal(writes.length,2);assert.match(status.innerHTML,/agent.numberInvalid/);
    failed=true;
    const failing=change('agent-concurrency',{value:'5'});
    await change('agent-concurrency',{value:'6'});
    releases.shift()();await failing;
    assert.match(status.innerHTML,/agent.saveFailed/);
    await dialog.hide();await window.openAgentAccess();
    assert.match(dialog.innerHTML,/value="6"/);
    assert.match(status.innerHTML,/agent.saveFailed/);
    failed=false;
    const retry=dialog.listeners.click({target:{closest:()=>({dataset:{action:'retry-save'}})}});
    assert.deepEqual(writes.at(-1),{concurrency:6});
    releases.shift()();await retry;
    assert.equal(stored.concurrency,6);assert.equal(status.innerHTML,'');
});
