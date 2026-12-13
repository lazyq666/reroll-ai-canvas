import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  ENTRY_INITIAL_PAN_X,
  ENTRY_MS,
  LOADER_BEATS,
  LOADER_CYCLE_MS,
  LOADER_VIEWBOX,
  LOCKUP_VIEWBOX,
  MARK_STATIC_PATH,
  WORDMARK_GLYPHS,
  buildEyePath,
  computeGlyphFrame,
  computeMarkFrame,
  evalEntryState,
  evalLoaderState,
  restMarkState,
} from '../static/js/infinite-canvas-ui/brand-motion.js';

const LOGO_SVG = readFileSync(new URL('../static/images/brand/logo.svg', import.meta.url), 'utf8');
const LOGO_DARK_SVG = readFileSync(new URL('../static/images/brand/logo-dark.svg', import.meta.url), 'utf8');
const WORDMARK_SVG = readFileSync(new URL('../static/images/brand/wordmark.svg', import.meta.url), 'utf8');
const WORDMARK_DARK_SVG = readFileSync(new URL('../static/images/brand/wordmark-dark.svg', import.meta.url), 'utf8');

test('static geometry in brand-motion.js matches logo.svg, wordmark.svg, and dark D2 assets', () => {
  const logoPath = LOGO_SVG.match(/d="([^"]+)"/)[1];
  assert.equal(MARK_STATIC_PATH, logoPath);
  assert.ok(LOGO_SVG.includes(`viewBox="${LOADER_VIEWBOX.join(' ')}"`));
  assert.ok(LOGO_DARK_SVG.includes(`viewBox="${LOADER_VIEWBOX.join(' ')}"`));
  assert.ok(LOGO_DARK_SVG.includes('fill="#FFFFFF"'), 'logo-dark.svg must preserve solid white scleras');
  assert.ok(LOGO_DARK_SVG.includes('fill="#0A0A0A"'), 'logo-dark.svg must preserve dark pupils');
  assert.ok(WORDMARK_SVG.includes(`viewBox="${LOCKUP_VIEWBOX.join(' ')}"`));
  assert.ok(WORDMARK_DARK_SVG.includes(`viewBox="${LOCKUP_VIEWBOX.join(' ')}"`));
  for (const glyph of WORDMARK_GLYPHS) {
    assert.ok(WORDMARK_SVG.includes(`d="${glyph.d}"`), `wordmark.svg missing glyph ${glyph.id}`);
    assert.ok(WORDMARK_DARK_SVG.includes(`d="${glyph.d}"`), `wordmark-dark.svg missing glyph ${glyph.id}`);
  }
});

test('durations fit within four seconds and loader stops on exact rest beats', () => {
  assert.ok(ENTRY_MS > 0 && ENTRY_MS <= 4000);
  assert.ok(LOADER_CYCLE_MS > 0 && LOADER_CYCLE_MS <= 4000);
  assert.deepEqual(LOADER_BEATS, [0, LOADER_CYCLE_MS]);
});

test('L5 loader rests on exact static pose at cycle boundaries and wraps seamlessly', () => {
  const rest = restMarkState();
  const start = evalLoaderState(0);
  const end = evalLoaderState(LOADER_CYCLE_MS - 0.001);

  for (const key of ['tx', 'ty', 'rot', 'sx', 'sy', 'skewX', 'curl', 'openL', 'openR', 'smileL', 'smileR', 'gxL', 'gyL', 'gxR', 'gyR']) {
    assert.ok(Math.abs(start[key] - rest[key]) < 1e-3, `start.${key} differs from rest: ${start[key]} vs ${rest[key]}`);
    assert.ok(Math.abs(end[key] - rest[key]) < 1e-3, `end.${key} differs from rest: ${end[key]} vs ${rest[key]}`);
  }
  assert.deepEqual(
    computeMarkFrame(evalLoaderState(LOADER_CYCLE_MS * 3 + 420)),
    computeMarkFrame(evalLoaderState(420)),
  );
});

test('L5 loader performs multi-directional saccadic scans, head tilt, and curved blinks', () => {
  let minGx = Infinity;
  let maxGx = -Infinity;
  let minRot = Infinity;
  let maxRot = -Infinity;
  let minOpen = Infinity;

  for (let ms = 0; ms < LOADER_CYCLE_MS; ms += 20) {
    const state = evalLoaderState(ms);
    const frame = computeMarkFrame(state);
    assert.ok(!JSON.stringify(frame).includes('NaN'), `NaN frame at ${ms}ms`);
    minGx = Math.min(minGx, state.gxL);
    maxGx = Math.max(maxGx, state.gxL);
    minRot = Math.min(minRot, state.rot);
    maxRot = Math.max(maxRot, state.rot);
    minOpen = Math.min(minOpen, state.openL, state.openR);
  }

  assert.ok(minGx < -20 && maxGx > 20, `expected wide horizontal gaze scan, got [${minGx}, ${maxGx}]`);
  assert.ok(minRot < -5 && maxRot > 5, `expected playful head tilt, got [${minRot}, ${maxRot}]`);
  assert.ok(minOpen < 0.25 && minOpen > 0.04, `expected curved almond blink slit, got minOpen=${minOpen}`);
});

test('E3 entry peels in, plays twin-loop wink, and settles pixel-accurately onto static lockup', () => {
  const start = evalEntryState(0);
  assert.equal(start.panX, ENTRY_INITIAL_PAN_X);
  assert.equal(start.markState.opacity, 0);

  // Twin `ll` counter-wink peaks around 2.05 s and paper buddy returns a crescent smile around 2.22 s.
  const wink = evalEntryState(2050);
  assert.ok(wink.glyphs[4].dotScale > 0.7, 'first l loop dot should appear during wink');
  assert.ok(wink.glyphs[5].dotScale > 0.5, 'second l loop dot should appear during wink');

  const returnSmile = evalEntryState(2220);
  assert.ok(returnSmile.markState.smileL > 0.5 && returnSmile.markState.smileR > 0.5, 'paper buddy should smile-blink back');

  // Final frame matches exact static lockup.
  const end = evalEntryState(ENTRY_MS);
  const rest = restMarkState();
  assert.equal(end.panX, 0);
  for (const key of ['tx', 'ty', 'rot', 'sx', 'sy', 'skewX', 'curl', 'openL', 'openR', 'smileL', 'smileR', 'gxL', 'gyL', 'gxR', 'gyR', 'opacity']) {
    assert.ok(Math.abs(end.markState[key] - rest[key]) < 1e-3, `end.markState.${key} differs from rest`);
  }
  WORDMARK_GLYPHS.forEach((glyph, idx) => {
    const frame = computeGlyphFrame(glyph, end.glyphs[idx]);
    assert.equal(frame.fullOpacity, '1.000', `glyph ${glyph.id} should be fully revealed at end`);
    assert.equal(frame.transform, null, `glyph ${glyph.id} should have no residual transform at end`);
    assert.equal(frame.dotTransform, 'translate(44 46) scale(0)', `glyph ${glyph.id} wink dot should be hidden at end`);
  });
});

test('parametric cubic-Bezier eye builder stays smooth and valid across open and smile ranges', () => {
  for (const open of [0.06, 0.25, 0.6, 1, 1.12]) {
    for (const smile of [0, 0.25, 0.6, 1]) {
      const path = buildEyePath(66, 121, open, smile);
      assert.match(path, /^M-?\d.*C.*Z$/);
      assert.ok(!path.includes('NaN'));
    }
  }
  assert.equal(buildEyePath(66, 121, 0, 0), '');
});
