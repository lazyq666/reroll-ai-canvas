import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {checkpointCanvas} from '../electron/member-connection.mjs';
import {updateAllowsAction} from '../electron/updates.mjs';
import {
  SHELL_URL, allowedCanvasClipboardSender, allowedShellSender, denyPermissions, isCanvasNavigation, rendererPreferences,
} from '../electron/security.mjs';

test('only the trusted shell main frame can call privileged IPC', () => {
  const contents = {mainFrame: {url: SHELL_URL, origin: 'reroll://shell'}};
  assert.ok(allowedShellSender({sender: contents, senderFrame: contents.mainFrame}, contents));
  assert.equal(allowedShellSender({sender: {}, senderFrame: contents.mainFrame}, contents), false);
  assert.equal(allowedShellSender({sender: contents, senderFrame: {...contents.mainFrame}}, contents), false);
  contents.mainFrame.url = 'http://127.0.0.1:18420/';
  assert.equal(allowedShellSender({sender: contents, senderFrame: contents.mainFrame}, contents), false);
});

test('downloading and applying an update exclude role switches, ordinary restarts and quit', () => {
  const download = {transferring: true};
  const apply = {installing: true};
  for (const action of ['save_desktop_config', 'start_host', 'stop_host', 'restart_host', 'quit',
    'install_update', 'download_update', 'repair_host', 'check_for_updates', 'skip_startup_check']) {
    assert.equal(updateAllowsAction(action, {}), true);
    assert.equal(updateAllowsAction(action, download), false);
    assert.equal(updateAllowsAction(action, apply), false);
  }
  assert.equal(updateAllowsAction('cancel_update', download), true);
  assert.equal(updateAllowsAction('cancel_update', apply), false);
  assert.equal(updateAllowsAction('get_desktop_state', apply), true);
});

test('the shell exposes only zero-argument update commands with no open-URL capability', async () => {
  const calls = [];
  let bridge;
  runInNewContext(readFileSync(new URL('../electron/preload-shell.cjs', import.meta.url), 'utf8'), {
    require: () => ({
      contextBridge: {exposeInMainWorld: (_, api) => { bridge = api; }},
      ipcRenderer: {invoke: (...args) => calls.push(args)},
    }),
  });
  assert.equal(bridge.open_release_page, undefined);
  for (const action of ['check_for_updates', 'download_update', 'cancel_update', 'install_update', 'repair_host', 'skip_startup_check']) {
    await assert.rejects(bridge[action]('forged-url-or-path'), /denied/);
    await bridge[action]();
    assert.deepEqual(calls.pop(), ['reroll-desktop:' + action]);
    assert.equal(calls.length, 0);
  }
});

test('canvas has a sandboxed image preload, popups have none and navigation stays on the verified origin', () => {
  const prefs = rendererPreferences({});
  assert.equal(Object.hasOwn(prefs, 'preload'), false);
  const canvas = rendererPreferences({}, 'preload-canvas.cjs');
  assert.equal(canvas.preload, 'preload-canvas.cjs');
  for (const options of [prefs, canvas]) {
    assert.equal(options.nodeIntegration, false);
    assert.equal(options.nodeIntegrationInSubFrames, false);
    assert.equal(options.nodeIntegrationInWorker, false);
    assert.equal(options.contextIsolation, true);
    assert.equal(options.sandbox, true);
    assert.equal(options.webSecurity, true);
    assert.equal(options.webviewTag, false);
  }
  const origin = 'http://192.168.1.16:18420';
  assert.ok(isCanvasNavigation(origin + '/login', origin, true));
  assert.ok(isCanvasNavigation(origin + '/static/canvas-list.html', origin, false));
  assert.ok(isCanvasNavigation('about:blank', origin, false));
  for (const url of [
    'http://192.168.1.16:18421/', 'https://192.168.1.16:18420/', 'reroll://shell/index.html',
    'about:blank', 'file:///tmp/a.html', 'javascript:void(0)', 'https://example.com/',
  ]) assert.equal(isCanvasNavigation(url, origin, true), false, url);
});

test('native image copying does not grant any Chromium clipboard or device permissions', () => {
  const session = {
    setPermissionRequestHandler(fn) { this.request = fn; },
    setPermissionCheckHandler(fn) { this.check = fn; },
    setDevicePermissionHandler(fn) { this.device = fn; },
  };
  denyPermissions(session);
  for (const permission of ['clipboard-read', 'clipboard-sanitized-write', 'media', 'geolocation']) {
    let granted;
    session.request({}, permission, answer => { granted = answer; });
    assert.equal(granted, false);
    assert.equal(session.check({}, permission), false);
  }
  assert.equal(session.device({}), false);
});

test('only a focused editor or online preview under the verified canvas can request PNG writes', () => {
  for (const origin of ['http://127.0.0.1:18420', 'http://192.168.1.16:18420']) {
    const main = {url: origin + '/', origin, frameToken: 'main', isDestroyed: () => false};
    const source = {...main, parent: main, frameToken: 'image'};
    const contents = {mainFrame: main, focusedFrame: source, isDestroyed: () => false, isFocused: () => true};
    const event = {sender: contents, senderFrame: main};
    const check = (overrides = {}, token = source.frameToken) =>
      allowedCanvasClipboardSender({...event, ...overrides}, contents, origin, token);
    for (const path of ['/static/smart-canvas.html?id=one', '/static/online.html?v=2']) {
      source.url = origin + path;
      assert.equal(check(), true);
    }
    assert.equal(allowedShellSender(event, contents), false);
    assert.equal(check({sender: {...contents}}), false);
    assert.equal(check({senderFrame: source}), false);
    assert.equal(check({senderFrame: null}), false);
    assert.equal(check({}, 'old-frame'), false);
    for (const patch of [
      {origin: 'null'}, {origin: origin + '0'}, {url: 'about:blank'}, {url: 'about:srcdoc'},
      {url: origin + '/static/api-settings.html'}, {url: origin + '/static/online.html/other'},
      {url: origin.replace('18420', '18421') + '/static/online.html'},
      {url: origin.replace('http:', 'https:') + '/static/online.html'},
      {url: origin.replace('http://', 'http://user@') + '/static/online.html'},
      {url: 'https://other.test/static/online.html'}, {url: SHELL_URL},
      {detached: true}, {isDestroyed: () => true}, {parent: {...main}}, {parent: source},
    ]) {
      contents.focusedFrame = {...source, ...patch};
      assert.equal(check(), false);
    }
    contents.focusedFrame = null;
    assert.equal(check(), false);
    contents.focusedFrame = source;
    main.url = origin + '/login';
    assert.equal(check(), false);
    main.url = 'https://other.test/';
    assert.equal(check(), false);
    main.url = origin + '/static/index.html';
    assert.equal(check(), true);
    main.origin = 'null';
    assert.equal(check(), false);
    main.origin = origin;
    contents.focusedFrame = main;
    assert.equal(check({}, 'main'), false);
    main.url = origin + '/static/smart-canvas.html?id=two';
    assert.equal(check({}, 'main'), true);
    contents.isFocused = () => false;
    assert.equal(check({}, 'main'), false);
    contents.isFocused = () => true;
    contents.isDestroyed = () => true;
    assert.equal(check({}, 'main'), false);
  }
});

test('the canvas save request returns only a safety decision and protects pending edits', async () => {
  let pending = true;
  let checkpoints = 0;
  const document = {activeElement: {matches: () => false}, querySelectorAll: () => [], querySelector: () => null};
  const persistence = {status: () => ({pending}), checkpoint: async () => { checkpoints++; }};
  const window = {document, location: {pathname: '/'}, SmartCanvasModules: {canvasPersistence: persistence}, dispatchEvent: () => true};
  const check = () => runInNewContext(`(${checkpointCanvas.toString()})()`, {window, document, Event});
  assert.equal(await check(), false);
  pending = false;
  assert.equal(await check(), true);
  assert.equal(checkpoints, 2);
  document.activeElement.isContentEditable = true;
  assert.equal(await check(), false);
  document.activeElement.isContentEditable = false;
  persistence.checkpoint = async () => { throw new Error('offline'); };
  assert.equal(await check(), false);
  delete window.SmartCanvasModules;
  window.dispatchEvent = () => false;
  assert.equal(await check(), false);
});

test('a nested canvas can block a refresh if still editing, unsynced or replaced during its save', async () => {
  const page = () => ({
    location: {origin: 'http://192.168.1.2:18420', pathname: '/'},
    document: {querySelectorAll: () => [], querySelector: () => null}, dispatchEvent: () => true,
  });
  const window = page();
  const frame = page();
  frame.location.pathname = '/static/smart-canvas.html';
  window.document.querySelectorAll = () => [{contentWindow: frame}];
  const check = () => runInNewContext(`(${checkpointCanvas.toString()})()`, {window, Event});
  assert.equal(await check(), false, 'an incompletely loaded editor cannot be replaced');
  let blocked = true;
  frame.SmartCanvasModules = {
    preparePageRefresh: async () => {}, pageRefreshBlocked: () => blocked, canvasPersistence: {status: () => ({pending: false})},
  };
  assert.equal(await check(), false);
  blocked = false;
  assert.equal(await check(), true);
  frame.SmartCanvasModules.preparePageRefresh = async () => { frame.document = page().document; };
  assert.equal(await check(), false);
});
