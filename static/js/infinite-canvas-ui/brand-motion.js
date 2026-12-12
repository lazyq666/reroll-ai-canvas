// Procedural vector brand motion engine for Reroll (08B mark + 02 double-loop wordmark).
// Pure module: zero DOM access so it runs identically in browsers and Node contract tests.
//
// - Loader (L5 · Curious Radar): 2.4 s seamless loop with saccadic gaze shifts,
//   head follow-through, and curved double-blink along the eye's 19° local axis.
// - Entry (E3 · Paper Peel & Twin-Loop Wink): 2.55 s first-entry reveal from the
//   folded corner, calligraphic wordmark write, playful `ll` counter-wink, settling
//   pixel-accurately onto the static 1000×244 Reroll lockup.

export const VIEWBOX = 512;
export const LOADER_VIEWBOX = [0, 0, 512, 512];
export const LOCKUP_WIDTH = 1000;
export const LOCKUP_HEIGHT = 244;
export const LOCKUP_VIEWBOX = [0, 0, LOCKUP_WIDTH, LOCKUP_HEIGHT];

export const LOADER_CYCLE_MS = 2400;
export const LOADER_BEATS = [0, LOADER_CYCLE_MS];
export const ENTRY_MS = 2550;

// Exact source geometry from static/images/brand/logo.svg (08B mark).
export const MARK_STATIC_PATH =
  'M6 82H35C58 21 95 -2 130 0C166 2 190 23 200 65C224 34 252 20 278 23C310 26 332 48 341 82H354'
  + 'Q360 82 360 88V277L275 362H6Q0 362 0 356V88Q0 82 6 82Z'
  + 'M273 275V337L335 275Z'
  + 'M47.596 118.513A66 121 19 1 0 172.404 161.487A66 121 19 1 0 47.596 118.513Z'
  + 'M109.259 86.864A31 36 19 1 0 167.881 107.049A31 36 19 1 0 109.259 86.864Z'
  + 'M206.269 132.466A60 109 19 1 0 319.731 171.534A60 109 19 1 0 206.269 132.466Z'
  + 'M262.848 103.297A28 32 19 1 0 315.797 121.529A28 32 19 1 0 262.848 103.297Z';

export const MARK_BASE_TRANSFORM = 'translate(256 256) scale(1.105263) translate(-183 -194.5)';
export const MARK_LOCKUP_TRANSFORM = 'scale(0.594736757143) translate(-183 -194.5)';
export const MARK_STATIC_TILT = 'rotate(-7 180 160)';
export const MARK_BROW_LEFT_PATH = 'M35 140V82C58 21 95 -2 130 0C166 2 190 23 200 65V140Z';
export const MARK_BROW_RIGHT_PATH = 'M198 140V65C224 34 252 20 278 23C310 26 332 48 341 82V140Z';
export const MARK_PAPER_OUTER_PATH = 'M6 82H354Q360 82 360 88V277L275 362H6Q0 362 0 356V88Q0 82 6 82Z';

// Exact 02 double-loop wordmark glyphs from static/images/brand/wordmark.svg.
export const WORDMARK_GLYPHS = [
  {
    id: 'R',
    tx: 0,
    pivotX: 65,
    pivotY: 165,
    d: 'M0 188V32C0 11 12 0 33 0H75C118 0 143 26 143 64C143 94 126 116 97 124C110 150 117 176 139 176C151 176 159 162 169 151L187 169C172 188 160 202 139 202C103 202 89 174 76 145C71 133 67 129 59 129H26V188C26 205 0 205 0 188ZM26 104H75C102 104 116 88 116 64C116 41 101 25 75 25H38C29 25 26 29 26 37Z',
    strokes: [
      { w: 28, d: 'M13 190V33Q13 12 33 12H75C110 12 130 32 130 64C130 96 109 117 75 117H13' },
      { w: 34, d: 'M52 116C80 116 79 121 92 151S116 189 139 189C156 189 165 174 182 154' },
    ],
  },
  {
    id: 'e',
    tx: 156,
    pivotX: 55,
    pivotY: 165,
    d: 'M28 152C34 169 47 177 64 177C97 177 119 148 141 105L151 136C134 176 104 202 62 202C25 202 0 176 0 139C0 101 27 73 62 73C92 73 108 90 108 113C108 147 73 158 28 152ZM27 130C55 135 83 133 83 113C83 104 76 97 61 97C46 97 32 109 27 130Z',
    strokes: [
      { w: 33, d: 'M13 151L13 139C53 147 95.5 143 95.5 113C95.5 97 84 85 62 85C32 85 13 110 13 139C13 170 35 190 63 190C101 190 130 162 148 111' },
    ],
  },
  {
    id: 'r',
    tx: 289,
    pivotX: 35,
    pivotY: 165,
    d: 'M0 189V139C0 101 21 73 55 73C89 73 92 106 112 106L109 130C74 130 77 98 54 98C36 98 25 114 25 139V189C25 206 0 206 0 189Z',
    strokes: [
      { w: 33, d: 'M12.5 193V138C12.5 109 27 85.5 55 85.5C78 85.5 86 118 111 118' },
    ],
  },
  {
    id: 'o',
    tx: 387,
    pivotX: 63,
    pivotY: 165,
    d: 'M63 72C28.206 72 0 101.101 0 137 0 172.899 28.206 202 63 202 97.794 202 126 172.899 126 137 126 101.101 97.794 72 63 72ZM63 97C42.013 97 25 114.909 25 137 25 159.091 42.013 177 63 177 83.987 177 101 159.091 101 137 101 114.909 83.987 97 63 97Z',
    strokes: [
      { w: 31, d: 'M18 112C14 120 12 128 12 137C12 166 35 190 63 190C91 190 113.5 166 113.5 137C113.5 108 91 84.5 63 84.5C42 84.5 21 99 16 118' },
    ],
  },
  {
    id: 'l1',
    tx: 521,
    pivotX: 30,
    pivotY: 170,
    d: 'M-33 163C-16 166 -3 158 8 148C-7 89 0 -11 48 -11C102 -11 83 87 37 152C47 179 69 186 106 142L117 164C81 211 36 210 17 173C-1 186 -18 191 -36 186ZM28 125C49 88 70 14 48 14C29 14 23 83 28 125Z',
    strokes: [
      { w: 35, d: 'M-35 174C-11 180 16 156 24 140C63 84 87 1 48 1C12 1 8 100 22 149C42 205 81 197 113 151' },
    ],
  },
  {
    id: 'l2',
    tx: 614,
    pivotX: 30,
    pivotY: 170,
    d: 'M8 148C-7 89 0 -11 48 -11C102 -11 83 87 37 152C46 175 64 186 82 167C95 153 113 171 100 185C69 218 24 201 8 148ZM28 125C49 88 70 14 48 14C29 14 23 83 28 125Z',
    strokes: [
      { w: 35, d: 'M10 154L19 151C65 83 86 1 48 1C11 1 8 100 22 149C35 184 62 208 91 176' },
    ],
  },
];

const K_CIRCLE = 0.5522847498;

const clamp = (value, min, max) => (value < min ? min : value > max ? max : value);
const lerp = (from, to, amount) => from + (to - from) * amount;
const invLerp = (from, to, value) => clamp((value - from) / (to - from), 0, 1);
const smoothstep = value => {
  const t = clamp(value, 0, 1);
  return t * t * (3 - 2 * t);
};
const easeOutCubic = value => 1 - (1 - clamp(value, 0, 1)) ** 3;
const easeInCubic = value => clamp(value, 0, 1) ** 3;
const easeInOutCubic = value => {
  const t = clamp(value, 0, 1);
  return t < 0.5 ? 4 * t * t * t : 1 - ((-2 * t + 2) ** 3) / 2;
};
const easeOutBack = (value, overshoot = 1.70158) => {
  const t = clamp(value, 0, 1) - 1;
  return 1 + (overshoot + 1) * t * t * t + overshoot * t * t;
};

function pulse(time, start, end, peakFrac = 0.42) {
  if (time <= start || time >= end) return 0;
  const u = (time - start) / (end - start);
  if (u < peakFrac) return easeInCubic(u / peakFrac);
  return 1 - easeOutCubic((u - peakFrac) / (1 - peakFrac));
}

function blinkEnv(time, center, duration = 0.17) {
  const half = duration / 2;
  const start = center - half * 0.82;
  const end = center + half * 1.18;
  if (time <= start || time >= end) return 0;
  const u = (time - start) / (end - start);
  if (u < 0.36) return easeInCubic(u / 0.36);
  if (u < 0.48) return 1;
  return 1 - easeOutCubic((u - 0.48) / 0.52);
}

/**
 * Default resting state of the 08B mark (matches static logo.svg to sub-pixel precision).
 */
export function restMarkState() {
  return {
    tx: 0,
    ty: 0,
    rot: 0,
    sx: 1,
    sy: 1,
    skewX: 0,
    pivotX: 180,
    pivotY: 356,
    curl: 0,
    openL: 1,
    openR: 1,
    smileL: 0,
    smileR: 0,
    browLiftL: 0,
    browLiftR: 0,
    gxL: 13,
    gyL: -50,
    pSxL: 1,
    pSyL: 1,
    pRotL: 0,
    gxR: 12,
    gyR: -46,
    pSxR: 1,
    pSyR: 1,
    pRotR: 0,
    opacity: 1,
  };
}

/**
 * Parametric cubic-Bezier eye opening inside the eye's rotate(19°) local frame.
 * Eliminates rectangular lid cuts: open=1, smile=0 produces the exact static ellipse;
 * blinking closes smoothly into a curved almond slit or happy crescent arc.
 */
export function buildEyePath(rx, ry, open = 1, smile = 0) {
  const o = clamp(open, 0, 1.18);
  const sm = clamp(smile, 0, 1);
  if (o <= 0.025 && sm <= 0.02) return '';

  if (sm > 0.005) {
    const openClamped = Math.max(o, 0.25);
    const rxL = rx * (1 + 0.05 * sm);
    const yCorner = lerp(0, ry * 0.22, sm);
    const yTop = lerp(-ry * openClamped, -ry * 0.34, sm);
    const yBot = lerp(ry * openClamped, -ry * 0.02, sm);

    if (yBot >= yCorner - 3) {
      const hT = Math.max(2, yCorner - yTop);
      const hB = Math.max(2, yBot - yCorner);
      const kx = rxL * K_CIRCLE;
      const kyT = hT * K_CIRCLE;
      const kyB = hB * K_CIRCLE;
      return `M${(-rxL).toFixed(2)} ${yCorner.toFixed(2)}`
        + `C${(-rxL).toFixed(2)} ${(yCorner - kyT).toFixed(2)} ${(-kx).toFixed(2)} ${yTop.toFixed(2)} 0 ${yTop.toFixed(2)}`
        + `C${kx.toFixed(2)} ${yTop.toFixed(2)} ${rxL.toFixed(2)} ${(yCorner - kyT).toFixed(2)} ${rxL.toFixed(2)} ${yCorner.toFixed(2)}`
        + `C${rxL.toFixed(2)} ${(yCorner + kyB).toFixed(2)} ${kx.toFixed(2)} ${yBot.toFixed(2)} 0 ${yBot.toFixed(2)}`
        + `C${(-kx).toFixed(2)} ${yBot.toFixed(2)} ${(-rxL).toFixed(2)} ${(yCorner + kyB).toFixed(2)} ${(-rxL).toFixed(2)} ${yCorner.toFixed(2)}Z`;
    }

    const archH = Math.max(14, yBot - yTop);
    const halfThick = archH * 0.5;
    const tipX = rxL * 0.94;
    const tipY = yCorner;
    const cOutX = rxL * 0.56;
    const cInX = rxL * 0.44;
    const rTip = Math.min(13, halfThick * 0.85);
    return `M${(-tipX).toFixed(2)} ${(tipY - rTip * 0.4).toFixed(2)}`
      + `C${(-tipX * 0.92).toFixed(2)} ${(yTop + (tipY - yTop) * 0.25).toFixed(2)} ${(-cOutX).toFixed(2)} ${yTop.toFixed(2)} 0 ${yTop.toFixed(2)}`
      + `C${cOutX.toFixed(2)} ${yTop.toFixed(2)} ${(tipX * 0.92).toFixed(2)} ${(yTop + (tipY - yTop) * 0.25).toFixed(2)} ${tipX.toFixed(2)} ${(tipY - rTip * 0.4).toFixed(2)}`
      + `C${(tipX + rTip * 0.45).toFixed(2)} ${(tipY + rTip * 0.65).toFixed(2)} ${(tipX - rTip * 0.95).toFixed(2)} ${(tipY + rTip * 1.15).toFixed(2)} ${(tipX - rTip * 1.5).toFixed(2)} ${(tipY + rTip * 0.35).toFixed(2)}`
      + `C${(tipX * 0.62).toFixed(2)} ${(yBot + (tipY - yBot) * 0.18).toFixed(2)} ${cInX.toFixed(2)} ${yBot.toFixed(2)} 0 ${yBot.toFixed(2)}`
      + `C${(-cInX).toFixed(2)} ${yBot.toFixed(2)} ${(-tipX * 0.62).toFixed(2)} ${(yBot + (tipY - yBot) * 0.18).toFixed(2)} ${(-(tipX - rTip * 1.5)).toFixed(2)} ${(tipY + rTip * 0.35).toFixed(2)}`
      + `C${(-(tipX - rTip * 0.95)).toFixed(2)} ${(tipY + rTip * 1.15).toFixed(2)} ${(-(tipX + rTip * 0.45)).toFixed(2)} ${(tipY + rTip * 0.65).toFixed(2)} ${(-tipX).toFixed(2)} ${(tipY - rTip * 0.4).toFixed(2)}Z`;
  }

  const closeY = ry * 0.14;
  const rxL = o < 1
    ? rx * (1 + 0.085 * Math.sin(Math.PI * (1 - o)))
    : rx * (1 - 0.03 * (o - 1));
  const yTop = o <= 1 ? lerp(closeY, -ry, o) : -ry * o;
  const yBot = o <= 1 ? lerp(closeY, ry, o ** 0.58) : ry * (1 + (o - 1) * 0.45);
  const yMid = o <= 1 ? lerp(closeY, 0, o ** 0.72) : -(o - 1) * ry * 0.14;
  const hTop = Math.max(0.5, yMid - yTop);
  const hBot = Math.max(0.5, yBot - yMid);
  const kx = rxL * lerp(0.52, K_CIRCLE, clamp(o, 0, 1));
  const kyT = hTop * K_CIRCLE;
  const kyB = hBot * K_CIRCLE;

  return `M${(-rxL).toFixed(2)} ${yMid.toFixed(2)}`
    + `C${(-rxL).toFixed(2)} ${(yMid - kyT).toFixed(2)} ${(-kx).toFixed(2)} ${yTop.toFixed(2)} 0 ${yTop.toFixed(2)}`
    + `C${kx.toFixed(2)} ${yTop.toFixed(2)} ${rxL.toFixed(2)} ${(yMid - kyT).toFixed(2)} ${rxL.toFixed(2)} ${yMid.toFixed(2)}`
    + `C${rxL.toFixed(2)} ${(yMid + kyB).toFixed(2)} ${kx.toFixed(2)} ${yBot.toFixed(2)} 0 ${yBot.toFixed(2)}`
    + `C${(-kx).toFixed(2)} ${yBot.toFixed(2)} ${(-rxL).toFixed(2)} ${(yMid + kyB).toFixed(2)} ${(-rxL).toFixed(2)} ${yMid.toFixed(2)}Z`;
}

/**
 * Folded-corner triangle path with flutter curl.
 */
export function buildPaperCornerPath(curl = 0) {
  const cx = 273 - curl * 11;
  const cy = 275 - curl * 11;
  const bx = 273 + curl * 3;
  const by = 337 - curl * 6;
  const rx = 335 - curl * 6;
  const ry = 275 + curl * 3;
  return `M${cx.toFixed(2)} ${cy.toFixed(2)}L${bx.toFixed(2)} ${by.toFixed(2)}L${rx.toFixed(2)} ${ry.toFixed(2)}Z`;
}

/**
 * Paper silhouette with folded-corner crease flutter (evenodd cutout for light mode).
 */
export function buildPaperBodyPath(curl = 0) {
  return MARK_PAPER_OUTER_PATH + buildPaperCornerPath(curl);
}

/**
 * Convert a mark state into ready-to-apply SVG attribute strings.
 */
export function computeMarkFrame(state) {
  const px = state.pivotX ?? 180;
  const py = state.pivotY ?? 356;
  const tx = state.tx || 0;
  const ty = state.ty || 0;
  const rot = state.rot || 0;
  const sx = state.sx ?? 1;
  const sy = state.sy ?? 1;
  const skewX = state.skewX || 0;

  const eyeLD = buildEyePath(66, 121, state.openL, state.smileL || 0);
  const eyeRD = buildEyePath(60, 109, state.openR, state.smileR || 0);

  const byL = clamp(0.60 + 0.40 * Math.min(state.openL, 1.15) + (state.browLiftL || 0) - (state.smileL || 0) * 0.16, 0.56, 1.18);
  const bxL = 1 + (1 - byL) * 0.10;
  const byR = clamp(0.60 + 0.40 * Math.min(state.openR, 1.15) + (state.browLiftR || 0) - (state.smileR || 0) * 0.16, 0.56, 1.18);
  const bxR = 1 + (1 - byR) * 0.10;

  const visL = (1 - smoothstep(invLerp(0.18, 0.45, state.smileL || 0))) * smoothstep(invLerp(0.08, 0.24, state.openL));
  const visR = (1 - smoothstep(invLerp(0.18, 0.45, state.smileR || 0))) * smoothstep(invLerp(0.08, 0.24, state.openR));

  return {
    bodyTransform:
      `translate(${(tx + px).toFixed(2)} ${(ty + py).toFixed(2)}) `
      + `rotate(${rot.toFixed(2)}) skewX(${skewX.toFixed(2)}) `
      + `scale(${sx.toFixed(4)} ${sy.toFixed(4)}) translate(${(-px).toFixed(2)} ${(-py).toFixed(2)})`,
    opacity: state.opacity !== undefined && state.opacity < 0.999 ? clamp(state.opacity, 0, 1).toFixed(3) : null,
    paperD: buildPaperBodyPath(state.curl || 0),
    cornerD: buildPaperCornerPath(state.curl || 0),
    eyeLD,
    eyeRD,
    clipLD: eyeLD || 'M0 0Z',
    clipRD: eyeRD || 'M0 0Z',
    browLTransform: `translate(115 82) scale(${bxL.toFixed(4)} ${byL.toFixed(4)}) translate(-115 -82)`,
    browRTransform: `translate(268 82) scale(${bxR.toFixed(4)} ${byR.toFixed(4)}) translate(-268 -82)`,
    pupilLTransform:
      `translate(${state.gxL.toFixed(2)} ${state.gyL.toFixed(2)}) `
      + `rotate(${(state.pRotL || 0).toFixed(1)}) `
      + `scale(${((state.pSxL || 1) * visL).toFixed(3)} ${((state.pSyL || 1) * visL).toFixed(3)})`,
    pupilRTransform:
      `translate(${state.gxR.toFixed(2)} ${state.gyR.toFixed(2)}) `
      + `rotate(${(state.pRotR || 0).toFixed(1)}) `
      + `scale(${((state.pSxR || 1) * visR).toFixed(3)} ${((state.pSyR || 1) * visR).toFixed(3)})`,
  };
}

// ------------------------------------------------------------------ L5 Loader

const L5_STOPS = [
  { t: 0.00, gx: 13, gy: -50, rot: 0.0, ty: 0, asym: 0.00 },
  { t: 0.14, gx: -24, gy: -44, rot: -7.5, ty: -8, asym: 0.06 },
  { t: 0.34, gx: -24, gy: -44, rot: -8.0, ty: -9, asym: 0.07 },
  { t: 0.46, gx: 26, gy: 18, rot: 7.2, ty: 2, asym: -0.05 },
  { t: 0.65, gx: 26, gy: 18, rot: 6.8, ty: 2, asym: -0.05 },
  { t: 0.76, gx: 13, gy: -54, rot: -1.5, ty: -10, asym: 0.02 },
  { t: 0.92, gx: 13, gy: -50, rot: 0.0, ty: 0, asym: 0.00 },
  { t: 1.00, gx: 13, gy: -50, rot: 0.0, ty: 0, asym: 0.00 },
];

/**
 * L5 · Curious Radar loader loop (2.4 s seamless cycle).
 * Eyes lead with crisp saccadic snaps and curious holds, the paper buddy tilts
 * after them, and each loop closes with an asynchronous double-blink back to rest.
 */
export function evalLoaderState(timeMs) {
  const s = restMarkState();
  const wrapped = ((timeMs % LOADER_CYCLE_MS) + LOADER_CYCLE_MS) % LOADER_CYCLE_MS;
  const u = wrapped / LOADER_CYCLE_MS;

  let index = 0;
  while (index < L5_STOPS.length - 2 && u >= L5_STOPS[index + 1].t) index += 1;
  const a = L5_STOPS[index];
  const b = L5_STOPS[index + 1];
  const f = clamp((u - a.t) / Math.max(0.0001, b.t - a.t), 0, 1);

  const eyeF = easeOutBack(clamp(f * 1.45, 0, 1), 1.35);
  const bodyF = easeInOutCubic(clamp((f - 0.10) / 0.90, 0, 1));

  const gx = lerp(a.gx, b.gx, eyeF);
  const gy = lerp(a.gy, b.gy, eyeF);
  s.gxL = gx;
  s.gyL = gy;
  s.gxR = gx * (12 / 13);
  s.gyR = gy * (46 / 50);

  s.rot = lerp(a.rot, b.rot, bodyF);
  s.ty = lerp(a.ty, b.ty, bodyF);
  s.skewX = s.rot * 0.25;
  s.curl = Math.abs(s.rot) / 14;

  const asym = lerp(a.asym, b.asym, bodyF);
  s.openL = 1 + asym;
  s.openR = 1 - asym * 0.7;
  s.browLiftL = Math.max(0, asym) * 1.1;
  s.browLiftR = Math.max(0, -asym) * 1.1;

  const b1L = blinkEnv(u, 0.41, 0.070);
  const b1R = blinkEnv(u, 0.417, 0.070);
  const b2L = blinkEnv(u, 0.81, 0.065);
  const b2R = blinkEnv(u, 0.817, 0.065);
  const b3L = blinkEnv(u, 0.90, 0.065);
  const b3R = blinkEnv(u, 0.907, 0.065);
  s.openL *= 1 - Math.max(b1L, b2L, b3L) * 0.935;
  s.openR *= 1 - Math.max(b1R, b2R, b3R) * 0.935;
  return s;
}

// ------------------------------------------------------------------ E3 Entry

const E3_GLYPH_WINDOWS = [
  [0.92, 1.28], // R
  [1.18, 1.44], // e
  [1.36, 1.56], // r
  [1.48, 1.70], // o
  [1.62, 1.86], // l1
  [1.76, 1.98], // l2
];

// Horizontal offset that places the mark center (x=118) dead-center of the 1000-wide lockup (x=500).
export const ENTRY_INITIAL_PAN_X = 382;

/**
 * E3 · Paper Peel & Twin-Loop Wink first-entry choreography (2.55 s).
 * Ends at exact panX=0, restMarkState(), and fully revealed static wordmark glyphs.
 */
export function evalEntryState(timeMs) {
  const t = clamp(timeMs / 1000, 0, ENTRY_MS / 1000);
  const s = restMarkState();

  const panP = easeInOutCubic(invLerp(0.84, 1.72, t));
  const panX = lerp(ENTRY_INITIAL_PAN_X, 0, panP);
  const heroScale = lerp(1.22, 1.0, easeInOutCubic(invLerp(0.74, 1.18, t)));

  if (t < 0.56) {
    const p = invLerp(0.0, 0.50, t);
    const peel = easeOutBack(p, 1.55);
    s.pivotX = 330;
    s.pivotY = 340;
    s.opacity = smoothstep(invLerp(0.0, 0.08, t));
    s.sx = heroScale * lerp(0.12, 1.0, peel);
    s.sy = heroScale * lerp(0.24, 1.0, peel);
    s.rot = lerp(28, 0, easeOutCubic(p));
    s.skewX = lerp(-18, 0, easeOutCubic(p));
    s.curl = lerp(1.6, 0.0, easeOutCubic(p));
    const wake = smoothstep(invLerp(0.16, 0.42, t));
    s.smileL = 1 - wake;
    s.smileR = 1 - wake;
    s.openL = lerp(0.75, 1.05, wake);
    s.openR = lerp(0.75, 1.05, wake);
    s.gxL = lerp(-16, -24, wake);
    s.gyL = lerp(-10, -34, wake);
    s.gxR = lerp(-14, -22, wake);
    s.gyR = lerp(-10, -30, wake);
  } else if (t < 0.92) {
    const p = invLerp(0.56, 0.88, t);
    const snap = easeOutBack(clamp((p - 0.35) / 0.55, 0, 1), 1.3);
    s.sx = heroScale;
    s.sy = heroScale;
    s.rot = lerp(-7.5, 6.5, snap);
    s.gxL = lerp(-24, 27, snap);
    s.gyL = lerp(-34, -14, snap);
    s.gxR = lerp(-22, 24, snap);
    s.gyR = lerp(-30, -12, snap);
    s.openL = 1.04 * (1 - blinkEnv(t, 0.67, 0.11) * 0.935);
    s.openR = 1.02 * (1 - blinkEnv(t, 0.684, 0.11) * 0.935);
  } else if (t < 1.92) {
    const p = invLerp(0.92, 1.88, t);
    s.sx = heroScale;
    s.sy = heroScale;
    s.rot = lerp(6.5, 1.5, p) + Math.sin(p * Math.PI * 2) * 2.0;
    s.gxL = 26;
    s.gyL = lerp(-12, -26, p) + Math.sin(p * Math.PI * 3) * 16;
    s.gxR = 23.5;
    s.gyR = s.gyL * 0.91;
  } else {
    const surprise = pulse(t, 1.92, 2.24, 0.38);
    const endP = easeOutCubic(invLerp(2.05, 2.50, t));
    s.ty = -surprise * 24;
    s.rot = -surprise * 7.5 + lerp(1.5, 0, endP);
    s.sx = 1 - surprise * 0.05;
    s.sy = 1 + surprise * 0.07;
    s.curl = surprise * 0.7;
    s.gxL = lerp(26, 13, endP);
    s.gyL = lerp(-24, -50, endP);
    s.gxR = lerp(23.5, 12, endP);
    s.gyR = lerp(-22, -46, endP);
    const smileBlink = pulse(t, 2.12, 2.38, 0.40);
    s.smileL = smileBlink * 0.95;
    s.smileR = smileBlink * 0.95;
    s.openL = 1 + surprise * 0.08;
    s.openR = 1 + surprise * 0.08;
  }

  const glyphs = E3_GLYPH_WINDOWS.map(([t0, t1], idx) => {
    const progress = easeOutCubic(invLerp(t0, t1, t));
    const pop = pulse(t, t0 + (t1 - t0) * 0.5, t1 + 0.24, 0.35);
    const opts = {
      progress,
      tx: 0,
      ty: -pop * 6,
      sx: 1 - pop * 0.02,
      sy: 1 + pop * 0.04,
      rot: 0,
      skewX: 0,
      dotScale: 0,
      dotX: 44,
      dotY: 46,
      dotSy: 1,
    };
    if (idx === 4 || idx === 5) {
      const offset = idx === 5 ? 0.055 : 0;
      const dotIn = easeOutBack(invLerp(1.86 + offset, 2.00 + offset, t), 1.6);
      const dotOut = 1 - easeInCubic(invLerp(2.20 + offset, 2.34 + offset, t));
      const dotScale = t < 2.12 + offset ? dotIn : dotOut;
      const loopLean = pulse(t, 1.86 + offset, 2.36 + offset, 0.42);
      const dotBlink = blinkEnv(t, 2.15 + offset, 0.11);
      opts.dotScale = clamp(dotScale, 0, 1.15);
      opts.dotX = 39.5;
      opts.dotY = 48;
      opts.dotSy = Math.max(0.12, 1 - dotBlink);
      opts.skewX = loopLean * 4.2;
      opts.sy = 1 + pop * 0.06 + loopLean * 0.045;
    }
    return opts;
  });

  return { panX, markState: s, glyphs };
}

/**
 * Convert a wordmark glyph state into ready-to-apply SVG attributes.
 */
export function computeGlyphFrame(glyph, state) {
  const p = clamp(state.progress, 0, 1);
  let dashOffsets;
  if (glyph.strokes.length === 1) {
    dashOffsets = [lerp(1040, 0, p).toFixed(1)];
  } else {
    const p0 = clamp(p / 0.64, 0, 1);
    const p1 = clamp((p - 0.54) / 0.46, 0, 1);
    dashOffsets = [
      lerp(1040, 0, easeInOutCubic(p0)).toFixed(1),
      lerp(1040, 0, easeOutCubic(p1)).toFixed(1),
    ];
  }
  const fullOpacity = p >= 0.96 ? smoothstep((p - 0.96) / 0.04).toFixed(3) : '0';

  const tx = state.tx || 0;
  const ty = state.ty || 0;
  const sx = state.sx ?? 1;
  const sy = state.sy ?? 1;
  const rot = state.rot || 0;
  const skewX = state.skewX || 0;
  const hasTransform = Boolean(tx || ty || sx !== 1 || sy !== 1 || rot || skewX);
  const transform = hasTransform
    ? `translate(${(tx + glyph.pivotX).toFixed(2)} ${(ty + glyph.pivotY).toFixed(2)}) `
      + `rotate(${rot.toFixed(2)}) skewX(${skewX.toFixed(2)}) `
      + `scale(${sx.toFixed(4)} ${sy.toFixed(4)}) translate(${(-glyph.pivotX).toFixed(2)} ${(-glyph.pivotY).toFixed(2)})`
    : null;

  const ds = state.dotScale || 0;
  const dotTransform = ds > 0.005
    ? `translate(${(state.dotX ?? 44).toFixed(2)} ${(state.dotY ?? 46).toFixed(2)}) `
      + `rotate(12) scale(${ds.toFixed(3)} ${(ds * (state.dotSy ?? 1)).toFixed(3)})`
    : 'translate(44 46) scale(0)';

  return { dashOffsets, fullOpacity, transform, dotTransform };
}
