import {
  ENTRY_MS,
  LOADER_BEATS,
  LOADER_CYCLE_MS,
  LOCKUP_HEIGHT,
  LOCKUP_VIEWBOX,
  LOCKUP_WIDTH,
  VIEWBOX,
  WORDMARK_GLYPHS,
  computeGlyphFrame,
  evalEntryState,
  evalLoaderState,
  restMarkState,
} from '/static/js/infinite-canvas-ui/brand-motion.js?v=asset-42ff2b3c8737';
import {
  createMarkRig,
} from '/static/js/infinite-canvas-ui/feedback-progress/brand-loader.js?v=asset-15aeb527703d';

const STORAGE_KEY = 'studio_brand_entry_seen';
const SVG_NS = 'http://www.w3.org/2000/svg';

// Choreography in milliseconds:
// 0 – 2550 ms: E3 paper peel, wordmark write, twin-loop wink, rest settle.
// 2670 – 3320 ms: dock onto the visible sidebar logo or shrink in place.
const WORDMARK_STATE_AT = 840;
const DOCK_REQUEST_AT = 1350;
const WAIT_AT = ENTRY_MS;
const HOLD_BEFORE_DOCK_MS = 120;
const DOCK_MS = 650;
const FADE_LEAD = 420;
const FADE_MS = 450;
const STATUS_MS = 320;
const REDUCED_HOLD_MS = 220;
const NARROW_DOCK_SCALE = 0.88;
const MAX_FRAME_MS = 64;
// The mark in wordmark.svg is centered at (118, 118) and scales the standalone logo.
const LOCKUP_MARK_CENTER = 118;
const LOCKUP_MARK_VIEWBOX_SIZE = VIEWBOX * 0.5380952380952381;

const root = document.getElementById('studioEntryMotion');
const stage = document.getElementById('studioEntryStage');
const lockup = root?.querySelector('.studio-entry-lockup');
const status = root?.querySelector('.studio-entry-status');
const grid = root?.querySelector('.studio-entry-grid');

const clamp01 = value => (value < 0 ? 0 : value > 1 ? 1 : value);
const span = (time, start, end) => clamp01((time - start) / (end - start));
const lerp = (from, to, amount) => from + (to - from) * amount;
const easeInOutCubic = t => (t < 0.5 ? 4 * t * t * t : 1 - ((-2 * t + 2) ** 3) / 2);
const easeOutCubic = t => 1 - (1 - t) ** 3;

function createSvgElement(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attrs)) {
    node.setAttribute(name, String(value));
  }
  return node;
}

function alreadySeen() {
  try { return localStorage.getItem(STORAGE_KEY) === '1'; } catch (_) { return false; }
}

function isReloadNavigation() {
  const navigation = performance.getEntriesByType?.('navigation')?.[0];
  return navigation?.type === 'reload' || performance.navigation?.type === 1;
}

function rememberSeen() {
  try { localStorage.setItem(STORAGE_KEY, '1'); } catch (_) {}
}

function sessionIsVisible() {
  const state = document.documentElement.getAttribute('data-account-session');
  return state !== 'checking' && state !== 'error';
}

function afterSessionVisible(callback) {
  if (sessionIsVisible()) {
    callback();
    return;
  }
  const observer = new MutationObserver(() => {
    if (!sessionIsVisible()) return;
    observer.disconnect();
    callback();
  });
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-account-session'],
  });
}

function routeIsReady() {
  return !document.documentElement.classList.contains('studio-route-booting');
}

function afterRouteReady(callback) {
  if (routeIsReady()) {
    callback();
    return;
  }
  const observer = new MutationObserver(() => {
    if (!routeIsReady()) return;
    observer.disconnect();
    callback();
  });
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
}

let completed = false;

function finish() {
  if (completed) return;
  completed = true;
  rememberSeen();
  root.classList.remove('is-loading');
  root.dataset.entryState = 'finished';
  window.dispatchEvent(new CustomEvent('studio-entry-motion-complete'));
  setTimeout(() => root.remove(), FADE_MS + 60);
}

function nextBeat(ms) {
  const cycles = Math.floor(ms / LOADER_CYCLE_MS);
  const rest = ms - cycles * LOADER_CYCLE_MS;
  return cycles * LOADER_CYCLE_MS + LOADER_BEATS.find(beat => beat >= rest);
}

function createEntryRig(container) {
  const svg = createSvgElement('svg', {
    class: 'studio-entry-svg',
    viewBox: LOCKUP_VIEWBOX.join(' '),
    focusable: 'false',
    'aria-hidden': 'true',
  });
  const defs = createSvgElement('defs');
  svg.append(defs);

  const sceneG = createSvgElement('g', { fill: 'currentColor' });
  svg.append(sceneG);

  // Rest mark anchor: translate(118 118) matches static wordmark.svg (Reroll.svg) to sub-pixel accuracy.
  const markCarrier = createSvgElement('g', { transform: `translate(${LOCKUP_MARK_CENTER} ${LOCKUP_MARK_CENTER})` });
  const markRig = createMarkRig(markCarrier, { standalone: false });
  sceneG.append(markCarrier);

  // Rest wordmark anchor: translate(278 23) matches static wordmark.svg (Reroll.svg).
  const wordCarrier = createSvgElement('g', { transform: 'translate(278 23)' });
  const glyphCtrls = WORDMARK_GLYPHS.map((glyph, idx) => {
    const maskId = `studioEntryGlyphMask_${idx}`;
    const mask = createSvgElement('mask', {
      id: maskId,
      maskUnits: 'userSpaceOnUse',
      x: '-70',
      y: '-70',
      width: '310',
      height: '350',
    });
    const strokeEls = glyph.strokes.map(stroke => {
      const path = createSvgElement('path', {
        d: stroke.d,
        fill: 'none',
        stroke: 'white',
        'stroke-width': stroke.w,
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
        pathLength: '1000',
        'stroke-dasharray': '1020 2100',
        'stroke-dashoffset': '1040',
      });
      mask.append(path);
      return path;
    });
    const fullRect = createSvgElement('rect', {
      x: '-70',
      y: '-70',
      width: '310',
      height: '350',
      fill: 'white',
      opacity: '0',
    });
    mask.append(fullRect);
    defs.append(mask);

    const posG = createSvgElement('g', { transform: `translate(${glyph.tx} 0)` });
    const animG = createSvgElement('g');
    const maskedG = createSvgElement('g', { mask: `url(#${maskId})` });
    maskedG.append(createSvgElement('path', { 'fill-rule': 'evenodd', d: glyph.d }));
    animG.append(maskedG);

    let loopDot = null;
    if (glyph.id === 'l1' || glyph.id === 'l2') {
      loopDot = createSvgElement('ellipse', {
        cx: '0',
        cy: '0',
        rx: '8.8',
        ry: '10.8',
        transform: 'translate(44 46) scale(0)',
      });
      animG.append(loopDot);
    }

    posG.append(animG);
    wordCarrier.append(posG);
    return { glyph, strokeEls, fullRect, animG, loopDot };
  });

  sceneG.append(wordCarrier);
  container.replaceChildren(svg);

  function applyGlyphs(glyphStates) {
    glyphCtrls.forEach((ctrl, idx) => {
      const frame = computeGlyphFrame(ctrl.glyph, glyphStates[idx]);
      ctrl.strokeEls.forEach((el, sIdx) => el.setAttribute('stroke-dashoffset', frame.dashOffsets[sIdx]));
      ctrl.fullRect.setAttribute('opacity', frame.fullOpacity);
      if (frame.transform) ctrl.animG.setAttribute('transform', frame.transform);
      else ctrl.animG.removeAttribute('transform');
      if (ctrl.loopDot) ctrl.loopDot.setAttribute('transform', frame.dotTransform);
    });
  }

  return { sceneG, markRig, wordCarrier, applyGlyphs };
}

function run() {
  root.dataset.entryRuntime = 'ready';
  if (isReloadNavigation() || alreadySeen()) {
    root.remove();
    return;
  }

  afterSessionVisible(() => {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
      root.dataset.entryState = 'reduced';
      afterRouteReady(() => setTimeout(finish, REDUCED_HOLD_MS));
      return;
    }

    const rig = createEntryRig(stage);
    const settledGlyphs = evalEntryState(ENTRY_MS).glyphs;

    let geometry = measureStart();
    let dockRequested = false;
    let clock = 0;
    let last = null;
    let loadStart = null;
    let dockStart = null;
    let wordsSettled = false;

    function measureStart() {
      const width = innerWidth;
      const height = innerHeight;
      const baseWidth = Math.round(
        Math.min(width - 48, Math.max(260, Math.min(520, width * 0.44, height * 0.85))),
      );
      const baseHeight = baseWidth * (LOCKUP_HEIGHT / LOCKUP_WIDTH);
      stage.style.width = `${baseWidth}px`;
      stage.style.height = `${baseHeight}px`;
      status.style.left = `${(baseWidth * 0.278).toFixed(2)}px`;
      status.style.top = `${(baseHeight + 18).toFixed(2)}px`;
      status.style.fontSize = '12px';
      return {
        baseWidth,
        baseHeight,
        center: {
          x: width / 2 - baseWidth / 2,
          y: height / 2 - baseHeight / 2,
          k: 1,
        },
        dock: {
          x: width / 2 - (baseWidth * NARROW_DOCK_SCALE) / 2,
          y: height / 2 - (baseHeight * NARROW_DOCK_SCALE) / 2,
          k: NARROW_DOCK_SCALE,
        },
      };
    }

    function requestDock() {
      dockRequested = true;
      if (matchMedia('(min-width: 721px)').matches) {
        window.dispatchEvent(new CustomEvent('studio-entry-motion-dock'));
      }
    }

    function measureDock() {
      if (!matchMedia('(min-width: 721px)').matches) return;
      const wordmark = document.querySelector('.sidebar-logo-wordmark')?.getBoundingClientRect();
      const markOnly = !wordmark?.width;
      const target = markOnly ? document.querySelector('.sidebar-logo-mark')?.getBoundingClientRect() : wordmark;
      if (!target?.width || !target.height) return;

      // The standalone logo and lockup draw the same mark at different SVG scales.
      const scale = target.width / (markOnly ? LOCKUP_MARK_VIEWBOX_SIZE : LOCKUP_WIDTH);
      const anchorX = markOnly ? LOCKUP_MARK_CENTER : LOCKUP_WIDTH / 2;
      const anchorY = markOnly ? LOCKUP_MARK_CENTER : LOCKUP_HEIGHT / 2;
      geometry.dock = {
        x: target.left + target.width / 2 - anchorX * scale,
        y: target.top + target.height / 2 - anchorY * scale,
        k: scale * LOCKUP_WIDTH / geometry.baseWidth,
        markOnly,
      };
    }

    function placement(time) {
      const toDock = dockStart === null ? 0 : easeInOutCubic(span(time, dockStart, dockStart + DOCK_MS));
      return {
        x: lerp(geometry.center.x, geometry.dock.x, toDock),
        y: lerp(geometry.center.y, geometry.dock.y, toDock),
        k: lerp(geometry.center.k, geometry.dock.k, toDock),
        toDock,
      };
    }

    function setState(state) {
      if (root.dataset.entryState !== state) root.dataset.entryState = state;
    }

    function renderFrame(time) {
      if (time < ENTRY_MS) {
        const entry = evalEntryState(time);
        rig.sceneG.setAttribute('transform', `translate(${entry.panX.toFixed(2)} 0)`);
        rig.markRig.apply(entry.markState);
        rig.applyGlyphs(entry.glyphs);
        return;
      }

      if (!wordsSettled) {
        wordsSettled = true;
        rig.sceneG.setAttribute('transform', 'translate(0 0)');
        rig.applyGlyphs(settledGlyphs);
      }

      const loading = loadStart !== null && (dockStart === null || time < dockStart);
      if (loading) {
        rig.markRig.apply(evalLoaderState(time - loadStart));
      } else {
        rig.markRig.apply(restMarkState());
      }
    }

    function frame(now) {
      clock += last === null ? 0 : Math.min(MAX_FRAME_MS, now - last);
      last = now;
      const time = clock;

      if (time >= DOCK_REQUEST_AT && !dockRequested) requestDock();
      if (time >= WAIT_AT && dockStart === null) {
        if (routeIsReady()) {
          dockStart = loadStart === null
            ? WAIT_AT + HOLD_BEFORE_DOCK_MS
            : loadStart + nextBeat(time - loadStart);
        } else if (loadStart === null) {
          loadStart = WAIT_AT;
          root.classList.add('is-loading');
        }
      }
      if (dockStart !== null && time >= dockStart && !geometry.docking) {
        geometry.docking = true;
        measureDock();
      }

      renderFrame(time);

      const place = placement(time);
      lockup.style.transform = `translate(${place.x.toFixed(2)}px, ${place.y.toFixed(2)}px) scale(${place.k.toFixed(4)})`;
      if (geometry.dock.markOnly) rig.wordCarrier.setAttribute('opacity', String(1 - easeOutCubic(span(place.toDock, 0, 0.65))));

      const statusIn = loadStart === null ? 0 : easeOutCubic(span(time, loadStart, loadStart + STATUS_MS));
      const statusOut = dockStart === null ? 1 : 1 - span(time, dockStart - 240, dockStart);
      status.style.opacity = String(statusIn * statusOut);
      grid.style.opacity = String(0.72 * easeOutCubic(span(time, WORDMARK_STATE_AT, WAIT_AT)) * (1 - place.toDock * 0.4));

      if (dockStart !== null && time >= dockStart + FADE_LEAD) finish();
      else setState(dockStart !== null && time >= dockStart ? 'docked' : time >= WORDMARK_STATE_AT ? 'wordmark' : 'mark');

      if (!completed || time < dockStart + DOCK_MS) requestAnimationFrame(frame);
    }

    addEventListener('resize', () => {
      if (dockStart === null) geometry = measureStart();
    });

    renderFrame(0);
    const startPlace = placement(0);
    lockup.style.transform = `translate(${startPlace.x.toFixed(2)}px, ${startPlace.y.toFixed(2)}px) scale(${startPlace.k.toFixed(4)})`;
    requestAnimationFrame(frame);
  });
}

if (root && stage && lockup) run();
