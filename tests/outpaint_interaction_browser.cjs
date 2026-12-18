const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright');

const root = path.resolve(__dirname, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'static/frontend-assets.json'))).assets;
const assetUrl = name => '/' + name + '?v=' + manifest[name].version;

const SAMPLE_SVG = 'data:image/svg+xml,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="1000"><rect width="1000" height="1000" fill="#4f46e5"/><circle cx="500" cy="500" r="240" fill="#f8fafc"/></svg>'
);

const server = http.createServer((req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  if (pathname === '/fixture') {
    return res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html>
      <html lang="zh-CN" data-ui-theme="light">
      <head>
        <link rel="stylesheet" href="${assetUrl('static/css/design-tokens.css')}">
      </head>
      <body style="margin:0;padding:0;">
        <script type="module">
          import '${assetUrl('static/js/infinite-canvas-ui/core.js')}';
          import '${assetUrl('static/js/infinite-canvas-ui/ai-processor-dialog.js')}';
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

(async () => {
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

    // Mount and open outpaint dialog
    await page.evaluate(async sampleSvg => {
      await customElements.whenDefined('ic-ai-processor-dialog');
      const dialog = document.createElement('ic-ai-processor-dialog');
      dialog.processor = 'outpaint';
      dialog.sourceImage = sampleSvg;
      dialog.sourceAlt = 'Test Source';
      dialog.sourceWidth = 1000;
      dialog.sourceHeight = 1000;
      dialog.models = [
        { id: 'p1|m1', rawModel: 'm1', name: 'Model One', providerId: 'p1', providerName: 'P1' },
        { id: 'p2|m2', rawModel: 'm2', name: 'Model Two', providerId: 'p2', providerName: 'P2' },
      ];
      dialog.defaultModel = 'p2|m2';
      document.body.append(dialog);
      await dialog.show();
    }, SAMPLE_SVG);

    // 1. Outpaint UI: Image model and Aspect ratio & resolution stacked in two rows
    const layoutBoxes = await page.evaluate(() => {
      const dialog = document.querySelector('ic-ai-processor-dialog');
      const modelField = dialog.querySelector('.ai-processor-output-settings > .ai-processor-field:first-child');
      const settingsField = dialog.querySelector('.ai-processor-output-settings > .ai-processor-generation-settings');
      const m = modelField.getBoundingClientRect();
      const s = settingsField.getBoundingClientRect();
      return {
        modelTop: Math.round(m.top),
        modelBottom: Math.round(m.bottom),
        modelWidth: Math.round(m.width),
        settingsTop: Math.round(s.top),
        settingsWidth: Math.round(s.width),
        selectedModel: dialog.selectedModel,
      };
    });
    assert.equal(layoutBoxes.selectedModel, 'p2|m2', 'defaultModel should be respected');
    assert.ok(layoutBoxes.settingsTop >= layoutBoxes.modelBottom, `expected settings below model row, got modelBottom=${layoutBoxes.modelBottom}, settingsTop=${layoutBoxes.settingsTop}`);
    assert.ok(Math.abs(layoutBoxes.modelWidth - layoutBoxes.settingsWidth) <= 4, `expected full-width stacked rows, got ${layoutBoxes.modelWidth} vs ${layoutBoxes.settingsWidth}`);

    // 5. Dynamic default prompt reflects fill color (white -> black -> #3b82f6), and preserves user edits
    const promptChecks = await page.evaluate(() => {
      const dialog = document.querySelector('ic-ai-processor-dialog');
      const initial = dialog.prompt;
      dialog.querySelector('[data-fill-color="#000000"]').click();
      const afterBlack = dialog.prompt;
      const customField = dialog.querySelector('ic-color-field');
      customField.value = '#3B82F6';
      customField.dispatchEvent(new Event('change', { bubbles: true }));
      const afterCustom = dialog.prompt;
      dialog.querySelector('[data-fill-color="#ffffff"]').click();
      const afterWhite = dialog.prompt;

      // User manually edits prompt; changing color afterwards must not overwrite custom prompt
      const textarea = dialog.querySelector('ic-textarea[name="outpaint-prompt"]');
      textarea.value = 'Custom scene continuation';
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
      dialog.querySelector('[data-fill-color="#000000"]').click();
      const afterManualEditAndBlack = dialog.prompt;

      return { initial, afterBlack, afterCustom, afterWhite, afterManualEditAndBlack };
    });
    assert.equal(promptChecks.initial, 'Remove the white solid-color area and fill the scene');
    assert.equal(promptChecks.afterBlack, 'Remove the black solid-color area and fill the scene');
    assert.equal(promptChecks.afterCustom, 'Remove the #3b82f6 solid-color area and fill the scene');
    assert.equal(promptChecks.afterWhite, 'Remove the white solid-color area and fill the scene');
    assert.equal(promptChecks.afterManualEditAndBlack, 'Custom scene continuation');

    // 3. Drag source image inside expanded outpaint canvas
    await page.evaluate(() => {
      const dialog = document.querySelector('ic-ai-processor-dialog');
      dialog.outpaint = { left: 500, right: 500, top: 400, bottom: 400, atLimit: false };
      dialog.syncOutpaintVisual();
      dialog.syncActions();
    });
    const beforeDrag = await page.evaluate(() => {
      const dialog = document.querySelector('ic-ai-processor-dialog');
      const img = dialog.querySelector('[data-outpaint-source]');
      const rect = img.getBoundingClientRect();
      return {
        movable: img.dataset.movable,
        outpaint: { ...dialog.outpaint },
        size: dialog.outpaintSize(),
        centerX: rect.left + rect.width / 2,
        centerY: rect.top + rect.height / 2,
      };
    });
    assert.equal(beforeDrag.movable, 'true');
    await page.mouse.move(beforeDrag.centerX, beforeDrag.centerY);
    await page.mouse.down();
    await page.mouse.move(beforeDrag.centerX - 60, beforeDrag.centerY + 40, { steps: 6 });
    await page.mouse.up();

    const afterDrag = await page.evaluate(() => {
      const dialog = document.querySelector('ic-ai-processor-dialog');
      return {
        outpaint: { ...dialog.outpaint },
        size: dialog.outpaintSize(),
      };
    });
    assert.deepEqual(afterDrag.size, beforeDrag.size, 'dragging source image must keep total outpaint canvas size unchanged');
    assert.ok(afterDrag.outpaint.left < beforeDrag.outpaint.left, 'dragging left should decrease left padding');
    assert.ok(afterDrag.outpaint.right > beforeDrag.outpaint.right, 'dragging left should increase right padding');
    assert.ok(afterDrag.outpaint.top > beforeDrag.outpaint.top, 'dragging down should increase top padding');
    assert.ok(afterDrag.outpaint.bottom < beforeDrag.outpaint.bottom, 'dragging down should decrease bottom padding');
    assert.ok(afterDrag.outpaint.left >= 0 && afterDrag.outpaint.right >= 0 && afterDrag.outpaint.top >= 0 && afterDrag.outpaint.bottom >= 0);

    // 4. Adaptive aspect ratio switching after expanding canvas: does NOT reset to minimal source size & keeps relative position
    const ratioSequence = await page.evaluate(() => {
      const dialog = document.querySelector('ic-ai-processor-dialog');
      // Start from an expanded canvas (2000x2000) with source positioned near left-top (left: 100, right: 900, top: 200, bottom: 800)
      dialog.outpaint = { left: 100, right: 900, top: 200, bottom: 800, atLimit: false };
      dialog.syncOutpaintVisual();
      const startArea = dialog.outpaintSize().width * dialog.outpaintSize().height;

      dialog.applyOutpaintAspectRatio('16:9');
      const wide = { outpaint: { ...dialog.outpaint }, size: dialog.outpaintSize() };

      dialog.applyOutpaintAspectRatio('9:16');
      const tall = { outpaint: { ...dialog.outpaint }, size: dialog.outpaintSize() };

      dialog.applyOutpaintAspectRatio('1:1');
      const square = { outpaint: { ...dialog.outpaint }, size: dialog.outpaintSize() };

      dialog.applyOutpaintAspectRatio('source');
      const sourceRatio = { outpaint: { ...dialog.outpaint }, size: dialog.outpaintSize() };

      return { startArea, wide, tall, square, sourceRatio };
    });

    // 16:9 should stay around 4M area (not reset to minimal 1778x1000 = 1.78M!)
    const wideArea = ratioSequence.wide.size.width * ratioSequence.wide.size.height;
    assert.ok(Math.abs(wideArea - ratioSequence.startArea) / ratioSequence.startArea < 0.03, `expected adaptive 16:9 area ~${ratioSequence.startArea}, got ${wideArea}`);
    assert.ok(Math.abs(ratioSequence.wide.size.width / ratioSequence.wide.size.height - 16 / 9) < 0.02);
    // Relative source position (left < right, top < bottom) preserved
    assert.ok(ratioSequence.wide.outpaint.left < ratioSequence.wide.outpaint.right, 'horizontal relative position should stay left-biased');
    assert.ok(ratioSequence.wide.outpaint.top < ratioSequence.wide.outpaint.bottom, 'vertical relative position should stay top-biased');

    // Switching 16:9 -> 9:16 -> 1:1 -> source should NOT grow unbounded or reset to 1000x1000
    assert.ok(Math.abs(ratioSequence.tall.size.width / ratioSequence.tall.size.height - 9 / 16) < 0.02);
    assert.ok(Math.abs(ratioSequence.square.size.width - 2000) <= 10 && Math.abs(ratioSequence.square.size.height - 2000) <= 10, `expected ~2000x2000, got ${ratioSequence.square.size.width}x${ratioSequence.square.size.height}`);
    assert.ok(ratioSequence.sourceRatio.size.width >= 1980 && ratioSequence.sourceRatio.size.height >= 1980, 'clicking source ratio should keep expanded scale instead of resetting to 1000x1000');

    assert.deepEqual(errors, [], `unexpected page errors: ${errors.join('; ')}`);
    console.log('PASS: outpaint 2-row layout, dynamic fill-color prompt, source image drag, and adaptive aspect ratio switching.');
  } finally {
    await browser.close();
    server.close();
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
