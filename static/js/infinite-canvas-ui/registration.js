import { i as css } from '../../vendor/webawesome/3.10.0/package/dist-cdn/chunks/chunk.TLFIX76K.js';
// Shared policies run before any owner registers or upgrades its elements.
import { ensureThemeAdapterStyles } from './theme-adapter.js?v=asset-a8f25dfc57b3';
import { ensureScrollbarStyles, INFINITE_CANVAS_UI_SCROLLBAR, refreshScrollbarStyles } from './scrollbar.js?v=asset-8d85878aaeb6';
import { installFocusPolicy } from './focus-policy.js?v=asset-383b6358e45a';
import { installOverlayScopePolicy } from './overlay-layer.js?v=asset-5c6dc85ecbcd';

const ENGINE_VERSION = '3.10.0';

export const INFINITE_CANVAS_UI_ENGINE = Object.freeze({
  name: '@awesome.me/webawesome',
  version: ENGINE_VERSION,
  distribution: 'dist-cdn',
});

function ensureEngineStyles() {
  const marker = `webawesome-${ENGINE_VERSION}`;
  if (document.querySelector(`link[data-ic-ui-engine="${marker}"]`)) return;

  const stylesheet = document.createElement('link');
  stylesheet.rel = 'stylesheet';
  stylesheet.href = new URL('../../css/webawesome-engine.css?v=asset-8408fd7a756a', import.meta.url).href;
  stylesheet.dataset.icUiEngine = marker;
  document.head.append(stylesheet);
}

let scrollbarRefreshPending = false;

export function define(name, constructor) {
  const existing = customElements.get(name);
  if (existing && existing !== constructor) {
    throw new Error(`${name} is already registered with another implementation`);
  }
  constructor.engine = INFINITE_CANVAS_UI_ENGINE;
  if (!existing) {
    customElements.define(name, constructor);
    if (!scrollbarRefreshPending) {
      scrollbarRefreshPending = true;
      queueMicrotask(() => {
        scrollbarRefreshPending = false;
        refreshScrollbarStyles();
      });
    }
  }
}

ensureEngineStyles();
ensureScrollbarStyles();
ensureThemeAdapterStyles();
installFocusPolicy();
installOverlayScopePolicy();

// Keep the engine below project-owned shadow rules, just like the document's
// vendor layer. Inputs are only the pinned engine's CSSResults, never user CSS.
const engineStyleCache = new WeakMap();
export function engineStyles(styles) {
  if (!engineStyleCache.has(styles)) {
    const content = [styles].flat(Infinity).reduce((all, style) => css`${all}${style}`, css``);
    engineStyleCache.set(styles, css`@layer vendor { ${content} }`);
  }
  return engineStyleCache.get(styles);
}
