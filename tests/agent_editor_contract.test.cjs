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

function accessHarness({origin = 'http://127.0.0.1:4317', addresses = [], role = 'designer', device = {},
    enabled = true, bootstrap = 'synthetic-bootstrap', denyCopy = false} = {}) {
    const copied = [], requests = [], events = {};
    let dictionary, language = 'zh', dialog, confirmIssuance;
    let devices = [{id: 'fixture', name: '<Device & test>', last_used_at: 100}];
    const window = {
        location: {origin},
        StudioI18n: {register(bundle) { dictionary = bundle; }, t(key) { return dictionary[key]?.[language] || key; },
            format(key, values) { return this.t(key).replace(/\{([^{}]+)\}/g, (match, name) => values[name] ?? match); }},
        addEventListener(key, listener) { events[key] = listener; },
    };
    const context = vm.createContext({
        window, URL, Blob, navigator: {...device, clipboard: {async writeText(value) {
            if (denyCopy) throw new Error();
            copied.push(value);
        }}},
        document: {documentElement: {lang: 'en'}, body: {appendChild() {}}, execCommand: () => false,
            createElement: name => name === 'textarea' ? {remove() {}, focus() {}, select() {}} : dialog = {
                listeners: {}, setAttribute() {}, addEventListener(type, listener) { this.listeners[type] = listener; },
                querySelector: () => null, append() {}, async show() { this.open = true; },
        }},
        customElements: {whenDefined: async () => {}}, setInterval() {}, clearInterval() {},
        fetch: async (path, options) => {
            requests.push({path, method: options.method, headers: options.headers,
                data: options.body ? JSON.parse(options.body) : null});
            if (path.endsWith('agent-bootstrap')) {
                await new Promise(resolve => { confirmIssuance = resolve; });
                return {ok: true, json: async () => ({bootstrap})};
            }
            if (options.method === 'DELETE') devices = [];
            if (options.method === 'PATCH') enabled = JSON.parse(options.body).enabled;
            return {ok: true, json: async () => path.endsWith('/me') ? {user: {role}}
                : {enabled, lan_addresses: addresses, tokens: devices}};
        },
    });
    for (const file of ['i18n/preferences.js', 'agent-access.js']) {
        vm.runInContext(fs.readFileSync('static/js/' + file, 'utf8'), context);
    }
    return {copied, requests, show: window.openAgentAccess, sign: () => confirmIssuance(),
        get html() { return dialog.innerHTML; },
        lang(value) { language = value; events['studio-lang-change'](); },
        mode(value) { return dialog.listeners['ic-change']({target: {id: 'agent-install-mode'}, detail: {value}}); },
        change(checked) { return dialog.listeners.change({target: {id: 'agent-enabled', checked}}); },
        click(action, id) { return dialog.listeners.click({target: {closest: () => ({dataset: {action, id}})}}); },
    };
}

test('only a known local desktop gets a single install command for that system', async () => {
    const lan = 'http://192.168.1.25:4317';
    const both = ['macOS / Linux (Bash / Zsh)', 'Windows (PowerShell)'];
    for (const [device, expected, mode] of [
        [{userAgentData: {platform: 'Windows'}, platform: 'MacIntel'}, [both[1]]],
        [{platform: 'Win32'}, [both[1]]],
        [{platform: 'MacIntel'}, ['macOS (Bash / Zsh)']],
        [{userAgentData: {platform: 'Linux'}}, ['Linux (Bash / Zsh)']],
        [{userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'}, [both[1]]],
        [{userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)'}, ['macOS (Bash / Zsh)']],
        [{platform: 'Linux x86_64'}, ['Linux (Bash / Zsh)']],
        [{}, both], [{platform: 'FreeBSD'}, both],
        [{platform: 'Linux armv8l', userAgent: 'Mozilla/5.0 (Linux; Android 14)'}, both],
        [{platform: 'MacIntel', maxTouchPoints: 5}, both],
        [{platform: 'Linux x86_64', userAgent: 'Mozilla/5.0 (X11; CrOS x86_64)'}, both],
        [{platform: 'Win32'}, both, 'lan'],
        [{platform: 'MacIntel'}, both, 'auto-lan'],
    ]) {
        const h = accessHarness({device, addresses: [lan], origin: mode === 'auto-lan' ? lan : undefined});
        await h.show();
        if (mode === 'lan') h.mode('lan');
        const clicked = h.click('copy-prompt');
        h.sign();
        await clicked;
        const prompt = h.copied[0];
        assert.deepEqual(prompt.split('\n').filter(line => /\((?:Bash \/ Zsh|PowerShell)\)$/.test(line)),
            expected, JSON.stringify({device, mode}));
        assert.equal(prompt.includes('/install.sh'), expected[0] !== both[1]);
        assert.equal(prompt.includes('/install.ps1'), expected.includes(both[1]));
        assert.equal(prompt.split('synthetic-bootstrap').length - 1, expected.length);
    }
});

test('clicking copy signs one localized prompt for the exact local or LAN service', async () => {
    const h = accessHarness({addresses: ['http://192.168.1.25:4317']});
    await h.show();
    assert.match(h.html, /复制接入 Prompt/);
    assert.match(h.html, /&lt;Device &amp; test&gt;/);
    assert.doesNotMatch(h.html, /pair|confirmation|concurrency|synthetic-bootstrap/);
    assert.equal(h.requests.some(request => request.method === 'POST'), false);
    const first = h.click('copy-prompt');
    await h.click('copy-prompt');
    h.sign();
    await first;
    assert.equal(h.copied.length, 1);
    const signed = h.requests.filter(request => request.method === 'POST');
    assert.equal(signed.length, 1);
    assert.equal(signed[0].path, '/api/account/agent-bootstrap');
    assert.deepEqual(signed[0].data, {target: 'http://127.0.0.1:4317'});
    assert.equal(signed[0].headers['X-Reroll-Intent'], 'agent-bootstrap');
    const posix = h.copied[0].split('\n').find(line => line.startsWith('(set +x;'));
    assert.ok(posix.includes("printf '%s\\n' 'synthetic-bootstrap' | bash"));
    assert.match(posix, /export PATH="\$HOME\/\.local\/bin:\$PATH"/);
    assert.doesNotMatch(h.html, /synthetic-bootstrap/);

    h.mode('lan');
    h.lang('en');
    assert.match(h.html, /Local network/);
    const second = h.click('copy-prompt');
    h.sign();
    await second;
    assert.deepEqual(h.requests.at(-1).data, {target: 'http://192.168.1.25:4317'});
    assert.match(h.copied[1], /curl\.exe .*'http:\/\/192\.168\.1\.25:4317\/api\/agent\/installer\/install\.ps1'/);
    assert.match(h.copied[1], /SKILL\.md.*authorization is authorized/);
    assert.doesNotMatch(h.copied[1], /127\.0\.0\.1|localhost|Device|reroll login/);
});

test('both languages ask the receiving Agent to finish Skill and MCP setup after authorization', async () => {
    for (const language of ['zh', 'en']) {
        const h = accessHarness();
        await h.show();
        h.lang(language);
        const clicked = h.click('copy-prompt');
        h.sign();
        await clicked;
        const prompt = h.copied[0];
        assert.match(prompt, /--bootstrap-stdin --with-mcp/);
        assert.match(prompt, /-BootstrapStdin -WithMcp/);
        for (const value of ['skill_path', 'SKILL.md', 'Claude Code', 'Codex', 'OpenCode', 'Magpie Library',
            'mcp.status', 'command', 'args', 'env', 'stdio', 'REROLL_TARGET', 'REROLL_CLIENT_NAME=Reroll CLI', 'REROLL_ALLOWED_DIRS=[]']) {
            assert.ok(prompt.includes(value), value);
        }
        assert.match(prompt, /当前客户端|current client/);
        assert.match(prompt, /不覆盖|do not overwrite/i);
        assert.match(prompt, /新会话|new session/);
        assert.doesNotMatch(prompt, /Then stop|然后结束|reroll login/);
    }
});

test('disabled access, missing LAN, unsafe receipt and clipboard failure do not expose a grant', async () => {
    const unavailable = accessHarness({addresses: ['http://127.0.0.1:4317', 'http://bad;host'], role: 'admin'});
    await unavailable.show();
    unavailable.mode('lan');
    assert.match(unavailable.html, /没有可用的局域网地址/);
    await unavailable.click('copy-prompt');
    unavailable.mode('local');
    await unavailable.change(false);
    await unavailable.click('copy-prompt');
    assert.equal(unavailable.requests.filter(request => request.method === 'POST').length, 0);

    for (const options of [{bootstrap: "opaque'; reject"}, {denyCopy: true}]) {
        const failed = accessHarness(options);
        await failed.show();
        const clicked = failed.click('copy-prompt');
        failed.sign();
        await clicked;
        assert.equal(failed.copied.length, 0);
        assert.match(failed.html, /失败/);
        assert.doesNotMatch(failed.html, /synthetic-bootstrap|opaque/);
    }
});

test('connected devices are escaped and the account can revoke its own device', async () => {
    const h = accessHarness();
    await h.show();
    assert.match(h.html, /最近活跃/);
    await h.click('revoke', 'unknown');
    assert.equal(h.requests.some(request => request.method === 'DELETE'), false);
    await h.click('revoke', 'fixture');
    assert.equal(h.requests.at(-1).path, '/api/account/agent-tokens/fixture');
    assert.equal(h.requests.at(-1).method, 'DELETE');
    assert.match(h.html, /暂无已连接设备/);
    assert.match(h.html, /已撤销设备访问/);
});
