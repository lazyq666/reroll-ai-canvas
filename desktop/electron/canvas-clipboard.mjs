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

export function installCanvasClipboard(contents, origin, {isCurrent, nativeImage, writePng, now = () => performance.now()}) {
  let gesture;
  const clear = () => { gesture = null; };
  const remember = () => { gesture = {frame: contents.focusedFrame, time: now()}; };
  contents.on('blur', clear);
  contents.on('did-start-navigation', clear);
  contents.on('before-input-event', (_event, input) => {
    if (input.type !== 'keyDown' || input.isAutoRepeat) return;
    // Enter/Space can activate the copy menu item with the keyboard.
    if ((input.shift && (input.meta || input.control) && !input.alt && input.key.toLowerCase() === 'c')
        || input.key === 'Enter' || input.key === ' ') remember();
  });
  contents.on('before-mouse-event', (_event, mouse) => {
    if (mouse.type === 'mouseUp' && mouse.button === 'left') remember();
  });

  contents.ipc.handle('reroll-canvas:write-png', async (event, ...args) => {
    const input = gesture;
    clear();
    const [frameToken, bytes] = args;
    try {
      // Fetching the original and converting it to PNG can take a few seconds.
      if (!input || now() - input.time > 15_000 || args.length !== 2 || !isCurrent()
          || !allowedCanvasClipboardSender(event, contents, origin, frameToken)
          || input.frame !== contents.focusedFrame) return 'denied';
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
