import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {installCanvasClipboard} from '../electron/canvas-clipboard.mjs';

// A 6 x 4 RGBA PNG, encoded by Electron's nativeImage.
const png = Uint8Array.from(Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAYAAAAECAYAAACtBE5DAAAAIUlEQVR4nJTJMREAAAgDsR6HVPxbeAy0Q7NmgZMxCvp4AAAA///CRp5xAAAABklEQVQDAE2JA2xe0bUxAAAAAElFTkSuQmCC',
  'base64')).buffer;
const channel = 'reroll-canvas:write-png';
const referenceChannel = 'reroll-canvas:write-node-reference';
const reference = 'Reroll workspace=desktop canvas=canvas-1 nodes=one,%E8%8A%82%E7%82%B9';

function canvas() {
  const origin = 'http://192.168.1.2:18420';
  const mainFrame = {url: origin + '/', origin, frameToken: 'main', isDestroyed: () => false};
  const focusedFrame = {...mainFrame, parent: mainFrame, url: origin + '/static/smart-canvas.html', frameToken: 'frame'};
  const handlers = new Map();
  const contents = Object.assign(new EventEmitter(), {
    mainFrame, focusedFrame, isFocused: () => true, isDestroyed: () => false,
    ipc: {handle(name, fn) { handlers.set(name, fn); }},
  });
  const state = {time: 0, current: true, decoded: 0, writes: []};
  const nativeImage = {createFromBuffer(bytes) {
    state.decoded++;
    return {isEmpty: () => !bytes.equals(Buffer.from(png)), getSize: () => ({width: 6, height: 4})};
  }};
  installCanvasClipboard(contents, origin, {
    isCurrent: () => state.current, nativeImage, now: () => state.time,
    writeReference: async text => {
      if (state.writeError) throw state.writeError;
      state.writes.push(text);
    },
    writePng: async bytes => {
      if (state.writeError) throw state.writeError;
      state.writes.push(bytes);
    },
  });
  return {
    contents, state, nativeImage,
    key: (patch = {}) => contents.emit('before-input-event', {}, {type: 'keyDown', key: 'C', meta: true, shift: true, ...patch}),
    click: () => contents.emit('before-mouse-event', {}, {type: 'mouseUp', button: 'left'}),
    send: (bytes = png, ...extra) => handlers.get(channel)({sender: contents, senderFrame: mainFrame}, 'frame', bytes, ...extra),
    sendReference: (value = reference, ...extra) => handlers.get(referenceChannel)({sender: contents, senderFrame: mainFrame}, 'frame', value, ...extra),
  };
}

test('native reference writes require a fresh canvas gesture and only accept bounded node references', async () => {
  const {contents, key, click, send, sendReference, state} = canvas();
  const shortcut = () => key({key: 'l', shift: false});
  assert.equal(await sendReference(), 'denied');
  key();
  assert.equal(await sendReference(), 'denied');
  shortcut();
  assert.equal(await send(), 'denied');
  shortcut();
  assert.equal(await sendReference(), 'ok');
  assert.equal(await sendReference(), 'denied');
  click();
  assert.equal(await sendReference(), 'ok');
  for (const text of ['arbitrary text', null, reference+'\n', reference+'%0A', reference+'%FF', reference+',',
    reference+' '.repeat(131072), reference+',a'.repeat(999)]) {
    click();
    assert.equal(await sendReference(text), 'invalid-reference');
  }
  shortcut();
  state.time += 15_001;
  assert.equal(await sendReference(), 'denied');
  shortcut();
  contents.emit('blur');
  assert.equal(await sendReference(), 'denied');
  click();
  assert.equal(await sendReference(reference, 'extra'), 'denied');
  click();
  state.writeError = new Error('private');
  assert.equal(await sendReference(), 'write-failed');
  contents.focusedFrame.url = contents.focusedFrame.origin + '/static/online.html';
  click();
  assert.equal(await sendReference(), 'denied');
  assert.deepEqual(state.writes, [reference, reference]);
});

test('one native write per focused copy gesture, revoked on blur, navigation, frame or canvas replacement', async () => {
  const {contents, state, send, key, click} = canvas();
  for (const patch of [{shift: false}, {meta: false}, {alt: true}, {type: 'keyUp'}, {key: 'v'}, {isAutoRepeat: true}]) {
    key(patch);
    assert.equal(await send(), 'denied');
  }
  contents.emit('before-mouse-event', {}, {type: 'mouseUp', button: 'right'});
  assert.equal(await send(), 'denied');
  key();
  assert.equal(await send(), 'ok');
  assert.equal(await send(), 'denied');
  key({meta: false, control: true});
  assert.equal(await send(), 'ok');
  click();
  assert.equal(await send(), 'ok');
  for (const event of ['blur', 'did-start-navigation']) {
    click();
    contents.emit(event);
    assert.equal(await send(), 'denied');
  }
  key();
  state.time += 15_001;
  assert.equal(await send(), 'denied');
  click();
  contents.focusedFrame = {...contents.focusedFrame};
  assert.equal(await send(), 'denied');
  click();
  assert.equal(await send(png, 'extra'), 'denied');
  key();
  state.current = false;
  assert.equal(await send(), 'denied');
  assert.deepEqual(state.writes, [png, png, png]);
  assert.equal(state.decoded, 3);
});

test('bounds precede decoding and valid headers alone do not establish a decodable PNG', async () => {
  const {state, send, click, nativeImage} = canvas();
  const attempt = bytes => { click(); return send(bytes); };
  const modify = (offset, value) => {
    const data = png.slice(0);
    new DataView(data).setUint32(offset, value);
    return data;
  };
  for (const bytes of [null, 'url', new Uint8Array(png), png.slice(0, 30), png.slice(0, -1),
    modify(0, 0), modify(8, 0), modify(12, 0), modify(20, 0)]) {
    assert.equal(await attempt(bytes), 'invalid-png');
  }
  const pixels = modify(16, 8000);
  new DataView(pixels).setUint32(20, 5001);
  for (const bytes of [new ArrayBuffer(64 * 1024 * 1024 + 1), modify(16, 30_001), pixels]) {
    assert.equal(await attempt(bytes), 'too-large');
  }
  assert.equal(state.decoded, 0);
  assert.equal(await attempt(modify(43, 0)), 'invalid-png');
  assert.equal(state.decoded, 1);
  state.writeError = new Error('private system error');
  assert.equal(await attempt(png), 'write-failed');
  nativeImage.createFromBuffer = () => ({isEmpty: () => false, getSize: () => ({width: 7, height: 4})});
  assert.equal(await attempt(png), 'invalid-png');
  nativeImage.createFromBuffer = () => { throw new Error('private decoder error'); };
  assert.equal(await attempt(png), 'invalid-png');
  assert.equal(state.writes.length, 0);
});

function preload(pathname = '/') {
  const calls = [];
  const window = new EventEmitter();
  const document = new EventEmitter();
  window.addEventListener = document.addEventListener = window.on;
  const child = new EventEmitter();
  child.addEventListener = child.on;
  child.location = {pathname: '/static/smart-canvas.html'};
  child.document = {};
  const frame = {id: 'frame-canvas', contentWindow: child, contentDocument: child.document,
    matches: () => true, classList: {contains: () => true}};
  Object.assign(document, {hasFocus: () => true, activeElement: frame});
  window.location = {pathname};
  const userActivation = {isActive: true};
  runInNewContext(readFileSync(new URL('../electron/preload-canvas.cjs', import.meta.url), 'utf8'), {
    Blob, window, document, location: window.location, navigator: {userActivation},
    require: () => ({
      contextBridge: {exposeInMainWorld: (name, api) => { window[name] = api; }},
      ipcRenderer: {invoke: (...args) => { calls.push(args); return 'ok'; }},
      webFrame: {getFrameForSelector: selector => ({frameToken: selector})},
    }),
  });
  document.emit('load', {target: frame});
  return {window, calls, document, child, frame, userActivation};
}

test('isolated preload accepts a real shortcut or copy button once, without shell or clipboard read access', async () => {
  assert.equal(preload('/login').window.rerollImageClipboard, undefined);
  const {window, document, child, frame, calls, userActivation} = preload();
  assert.equal(window.rerollDesktop, undefined);
  assert.deepEqual(Object.keys(window.rerollImageClipboard), ['writePng']);
  const copy = () => window.rerollImageClipboard.writePng(Promise.resolve(new Blob([png], {type: 'image/png'})));
  const key = (patch = {}) => child.emit('keydown', {type: 'keydown', eventPhase: 3, isTrusted: true,
    key: 'C', shiftKey: true, metaKey: true, ...patch});
  for (const patch of [{isTrusted: false}, {eventPhase: 0}, {shiftKey: false}, {repeat: true}]) {
    key(patch);
    assert.equal(await copy(), 'denied');
  }
  userActivation.isActive = false;
  key();
  assert.equal(await copy(), 'denied');
  userActivation.isActive = true;
  key();
  assert.equal(await copy(), 'ok');
  assert.equal(await copy(), 'denied');
  key();
  assert.equal(await window.rerollImageClipboard.writePng(new Blob([png], {type: 'text/plain'})), 'prepare-failed');
  key();
  const pending = copy();
  frame.contentDocument = {};
  assert.equal(await pending, 'denied');
  child.document = frame.contentDocument;
  child.location.pathname = '/static/online.html';
  frame.id = 'frame-online';
  document.emit('load', {target: frame});
  for (const [id, expected] of [['#other', 'denied'], ['#batchImageCopyImage', 'ok']]) {
    child.emit('click', {type: 'click', isTrusted: true, eventPhase: 2,
      composedPath: () => [{matches: selector => selector === id}]});
    assert.equal(await copy(), expected);
  }
  assert.deepEqual(calls, [[channel, '#frame-canvas', png], [channel, '#frame-online', png]]);
});

test('reference preload binds the menu and shortcut to the original frame through async validation', async () => {
  const {window, calls, child, frame} = preload();
  const write = value => window.rerollNodeReferenceClipboard.write(value);
  const key = (patch = {}) => child.emit('keydown', {type:'keydown', eventPhase:3, isTrusted:true,
    key:'l', metaKey:true, ...patch});
  assert.deepEqual(Object.keys(window.rerollNodeReferenceClipboard), ['write']);
  for (const patch of [{isTrusted:false}, {eventPhase:0}, {shiftKey:true}, {key:'c'}, {repeat:true}]) {
    key(patch);
    assert.equal(await write(reference), 'denied');
  }
  const delayed = Promise.withResolvers();
  key();
  const pending = write(delayed.promise);
  assert.equal(calls.length, 0);
  delayed.resolve(reference);
  assert.equal(await pending, 'ok');
  assert.equal(await write(reference), 'denied');
  child.emit('click', {type:'click', eventPhase:2, isTrusted:true,
    composedPath:() => [{matches:selector => selector.includes('value="copy-node-reference"')}]});
  assert.equal(await write(reference), 'ok');
  key();
  const stale = write(reference);
  frame.contentDocument = {};
  assert.equal(await stale, 'denied');
  assert.deepEqual(calls, Array(2).fill([referenceChannel, '#frame-canvas', reference]));
});

test('a slow fetch cannot reuse a later user action after losing focus or being superseded', async () => {
  const {window, child, calls} = preload();
  const blob = new Blob([png], {type: 'image/png'});
  const copy = data => {
    child.emit('click', {type: 'click', isTrusted: true, eventPhase: 2,
      composedPath: () => [{matches: selector => selector.includes('value="copy-image"')}]});
    return window.rerollImageClipboard.writePng(data);
  };
  for (const cancel of [() => child.emit('pagehide'), () => window.emit('blur')]) {
    const old = copy(blob);
    cancel();
    assert.equal(await old, 'denied');
  }
  const deferred = Promise.withResolvers();
  const old = copy(deferred.promise);
  assert.equal(await copy(blob), 'ok');
  deferred.resolve(blob);
  assert.equal(await old, 'denied');
  assert.deepEqual(calls, [[channel, '#frame-canvas', png]]);
});

function pageClipboard({native, web, crossOrigin} = {}) {
  const warnings = [];
  const top = crossOrigin ? {get rerollImageClipboard() { throw new Error('cross-origin'); }} : {rerollImageClipboard: native};
  const window = {top, ClipboardItem: web && class { constructor(data) { this.data = data; } }};
  runInNewContext(readFileSync(new URL('../../static/js/image-clipboard.js', import.meta.url), 'utf8'), {
    window, navigator: {clipboard: web}, console: {warn: (...args) => warnings.push(args)}, setTimeout,
  });
  return {api: window.StudioImageClipboard, warnings};
}

test('LAN preview can copy without web APIs, desktop refusal stays private and never triggers a browser retry', async () => {
  const data = Promise.resolve(new Blob([png], {type: 'image/png'}));
  const native = {writePng: input => input === data ? 'ok' : 'denied'};
  const {api} = pageClipboard({native});
  assert.equal(api.available(), true);
  assert.equal(await api.write(data), true);
  let writes = 0;
  const desktop = pageClipboard({native, web: {write: () => writes++}});
  native.writePng = async () => { throw new Error('https://private.test/secret.png'); };
  assert.equal(await desktop.api.write(data, {retryResolved: true}), false);
  assert.equal(writes, 0);
  assert.deepEqual(desktop.warnings, [['Image copy failed', 'desktop', 'write-failed']]);
});

test('web keeps immediate Promise-based PNG writes and the canvas-only resolved-blob retries', async () => {
  const writes = [];
  const web = {write: async ([item]) => {
    writes.push(item.data['image/png']);
    if (writes.length < 3) throw new Error('private');
  }};
  const {api, warnings} = pageClipboard({web, crossOrigin: true});
  assert.equal(pageClipboard().api.available(), false);
  assert.equal(api.available(), true);
  const blob = new Blob([png], {type: 'image/png'});
  const data = Promise.resolve(blob);
  const result = api.write(data, {retryResolved: true});
  assert.deepEqual(writes, [data]);
  assert.equal(await result, true);
  assert.deepEqual(writes, [data, blob, blob]);
  writes.length = 0;
  assert.equal(await api.write(data), false);
  assert.deepEqual(writes, [data]);
  assert.deepEqual(warnings, [['Image copy failed', 'web', 'write-failed']]);
});
