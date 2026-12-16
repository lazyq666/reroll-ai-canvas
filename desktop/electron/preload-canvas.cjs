const {contextBridge, ipcRenderer, webFrame} = require('electron');

const pages = new Map([
  ['/static/smart-canvas.html', 'frame-canvas'],
  ['/static/online.html', 'frame-online'],
]);

// Keep Node and preloads out of subframes. Observe the real DOM event in the
// isolated world and consume it synchronously, before awaiting the data.
let gesture;
let revision = 0;
function cancel() {
  gesture = null;
  revision++;
}

function observe(page, frame) {
  const id = pages.get(page.location.pathname);
  if (!id || (frame && frame.id !== id)) return;
  const selector = id === 'frame-canvas'
    ? '#smartNodeContextMenu ic-menu-item[value="copy-image"]' : '#batchImageCopyImage';
  const capture = event => {
    if (!event.isTrusted) return;
    const shortcut = event.type === 'keydown' && id === 'frame-canvas' && !event.repeat
      && (event.metaKey || event.ctrlKey) && !event.altKey;
    const button = query => event.type === 'click' && event.composedPath().some(node => node.matches?.(query));
    let kind;
    if ((shortcut && event.shiftKey && event.key.toLowerCase() === 'c') || button(selector)) kind = 'png';
    else if (id === 'frame-canvas' && ((shortcut && !event.shiftKey && event.key.toLowerCase() === 'l')
      || button('#smartNodeContextMenu ic-menu-item[value="copy-node-reference"]'))) kind = 'reference';
    if (!kind) return;
    gesture = {kind, event, frame, id, document: page.document};
  };
  page.addEventListener('keydown', capture, true);
  page.addEventListener('click', capture, true);
  page.addEventListener('pagehide', cancel, {once: true});
}

function consumeGesture(kind) {
  const input = gesture;
  gesture = null;
  if (input?.kind !== kind || !input.event.eventPhase || !navigator.userActivation.isActive || !document.hasFocus()) return null;
  const {frame, id} = input;
  const token = frame ? webFrame.getFrameForSelector('#' + id)?.frameToken : webFrame.frameToken;
  if (!token) return null;
  return {...input, token, request: ++revision};
}

function stillCurrent({frame, document: source, request}) {
  return request === revision && document.hasFocus() && (!frame || (document.activeElement === frame
    && frame.classList.contains('active') && frame.contentDocument === source));
}

async function writeReference(reference) {
  const data = Promise.resolve(reference).catch(() => null);
  const input = consumeGesture('reference');
  if (!input) return 'denied';
  const text = await data;
  if (typeof text !== 'string' || text.length > 131072) return 'prepare-failed';
  if (!stillCurrent(input)) return 'denied';
  return ipcRenderer.invoke('reroll-canvas:write-node-reference', input.token, text);
}

async function writePng(png) {
  const data = Promise.resolve(png).catch(() => null);
  const input = consumeGesture('png');
  if (!input) return 'denied';
  const blob = await data;
  if (!(blob instanceof Blob) || blob.type !== 'image/png') return 'prepare-failed';
  if (blob.size > 64 * 1024 * 1024) return 'too-large';
  const bytes = await blob.arrayBuffer();
  // A slow download must never use a later gesture to overwrite a newer copy.
  if (!stillCurrent(input)) return 'denied';
  return ipcRenderer.invoke('reroll-canvas:write-png', input.token, bytes);
}

if (['/', '/static/index.html'].includes(location.pathname) || pages.has(location.pathname)) {
  observe(window);
  window.addEventListener('blur', cancel);
  document.addEventListener('load', ({target}) => {
    if (target.matches?.('iframe#frame-canvas, iframe#frame-online') && target.contentDocument) {
      observe(target.contentWindow, target);
    }
  }, true);
  contextBridge.exposeInMainWorld('rerollImageClipboard', Object.freeze({writePng}));
  if (location.pathname !== '/static/online.html') {
    contextBridge.exposeInMainWorld('rerollNodeReferenceClipboard', Object.freeze({write: writeReference}));
  }
}
