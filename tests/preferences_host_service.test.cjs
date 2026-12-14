const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const script = readFileSync(path.join(__dirname, '../static/js/preferences.js'), 'utf8');
const address = 'http://192.168.1.20:18426/';

function renderPreferences(service, restartResponse = {stage:'stopping'}) {
    const events = new Map(), calls = [], copied = [], destinations = [];
    let dialog;
    class Button {
        constructor(selector, dataset = {}) { Object.assign(this, {selector, dataset}); }
        closest(selector) { return selector === this.selector ? this : null; }
    }
    const window = {
        StudioI18n: {t:key=>key, format:(key, values)=>key + ':' + (values.count ?? '')},
        addEventListener() {}, location: {assign:url=>destinations.push(url)},
    };
    vm.runInNewContext(script, {
        window, Element:Button,
        customElements: {whenDefined:async()=>{}},
        document: {
            getElementById:id=>id === 'preferencesDialog' ? dialog : null,
            createElement:()=>({addEventListener(){}, setAttribute(){}, show(){this.open=true;}}),
            body:{appendChild:element=>{dialog=element;}},
            addEventListener:(type, fn)=>events.set(type,fn),
        },
        fetch:async (url, options)=>{
            calls.push([url, options]);
            const data = url === '/api/runtime/restart' ? restartResponse : {host_service:service};
            return {ok:!data.error,status:data.error??200,json:async()=>data};
        },
        navigator:{clipboard:{writeText:async value=>copied.push(value)}},
        setTimeout:()=>0,
    });
    return {
        window, calls, copied, destinations,
        html:()=>dialog.innerHTML,
        click:(selector,dataset)=>events.get('click')({target:new Button(selector,dataset)}),
    };
}

test('shows each LAN URL and gives feedback after copying the chosen address', async () => {
    const view = renderPreferences({team_name:'Design <test>', lan_urls:[address, 'http://10.1.0.7:18426/'], can_restart:true});
    await view.window.openPreferencesModal();
    assert.match(view.html(), /Design &lt;test&gt;/);
    assert.ok(view.html().includes(address));
    assert.ok(view.html().includes('http://10.1.0.7:18426/'));
    await view.click('[data-host-copy]', {hostCopy:'1'});
    assert.deepEqual(view.copied,['http://10.1.0.7:18426/']);
    assert.match(view.html(), /preferences.hostCopied/);
});

test('shows a no-address hint and prevents restart for a remote admin', async () => {
    const view = renderPreferences({lan_urls:[], can_restart:false});
    await view.window.openPreferencesModal();
    assert.match(view.html(), /preferences.hostNoLanAddress/);
    assert.match(view.html(), /preferences.hostRestartLocalOnly/);
    assert.doesNotMatch(view.html(), /data-host-copy/);
    await view.click('[data-host-restart]');
    assert.equal(view.calls.length,1);
});

test('requests the existing controlled restart and lets the startup page wait for active jobs', async () => {
    const view = renderPreferences({lan_urls:[address], can_restart:true}, {stage:'restart_waiting',blocking_generation_runs:2});
    await view.window.openPreferencesModal();
    await view.click('[data-host-restart]');
    assert.equal(view.calls[1][0],'/api/runtime/restart');
    assert.equal(view.calls[1][1].method,'POST');
    assert.deepEqual(JSON.parse(view.calls[1][1].body),{cancel_active:false});
    assert.match(view.html(), /preferences.hostRestartWaiting:2/);
    assert.deepEqual(view.destinations,['/startup']);
});

test('a denied restart remains in settings and explains the local-only restriction', async () => {
    const view = renderPreferences({lan_urls:[address], can_restart:true}, {error:403});
    await view.window.openPreferencesModal();
    await view.click('[data-host-restart]');
    assert.match(view.html(), /preferences.hostRestartLocalOnly/);
    assert.deepEqual(view.destinations,[]);
});
