const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright');

const root = path.resolve(__dirname, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'static/frontend-assets.json'))).assets;
const assetUrl = name => '/' + name + '?v=' + manifest[name].version;

const makeSvg = (w, h, color) => 'data:image/svg+xml,' + encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="${w}" height="${h}" fill="${color}"/></svg>`
);

const server = http.createServer((req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  if (pathname === '/fixture') {
    return res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html>
      <html lang="zh-CN" data-ui-theme="light">
      <head>
        <link rel="stylesheet" href="${assetUrl('static/css/design-tokens.css')}">
        <link rel="stylesheet" href="${assetUrl('static/css/smart-canvas.css')}">
      </head>
      <body style="margin:0;padding:20px;">
        <ic-segmented-control id="compareFitControl" class="compare-fit-control" size="small" label="原图适配方式" value="width" data-legal-combination="single-label">
          <button type="button" data-value="width">宽度撑满</button>
          <button type="button" data-value="height">高度撑满</button>
        </ic-segmented-control>
        <div id="previewStage" class="preview-stage compare-on" style="--compare-pos:50%;">
          <div id="previewFrame" class="preview-frame">
            <img id="previewCurrentImage" class="preview-current" alt="current">
            <div id="previewCompareLayer" class="preview-compare-layer">
              <img id="previewCompareImage" alt="original">
            </div>
            <div id="previewCompareHandle" class="preview-compare-handle"></div>
          </div>
        </div>
        <script type="module">
          import '${assetUrl('static/js/infinite-canvas-ui/core.js')}';
          import '${assetUrl('static/js/infinite-canvas-ui/navigation-command/segmented-control.js')}';
          await customElements.whenDefined('ic-segmented-control');
          window.fixtureReady = true;
        </script>
      </body>
      </html>`);
  }
  const file = path.resolve(root, '.' + pathname);
  if (!file.startsWith(root + path.sep)) return res.writeHead(403).end();
  fs.readFile(file, (error, data) => {
    if (error) return res.writeHead(404).end();
    const contentType = {
      '.js': 'text/javascript',
      '.css': 'text/css',
      '.html': 'text/html',
      '.svg': 'image/svg+xml',
      '.json': 'application/json',
    }[path.extname(file)] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': contentType }).end(data);
  });
});

function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `missing function ${name}`);
  const end = source.indexOf('\nfunction ', start + 1);
  return source.slice(start, end < 0 ? undefined : end);
}

(async () => {
  const imageStudioSource = fs.readFileSync(path.join(root, 'static/js/smart-canvas/image-studio.js'), 'utf8');
  const injectedFunctions = [
    extractFunction(imageStudioSource, 'setImageStudioControlValue'),
    extractFunction(imageStudioSource, 'previewCompareAspectRatio'),
    extractFunction(imageStudioSource, 'syncPreviewCompareImageLayout'),
    extractFunction(imageStudioSource, 'setPreviewCompareFitMode'),
    extractFunction(imageStudioSource, 'syncPreviewFrameSize'),
  ].join('\n');

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.IC_BROWSER_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  });
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));

    await page.goto(origin + '/fixture');
    await page.waitForFunction(() => window.fixtureReady);

    const result = await page.evaluate(async ({ injectedFunctions, wideCurrent, squareSource, squareCurrent, wideSource }) => {
      window.panoramaState = { enabled: false };
      window.previewCompareFitMode = 'width';
      window.previewCompareIndex = 0;
      window.previewCompareSources = () => [];
      window.eval(injectedFunctions + '; window.syncPreviewFrameSize = syncPreviewFrameSize; window.setPreviewCompareFitMode = setPreviewCompareFitMode;');

      const fitControl = document.getElementById('compareFitControl');
      fitControl.addEventListener('ic-change', event => window.setPreviewCompareFitMode(event.detail?.value));

      const loadImage = (img, src) => new Promise((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = reject;
        img.src = src;
      });

      const currentImg = document.getElementById('previewCurrentImage');
      const compareImg = document.getElementById('previewCompareImage');
      const frame = document.getElementById('previewFrame');

      // Case 1: 16:9 current (800x450) vs 1:1 source (1000x1000) — e.g. horizontal outpaint
      currentImg.style.width = '800px';
      currentImg.style.height = '450px';
      await Promise.all([loadImage(currentImg, wideCurrent), loadImage(compareImg, squareSource)]);
      window.syncPreviewFrameSize();

      const measure = () => ({
        frameW: Math.round(frame.getBoundingClientRect().width),
        frameH: Math.round(frame.getBoundingClientRect().height),
        imgW: Math.round(parseFloat(compareImg.style.width)),
        imgH: Math.round(parseFloat(compareImg.style.height)),
        left: Math.round(parseFloat(compareImg.style.left)),
        top: Math.round(parseFloat(compareImg.style.top)),
        mode: compareImg.dataset.compareFitMode,
      });

      const case1FitWidth = measure();

      // Switch to fit height via segmented control click
      fitControl.querySelector('button[data-value="height"]').click();
      const case1FitHeight = measure();

      // Case 2: 1:1 current (600x600) vs 16:9 source (1600x900) — e.g. vertical outpaint
      currentImg.style.width = '600px';
      currentImg.style.height = '600px';
      await Promise.all([loadImage(currentImg, squareCurrent), loadImage(compareImg, wideSource)]);
      window.syncPreviewFrameSize();
      const case2FitHeight = measure();

      fitControl.querySelector('button[data-value="width"]').click();
      const case2FitWidth = measure();

      return { case1FitWidth, case1FitHeight, case2FitHeight, case2FitWidth };
    }, {
      injectedFunctions,
      wideCurrent: makeSvg(800, 450, '#2563eb'),
      squareSource: makeSvg(1000, 1000, '#f59e0b'),
      squareCurrent: makeSvg(600, 600, '#10b981'),
      wideSource: makeSvg(1600, 900, '#ef4444'),
    });

    // Case 1 (800x450 frame, 1:1 source):
    // Fit width -> 800x800 centered vertically (top = -175)
    assert.deepEqual(result.case1FitWidth, { frameW: 800, frameH: 450, imgW: 800, imgH: 800, left: 0, top: -175, mode: 'width' });
    // Fit height -> 450x450 centered horizontally (left = 175)
    assert.deepEqual(result.case1FitHeight, { frameW: 800, frameH: 450, imgW: 450, imgH: 450, left: 175, top: 0, mode: 'height' });

    // Case 2 (600x600 frame, 16:9 source):
    // Fit height -> 1067x600 centered horizontally (left = -233)
    assert.deepEqual(result.case2FitHeight, { frameW: 600, frameH: 600, imgW: 1067, imgH: 600, left: -233, top: 0, mode: 'height' });
    // Fit width -> 600x338 centered vertically (top = 131)
    assert.deepEqual(result.case2FitWidth, { frameW: 600, frameH: 600, imgW: 600, imgH: 338, left: 0, top: 131, mode: 'width' });

    assert.deepEqual(errors, [], `unexpected page errors: ${errors.join('; ')}`);
    console.log('PASS: preview compare fit-width and fit-height toggle & geometry.');
  } finally {
    await browser.close();
    server.close();
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
