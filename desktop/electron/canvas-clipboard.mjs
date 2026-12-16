import {allowedCanvasClipboardSender} from './security.mjs';

const PNG_HEADER = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const PNG_END = Buffer.from('0000000049454e44ae426082', 'hex');
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_PIXELS = 40_000_000;
const MAX_EDGE = 30_000;

function validatePng(bytes, nativeImage) {
  if (!(bytes instanceof ArrayBuffer) || bytes.byteLength < 45) return 'invalid-png';
  if (bytes.byteLength > MAX_BYTES) return 'too-large';
  const png = Buffer.from(bytes);
  if (!png.subarray(0, PNG_HEADER.length).equals(PNG_HEADER)
      || !png.subarray(-PNG_END.length).equals(PNG_END)) return 'invalid-png';

  // Bound allocation before invoking the decoder, then verify the actual result.
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  if (!width || !height) return 'invalid-png';
  if (width > MAX_EDGE || height > MAX_EDGE || width * height > MAX_PIXELS) return 'too-large';
  const image = nativeImage.createFromBuffer(png);
  const size = image.getSize();
  if (image.isEmpty() || size.width !== width || size.height !== height) return 'invalid-png';
  return null;
}

// Match the identity-only wire format in node-reference.js. Never grant
// arbitrary text writes or clipboard access to the web page.
function validNodeReference(text) {
  if (typeof text !== 'string' || text.length > 131072 || /[^\x20-\x7e]/.test(text)) return false;
  const match = /^Reroll workspace=(\S+) canvas=(\S+) nodes=(\S+)$/.exec(text);
  if (!match) return false;
  const ids = match[3].split(',');
  if (ids.length > 1000) return false;
  try {
    return [match[1], match[2], ...ids].every(field => {
      const value = decodeURIComponent(field);
      return value && !/[\x00-\x1f\x7f]/.test(value) && encodeURIComponent(value) === field;
    });
  } catch {
    return false;
  }
}

export function installCanvasClipboard(contents, origin, {isCurrent, nativeImage, writePng, writeReference, now = () => performance.now()}) {
  let gesture;
  const clear = () => { gesture = null; };
  const remember = kind => { gesture = {kind, frame: contents.focusedFrame, time: now()}; };
  contents.on('blur', clear);
  contents.on('did-start-navigation', clear);
  contents.on('before-input-event', (_event, input) => {
    if (input.type !== 'keyDown' || input.isAutoRepeat) return;
    // Enter/Space can activate the copy menu item with the keyboard.
    if (input.key === 'Enter' || input.key === ' ') remember();
    if (!(input.meta || input.control) || input.alt) return;
    if (input.shift && input.key.toLowerCase() === 'c') remember('png');
    if (!input.shift && input.key.toLowerCase() === 'l') remember('reference');
  });
  contents.on('before-mouse-event', (_event, mouse) => {
    if (mouse.type === 'mouseUp' && mouse.button === 'left') remember();
  });

  function authorized(event, args, kind) {
    const input = gesture;
    clear();
    return input && (!input.kind || input.kind === kind) && now() - input.time <= 15_000
      && args.length === 2 && isCurrent() && allowedCanvasClipboardSender(event, contents, origin, args[0])
      && input.frame === contents.focusedFrame;
  }

  contents.ipc.handle('reroll-canvas:write-node-reference', async (event, ...args) => {
    try {
      if (!authorized(event, args, 'reference')
          || new URL(contents.focusedFrame.url).pathname !== '/static/smart-canvas.html') return 'denied';
      if (!validNodeReference(args[1])) return 'invalid-reference';
      await writeReference(args[1]);
      return 'ok';
    } catch {
      return 'write-failed';
    }
  });

  contents.ipc.handle('reroll-canvas:write-png', async (event, ...args) => {
    const [, bytes] = args;
    try {
      // Fetching the original and converting it to PNG can take a few seconds.
      if (!authorized(event, args, 'png')) return 'denied';
      const failure = validatePng(bytes, nativeImage);
      if (failure) return failure;
    } catch {
      return 'invalid-png';
    }
    try {
      await writePng(bytes);
      return 'ok';
    } catch {
      return 'write-failed';
    }
  });
}
