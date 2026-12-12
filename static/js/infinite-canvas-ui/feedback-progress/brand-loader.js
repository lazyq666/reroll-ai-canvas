// Shared DOM rig and runtime for the Reroll 08B brand loading animation (L5).
// Every `ic-loading[loading-animation="brand"]` instance starts on the exact
// resting 08B mark, follows the 2.4 s Curious Radar loop on one shared rAF,
// pauses when hidden/off-screen/backgrounded, and holds the static mark under
// Reduced Motion.
import {
  LOADER_CYCLE_MS,
  LOADER_VIEWBOX,
  MARK_BASE_TRANSFORM,
  MARK_BROW_LEFT_PATH,
  MARK_BROW_RIGHT_PATH,
  MARK_LOCKUP_TRANSFORM,
  MARK_STATIC_TILT,
  computeMarkFrame,
  evalLoaderState,
  restMarkState,
} from '../brand-motion.js?v=asset-28d8c04f162c';

const SVG_NS = 'http://www.w3.org/2000/svg';
const loaders = new Map();
let uidCounter = 0;
let frameRequest = 0;
let reducedQuery = null;
let intersection = null;

function createSvgElement(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attrs)) {
    node.setAttribute(name, String(value));
  }
  return node;
}

/**
 * Build a live 08B mark SVG rig inheriting `currentColor`.
 * When `standalone` is true, creates and returns a top-level `<svg>`; otherwise
 * attaches into `parentNode` using the lockup mark scale.
 */
export function createMarkRig(parentNode = null, { standalone = true } = {}) {
  const uid = `rr08_${++uidCounter}`;
  const svg = standalone
    ? createSvgElement('svg', { viewBox: LOADER_VIEWBOX.join(' '), focusable: 'false', 'aria-hidden': 'true' })
    : null;

  const defs = createSvgElement('defs');
  const clipL = createSvgElement('clipPath', { id: `${uid}_cl` });
  const clipLPath = createSvgElement('path');
  clipL.append(clipLPath);

  const clipR = createSvgElement('clipPath', { id: `${uid}_cr` });
  const clipRPath = createSvgElement('path');
  clipR.append(clipRPath);

  const mask = createSvgElement('mask', {
    id: `${uid}_mask`,
    maskUnits: 'userSpaceOnUse',
    x: '-120',
    y: '-120',
    width: '600',
    height: '620',
  });
  mask.append(createSvgElement('rect', { x: '-120', y: '-120', width: '600', height: '620', fill: 'white' }));

  const eyeLG = createSvgElement('g', { transform: 'translate(110 140) rotate(19)' });
  const eyeLOpen = createSvgElement('path', { fill: 'black' });
  const pupilLWrap = createSvgElement('g', { 'clip-path': `url(#${uid}_cl)` });
  const pupilLG = createSvgElement('g');
  pupilLG.append(createSvgElement('ellipse', { rx: '31', ry: '36', fill: 'white' }));
  pupilLWrap.append(pupilLG);
  eyeLG.append(eyeLOpen, pupilLWrap);

  const eyeRG = createSvgElement('g', { transform: 'translate(263 152) rotate(19)' });
  const eyeROpen = createSvgElement('path', { fill: 'black' });
  const pupilRWrap = createSvgElement('g', { 'clip-path': `url(#${uid}_cr)` });
  const pupilRG = createSvgElement('g');
  pupilRG.append(createSvgElement('ellipse', { rx: '28', ry: '32', fill: 'white' }));
  pupilRWrap.append(pupilRG);
  eyeRG.append(eyeROpen, pupilRWrap);

  mask.append(eyeLG, eyeRG);
  defs.append(clipL, clipR, mask);

  const rootG = createSvgElement('g', { fill: 'currentColor' });
  const baseTransformG = createSvgElement('g', {
    transform: standalone ? MARK_BASE_TRANSFORM : MARK_LOCKUP_TRANSFORM,
  });
  const animBodyG = createSvgElement('g');
  const staticTiltG = createSvgElement('g', { transform: MARK_STATIC_TILT });
  const maskedFaceG = createSvgElement('g', { mask: `url(#${uid}_mask)` });

  const paperPath = createSvgElement('path', { 'fill-rule': 'evenodd' });
  const browLG = createSvgElement('g');
  browLG.append(createSvgElement('path', { d: MARK_BROW_LEFT_PATH }));
  const browRG = createSvgElement('g');
  browRG.append(createSvgElement('path', { d: MARK_BROW_RIGHT_PATH }));

  maskedFaceG.append(paperPath, browLG, browRG);
  staticTiltG.append(maskedFaceG);
  animBodyG.append(staticTiltG);
  baseTransformG.append(animBodyG);
  rootG.append(defs, baseTransformG);

  if (standalone) {
    svg.append(rootG);
    parentNode?.append(svg);
  } else {
    parentNode?.append(rootG);
  }

  const rig = {
    svg,
    rootG,
    animBodyG,
    paperPath,
    eyeLOpen,
    clipLPath,
    eyeROpen,
    clipRPath,
    browLG,
    browRG,
    pupilLG,
    pupilRG,
    apply(state) {
      applyMarkState(rig, state);
    },
  };
  applyMarkState(rig, restMarkState());
  return rig;
}

export function applyMarkState(rig, state) {
  const frame = computeMarkFrame(state);
  rig.animBodyG.setAttribute('transform', frame.bodyTransform);
  if (frame.opacity !== null) rig.rootG.setAttribute('opacity', frame.opacity);
  else rig.rootG.removeAttribute('opacity');

  rig.paperPath.setAttribute('d', frame.paperD);
  rig.eyeLOpen.setAttribute('d', frame.eyeLD);
  rig.clipLPath.setAttribute('d', frame.clipLD);
  rig.eyeROpen.setAttribute('d', frame.eyeRD);
  rig.clipRPath.setAttribute('d', frame.clipRD);
  rig.browLG.setAttribute('transform', frame.browLTransform);
  rig.browRG.setAttribute('transform', frame.browRTransform);
  rig.pupilLG.setAttribute('transform', frame.pupilLTransform);
  rig.pupilRG.setAttribute('transform', frame.pupilRTransform);
}

function prefersReducedMotion(target) {
  return Boolean(reducedQuery?.matches)
    || document.documentElement.dataset.uiMotion === 'reduced'
    || Boolean(target.getRootNode?.().host?.closest?.('[data-ui-motion="reduced"]'));
}

function animating(loader) {
  return loader.visible && !loader.reduced;
}

function drawRest(loader) {
  if (loader.resting) return;
  loader.resting = true;
  loader.rig.apply(restMarkState());
}

function tick(now) {
  frameRequest = 0;
  let running = false;
  for (const loader of loaders.values()) {
    if (loader.reduced) {
      drawRest(loader);
      continue;
    }
    if (!animating(loader)) continue;
    loader.start ??= now;
    loader.resting = false;
    const elapsed = (now - loader.start) % LOADER_CYCLE_MS;
    loader.rig.apply(evalLoaderState(elapsed));
    running = true;
  }
  if (running) schedule();
}

function schedule() {
  if (frameRequest || document.hidden) return;
  for (const loader of loaders.values()) {
    if (animating(loader)) {
      frameRequest = requestAnimationFrame(tick);
      return;
    }
  }
}

function refreshMotionPreference() {
  for (const loader of loaders.values()) {
    loader.reduced = prefersReducedMotion(loader.target);
    if (loader.reduced) drawRest(loader);
  }
  schedule();
}

function ensureObservers() {
  if (intersection) return;
  reducedQuery = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)') ?? null;
  reducedQuery?.addEventListener?.('change', refreshMotionPreference);
  const motionObserver = new MutationObserver(refreshMotionPreference);
  motionObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-ui-motion'],
    subtree: true,
  });
  document.addEventListener('visibilitychange', schedule);
  intersection = new IntersectionObserver(entries => {
    for (const entry of entries) {
      const loader = loaders.get(entry.target);
      if (loader) loader.visible = entry.isIntersecting;
    }
    schedule();
  });
}

/**
 * Mount and animate the L5 brand loader inside `target`. Returns a detach callback.
 */
export function attachBrandLoader(target) {
  ensureObservers();
  target.replaceChildren();
  const rig = createMarkRig(target, { standalone: true });
  const loader = {
    target,
    rig,
    start: null,
    visible: true,
    resting: true,
    reduced: prefersReducedMotion(target),
  };
  loaders.set(target, loader);
  intersection.observe(target);
  schedule();
  return () => {
    loaders.delete(target);
    intersection.unobserve(target);
  };
}
