import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {SHELL_URL, allowedShellSender, isCanvasNavigation, rendererPreferences} from '../electron/security.mjs';

test('only the trusted shell main frame can call privileged IPC', () => {
  const contents = {mainFrame: {url: SHELL_URL, origin: 'reroll://shell'}};
  assert.ok(allowedShellSender({sender: contents, senderFrame: contents.mainFrame}, contents));
  assert.equal(allowedShellSender({sender: {}, senderFrame: contents.mainFrame}, contents), false);
  assert.equal(allowedShellSender({sender: contents, senderFrame: {...contents.mainFrame}}, contents), false);
  contents.mainFrame.url = 'http://127.0.0.1:18420/';
  assert.equal(allowedShellSender({sender: contents, senderFrame: contents.mainFrame}, contents), false);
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
  for (const action of ['check_for_updates', 'download_update', 'cancel_update', 'install_update']) {
    await assert.rejects(bridge[action]('forged-url-or-path'), /denied/);
    await bridge[action]();
    assert.deepEqual(calls.pop(), ['reroll-desktop:' + action]);
    assert.equal(calls.length, 0);
  }
});

test('canvas preferences have no preload and navigation stays on the verified origin', () => {
  const prefs = rendererPreferences({});
  assert.equal(prefs.nodeIntegration, false);
  assert.equal(prefs.contextIsolation, true);
  assert.equal(prefs.sandbox, true);
  assert.equal(Object.hasOwn(prefs, 'preload'), false);
  const origin = 'http://192.168.1.16:18420';
  assert.ok(isCanvasNavigation(origin + '/login', origin, true));
  assert.ok(isCanvasNavigation(origin + '/static/canvas-list.html', origin, false));
  assert.ok(isCanvasNavigation('about:blank', origin, false));
  for (const url of [
    'http://192.168.1.16:18421/', 'https://192.168.1.16:18420/', 'reroll://shell/index.html',
    'about:blank', 'file:///tmp/a.html', 'javascript:void(0)', 'https://example.com/',
  ]) assert.equal(isCanvasNavigation(url, origin, true), false, url);
});
