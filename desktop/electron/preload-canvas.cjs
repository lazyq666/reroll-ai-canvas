const {contextBridge, ipcRenderer, webFrame} = require('electron');

const pages = new Map([
  ['/static/smart-canvas.html', 'frame-canvas'],
  ['/static/online.html', 'frame-online'],
]);

// Keep Node and preloads out of subframes. Observe the real DOM event in the
// isolated world and consume it synchronously, before awaiting the PNG.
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
      && (event.metaKey || event.ctrlKey) && event.shiftKey && !event.altKey && event.key.toLowerCase() === 'c';
    const button = event.type === 'click' && event.composedPath().some(node => node.matches?.(selector));
    if (!shortcut && !button) return;
    gesture = {event, frame, id, document: page.document};
  };
  page.addEventListener('keydown', capture, true);
  page.addEventListener('click', capture, true);
  page.addEventListener('pagehide', cancel, {once: true});
}

async function writePng(png) {
  const input = gesture;
  gesture = null;
  const data = Promise.resolve(png).catch(() => null);
  if (!input?.event.eventPhase || !navigator.userActivation.isActive || !document.hasFocus()) return 'denied';
  const {frame, id} = input;
  const token = frame ? webFrame.getFrameForSelector('#' + id)?.frameToken : webFrame.frameToken;
  if (!token) return 'denied';
  const request = ++revision;
  const blob = await data;
  if (!(blob instanceof Blob) || blob.type !== 'image/png') return 'prepare-failed';
  if (blob.size > 64 * 1024 * 1024) return 'too-large';
  const bytes = await blob.arrayBuffer();
  // A slow download must never use a later gesture to overwrite a newer copy.
  if (request !== revision) return 'denied';
  if (frame && (document.activeElement !== frame || !frame.classList.contains('active')
      || frame.contentDocument !== input.document)) return 'denied';
  return ipcRenderer.invoke('reroll-canvas:write-png', token, bytes);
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
}
