import './icon.js?v=asset-ca9087e7a5bd';
import './aspect-ratio-picker.js?v=asset-632119306fce';
import { define } from './registration.js?v=asset-8c35a8eca837';
import '/static/js/image-dimensions.js?v=asset-e99517fcbf8f';
import { orderAspectRatios, orderResolutions } from './generation-option-order.js?v=asset-c2726cd96df4';
import { closeTopLayer, isTopLayerOpen, openTopLayer } from './overlay-layer.js?v=asset-5c6dc85ecbcd';
import {
  ANCHORED_OVERLAY_MOTION_STYLES,
  nextOverlayPaint,
  setOverlayInteraction,
  waitForOverlayMotion,
} from './overlay-motion.js?v=asset-5525a54e7698';

const QUALITY_VALUES = Object.freeze(['auto', 'low', 'medium', 'high']);
const EXCLUSIVE_OVERLAY_REQUEST_EVENT = 'ic-exclusive-overlay-request';

function htmlEscape(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function csvValues(value) {
  return [...new Set(String(value || '').split(',').map(item => item.trim()).filter(Boolean))];
}

function isEnglish(host) {
  return (host.closest('[lang]')?.lang || document.documentElement.lang || '')
    .toLowerCase()
    .startsWith('en');
}

function numericAttribute(host, name, fallback) {
  const value = Number(host.getAttribute(name));
  return Number.isFinite(value) ? value : fallback;
}

function inclusiveScaleValues(minimum, maximum, interval) {
  const values = [minimum];
  for (let value = minimum + interval; value < maximum; value += interval) values.push(value);
  if (maximum !== minimum) values.push(maximum);
  return values;
}

function intervalScaleValues(minimum, maximum, interval) {
  const values = [];
  for (let value = minimum; value <= maximum; value += interval) values.push(value);
  return values;
}

export class IcGenerationSettingsPicker extends HTMLElement {
  static get observedAttributes() {
    return [
      'custom-size-limits', 'pixel-width', 'pixel-height', 'open', 'label', 'ratio', 'ratio-presets', 'resolution', 'resolutions', 'quality',
      'ratio-label', 'resolution-label', 'quality-label', 'source-label', 'source-ratio',
      'keep-ratio-label', 'adaptive-label', 'resolution-auto-label',
      'qualities', 'quality-auto-label', 'quality-low-label', 'quality-medium-label', 'quality-high-label',
      'quality-xhigh-label', 'quality-max-label',
      'duration', 'duration-min', 'duration-max', 'duration-step', 'duration-label',
      'frame-size', 'frame-sizes', 'disabled-frame-sizes', 'frame-count', 'frame-count-min', 'frame-count-max',
      'frame-duration-ms', 'frame-duration-options', 'frame-warning',
      'hide-ratio', 'hide-resolution', 'hide-quality', 'lock-ratio', 'ratio-variant', 'warning', 'disabled',
    ];
  }

  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this._lastContractError = '';
    this._motionGeneration = 0;
    this._onViewportChange = () => this.positionPanel();
    this._onExclusiveOverlayRequest = event => {
      const source = event.detail?.source || event.target;
      if (source !== this && this.open) this.hide('exclusive-overlay');
    };
    this._onDocumentPointer = event => {
      if (this.open && !event.composedPath().includes(this)) this.hide('outside');
    };
    this._onDocumentKeydown = event => {
      if (this.open && event.key === 'Escape') {
        event.preventDefault();
        this.hide('escape');
        this.shadowRoot.querySelector('[part="trigger"]')?.focus();
      }
    };
  }

  connectedCallback() {
    if (!this.dataset.motionState) this.dataset.motionState = this.open ? 'open' : 'closed';
    // Composer stops pointer events from bubbling into the canvas. Listen in
    // the capture phase so clicks on its prompt or empty areas can still
    // dismiss this overlay before that boundary handles the event.
    document.addEventListener('pointerdown', this._onDocumentPointer, true);
    document.addEventListener('keydown', this._onDocumentKeydown);
    document.addEventListener(EXCLUSIVE_OVERLAY_REQUEST_EVENT, this._onExclusiveOverlayRequest);
    window.addEventListener('resize', this._onViewportChange);
    window.addEventListener('scroll', this._onViewportChange, true);
    this.render();
  }

  disconnectedCallback() {
    this._motionGeneration += 1;
    closeTopLayer(this.panel);
    document.removeEventListener('pointerdown', this._onDocumentPointer, true);
    document.removeEventListener('keydown', this._onDocumentKeydown);
    document.removeEventListener(EXCLUSIVE_OVERLAY_REQUEST_EVENT, this._onExclusiveOverlayRequest);
    window.removeEventListener('resize', this._onViewportChange);
    window.removeEventListener('scroll', this._onViewportChange, true);
  }

  attributeChangedCallback(name) {
    if (!this.isConnected || this._syncingPixels) return;
    if (name === 'open') {
      if (this.open && ['closed', 'exiting'].includes(this.dataset.motionState)) {
        this._motionGeneration += 1;
        this.dataset.motionState = 'open';
        setOverlayInteraction(this.panel, true);
      } else if (!this.open && !['closed', 'exiting'].includes(this.dataset.motionState)) {
        this._motionGeneration += 1;
        this.dataset.motionState = 'closed';
        setOverlayInteraction(this.panel, true);
      }
      this.syncOpenPresentation();
      return;
    }
    closeTopLayer(this.panel);
    this.render();
  }

  get open() { return this.hasAttribute('open'); }
  set open(value) {
    const next = Boolean(value);
    if (next === this.open) return;
    this.toggleAttribute('open', next);
    if (next) {
      this.dispatchEvent(new CustomEvent(EXCLUSIVE_OVERLAY_REQUEST_EVENT, {
        bubbles: true,
        composed: true,
        detail: { source: this },
      }));
    }
  }
  get panel() { return this.shadowRoot.querySelector('[part="panel"]'); }
  get ratio() { return this.getAttribute('ratio') || ''; }
  set ratio(value) { this.setAttribute('ratio', String(value || '')); }
  get resolution() { return this.getAttribute('resolution') || ''; }
  set resolution(value) { this.setAttribute('resolution', String(value || '')); }
  get quality() { return this.getAttribute('quality') || 'auto'; }
  set quality(value) { this.setAttribute('quality', String(value || 'auto')); }
  get qualities() { return this.hasAttribute('qualities') ? csvValues(this.getAttribute('qualities')) : [...QUALITY_VALUES]; }
  get duration() { return this.getAttribute('duration') || ''; }
  set duration(value) { this.setAttribute('duration', String(value ?? '')); }

  durationConfig() {
    const minimum = numericAttribute(this, 'duration-min', 1);
    const maximum = Math.max(minimum, numericAttribute(this, 'duration-max', 60));
    const step = Math.max(1, numericAttribute(this, 'duration-step', 1));
    const value = numericAttribute(this, 'duration', minimum);
    const span = Math.max(0, maximum - minimum);
    const tickInterval = span <= 15 ? 1 : Math.max(1, Math.ceil(span / 14));
    const labelInterval = span <= 15 ? 2 : span <= 30 ? 5 : 10;
    const labels = intervalScaleValues(minimum, maximum, labelInterval);
    return {
      minimum,
      maximum,
      step,
      value,
      ticks: inclusiveScaleValues(minimum, maximum, tickInterval),
      labels,
    };
  }

  validateContract() {
    const ratios = orderAspectRatios(csvValues(this.getAttribute('ratio-presets')));
    const resolutions = orderResolutions(csvValues(this.getAttribute('resolutions')));
    if (!this.getAttribute('label')?.trim()) return 'label is required';
    if (!this.hasAttribute('hide-ratio') && !ratios.length) return 'ratio-presets requires at least one value';
    if (!this.hasAttribute('hide-ratio') && this.ratio && !ratios.includes(this.ratio)) return 'ratio must match one ratio-presets value';
    if (!this.hasAttribute('hide-resolution') && this.resolution && resolutions.length && !resolutions.includes(this.resolution)) {
      return 'resolution must match one resolutions value';
    }
    if (!this.hasAttribute('hide-quality') && !this.qualities.includes(this.quality)) {
      return 'quality must match one qualities value';
    }
    if (this.hasAttribute('duration')) {
      const { minimum, maximum, value } = this.durationConfig();
      if (!Number.isFinite(Number(this.duration))) return 'duration must be numeric';
      if (value < minimum || value > maximum) return 'duration must be within duration-min and duration-max';
    }
    return '';
  }

  syncContract() {
    const reason = this.validateContract();
    this.dataset.icContractStatus = reason ? 'invalid' : 'ready';
    if (reason) this.dataset.icContractReason = reason;
    else delete this.dataset.icContractReason;
    if (reason && reason !== this._lastContractError) {
      this.dispatchEvent(new CustomEvent('ic-contract-error', {
        bubbles: true,
        composed: true,
        detail: { component: this.localName, reason },
      }));
    }
    this._lastContractError = reason;
    return !reason;
  }

  qualityLabels() {
    const english = isEnglish(this);
    return {
      auto: this.getAttribute('quality-auto-label') || (english ? 'Auto' : '自动'),
      low: this.getAttribute('quality-low-label') || (english ? 'Low' : '低'),
      medium: this.getAttribute('quality-medium-label') || (english ? 'Medium' : '中'),
      high: this.getAttribute('quality-high-label') || (english ? 'High' : '高'),
      xhigh: this.getAttribute('quality-xhigh-label') || window.StudioI18n?.t('smart.qualityXhigh') || 'xhigh',
      max: this.getAttribute('quality-max-label') || window.StudioI18n?.t('smart.qualityMax') || 'max',
    };
  }

  ratioText() {
    if (this.ratio === 'source') {
      const sourceLabel = this.getAttribute('source-label') || (isEnglish(this) ? 'Original' : '原图');
      const sourceRatio = this.getAttribute('source-ratio')?.trim();
      return sourceRatio ? `${sourceLabel}(${sourceRatio})` : sourceLabel;
    }
    if (this.ratio === 'keep_ratio') {
      return this.getAttribute('keep-ratio-label') || (isEnglish(this) ? 'Keep' : '原图比例');
    }
    if (this.ratio === 'adaptive') {
      return this.getAttribute('adaptive-label') || (isEnglish(this) ? 'Adaptive' : '自适应');
    }
    return ({ square:'1:1', portrait:'2:3', landscape:'3:2', portrait43:'3:4', landscape43:'4:3', story:'9:16', wide:'16:9', ultrawide:'21:9', ultratall:'9:21' }[this.ratio] || this.ratio);
  }

  resolutionText(value = this.resolution) {
    if (value === 'auto') {
      return this.getAttribute('resolution-auto-label') || (isEnglish(this) ? 'Auto' : '自动');
    }
    return String(value || '').toLowerCase();
  }

  durationAriaText(value) {
    return isEnglish(this) ? `${value} seconds` : `${value} 秒`;
  }

  frameCountText(value) {
    return window.StudioI18n?.format('smart.framesValue', { count: value }) || String(value);
  }

  frameRateText(milliseconds) {
    const fps = Number(milliseconds) > 0 ? Number((1000 / Number(milliseconds)).toFixed(2)) : '—';
    return window.StudioI18n?.format('smart.fpsValue', { fps }) || String(fps);
  }

  frameSliderMarkup(field, { label, minimum, maximum, value, ticks, labels, text, labelText, disabled = false }) {
    const position = item => (item - minimum) / Math.max(1, maximum - minimum) * 100;
    return `<div class="setting-section frame-settings" data-frame-section="${htmlEscape(field)}">
      <div class="duration-heading">
        <span class="setting-label">${htmlEscape(label)}</span>
        <output class="duration-value">${htmlEscape(text(value))}</output>
      </div>
      <div class="duration-scale">
        <div class="duration-ticks" aria-hidden="true">
          ${ticks.map(item => `<span class="duration-tick" style="--tick-position:${position(item)}%"></span>`).join('')}
        </div>
        <input class="duration-slider" type="range" min="${minimum}" max="${maximum}" step="1" value="${value}"
          data-frame-control="${htmlEscape(field)}" aria-label="${htmlEscape(label)}" aria-valuetext="${htmlEscape(text(value))}"
          ${this.getAttribute('frame-warning') ? 'aria-describedby="frame-error"' : ''}
          ${this.hasAttribute('disabled') || disabled || maximum < minimum ? 'disabled' : ''}>
      </div>
      <div class="duration-labels" aria-hidden="true">
        ${labels.map(item => `<span class="duration-label ${item === value ? 'is-current' : ''}" style="--label-position:${position(item)}%" data-frame-label="${item}">${htmlEscape(labelText(item))}</span>`).join('')}
      </div>
    </div>`;
  }

  emitSetting(field, value) {
    this.dispatchEvent(new CustomEvent('ic-change', {
      bubbles: true,
      composed: true,
      detail: { field, value },
    }));
  }

  positionPanel() {
    if (!this.open) return;
    const trigger = this.shadowRoot.querySelector('[part="trigger"]');
    const panel = this.panel;
    if (!trigger || !panel) return;
    const triggerRect = trigger.getBoundingClientRect();
    const composer = this.closest('#composer, .composer');
    const parameterRow = composer?.querySelector('.param-row');
    const anchorRect = parameterRow?.getBoundingClientRect() || composer?.getBoundingClientRect() || triggerRect;
    panel.style.left = '0px';
    panel.style.top = '0px';
    const panelRect = panel.getBoundingClientRect();
    const panelWidth = panel.offsetWidth;
    const panelHeight = panel.offsetHeight;
    const gap = Number.parseFloat(getComputedStyle(trigger).columnGap) || 8;
    const margin = Number.parseFloat(getComputedStyle(panel).paddingLeft) || 12;
    const centeredFallbackLeft = anchorRect.left + (anchorRect.width - panelWidth) / 2;
    const desiredLeft = composer ? composer.getBoundingClientRect().left + 115 : centeredFallbackLeft;
    const viewportLeft = Math.max(margin, Math.min(window.innerWidth - panelWidth - margin, desiredLeft));
    const preferredTop = anchorRect.top - panelHeight - gap;
    const alternateTop = anchorRect.bottom + gap;
    const viewportTop = preferredTop >= margin
      ? preferredTop
      : Math.max(margin, Math.min(window.innerHeight - panelHeight - margin, alternateTop));
    panel.dataset.motionSide = preferredTop >= margin ? 'top' : 'bottom';
    if (isTopLayerOpen(panel)) {
      panel.style.left = `${Math.round(viewportLeft)}px`;
      panel.style.top = `${Math.round(viewportTop)}px`;
      return;
    }
    // Compatibility path for browsers without Popover API: transformed
    // ancestors become the containing block for fixed descendants.
    panel.style.left = composer ? '115px' : `${Math.round(viewportLeft - panelRect.left)}px`;
    panel.style.top = `${Math.round(viewportTop - panelRect.top)}px`;
  }

  customSizeLimits() {
    try { return JSON.parse(this.getAttribute('custom-size-limits') || 'null'); }
    catch { return null; }
  }

  syncPixels({emit = false, commit = ''} = {}) {
    const limits = this.customSizeLimits();
    if (!limits) return;
    const root = this.shadowRoot;
    const widthInput = root.querySelector('[data-pixel="width"]');
    const heightInput = root.querySelector('[data-pixel="height"]');
    if (!widthInput || !heightInput) return;
    if (commit) {
      const input = commit === 'width' ? widthInput : heightInput;
      const value = Number(input.value);
      if (input.value && Number.isFinite(value) && value > 0 && value <= limits.maximum_edge) {
        const snapped = Math.max(limits.multiple, Math.round(value / limits.multiple) * limits.multiple);
        if (snapped !== value) { input.value = String(snapped); this._pixelAdjustment = true; }
      }
    }
    const width = widthInput.value, height = heightInput.value;
    this._syncingPixels = true;
    this.setAttribute('pixel-width', width);
    this.setAttribute('pixel-height', height);
    this._syncingPixels = false;
    const active = globalThis.RerollImageDimensions?.active
      ? globalThis.RerollImageDimensions.active(width, height)
      : (String(width ?? '').trim() !== '' || String(height ?? '').trim() !== '');
    const reason = active ? globalThis.RerollImageDimensions.validate(width, height, limits) : '';
    const validation = {valid:!reason,reason};
    root.querySelectorAll('[data-standard-size]').forEach(section => {
      section.inert = active;
      section.setAttribute('aria-disabled', String(active));
      section.querySelectorAll('button').forEach(button => { button.disabled = active; });
      section.querySelector('ic-aspect-ratio-picker')?.toggleAttribute('disabled', active || this.hasAttribute('lock-ratio') || this.hasAttribute('disabled'));
    });
    root.querySelector('[data-clear-pixels]').hidden = !active;
    for (const input of [widthInput, heightInput]) input.setAttribute('aria-invalid', String(validation?.valid === false));
    const error = root.querySelector('[data-pixel-error]');
    const adjusted = active && this._pixelAdjustment ? window.StudioI18n.format('smart.customSize.adjusted', {width:width || '—',height:height || '—'}) : '';
    error.textContent = [adjusted, validation?.reason ? window.StudioI18n.format(`smart.customSize.${validation.reason}`, limits) : ''].filter(Boolean).join(' ');
    error.hidden = !error.textContent;
    error.classList.toggle('invalid', validation?.valid === false);
    const label = root.querySelector('.trigger-label');
    if (!this._standardPixelLabel) this._standardPixelLabel = label.textContent;
    label.textContent = active ? `${width || '—'} × ${height || '—'} px${this.hasAttribute('hide-quality') ? '' : ` / ${this.qualityLabels()[this.quality]}`}` : this._standardPixelLabel;
    if (emit) this.emitSetting('customSize', {width,height});
    if (this.open) queueMicrotask(() => this.positionPanel());
  }

  render() {
    const focusedFrameField = this.shadowRoot.activeElement?.dataset?.frameControl;
    const panelScrollTop = this.panel?.scrollTop || 0;
    const ratios = orderAspectRatios(csvValues(this.getAttribute('ratio-presets')));
    const resolutions = orderResolutions(csvValues(this.getAttribute('resolutions')));
    const qualityLabels = this.qualityLabels();
    const ratioLabel = this.getAttribute('ratio-label') || (isEnglish(this) ? 'Aspect ratio' : '比例');
    const resolutionLabel = this.getAttribute('resolution-label') || (isEnglish(this) ? 'Resolution' : '分辨率');
    const qualityLabel = this.getAttribute('quality-label') || (isEnglish(this) ? 'Quality' : '质量');
    const sourceLabel = this.getAttribute('source-label') || (isEnglish(this) ? 'Original' : '原图');
    const hideRatio = this.hasAttribute('hide-ratio');
    const hideResolution = this.hasAttribute('hide-resolution') || !resolutions.length;
    const hideQuality = this.hasAttribute('hide-quality');
    const showDuration = this.hasAttribute('duration');
    const duration = this.durationConfig();
    const durationLabel = this.getAttribute('duration-label') || (isEnglish(this) ? 'Duration' : '时长');
    const disabled = this.hasAttribute('disabled');
    const ratioLocked = this.hasAttribute('lock-ratio');
    const singleRatio = ratios.length === 1;
    const ratioDisabled = disabled || (ratioLocked && !singleRatio);
    const ratioDisplay = this.ratioText() || ratioLabel;
    const entryParts = hideRatio ? [] : [ratioDisplay];
    const showFrames = this.hasAttribute('frame-count');
    const frameSize = this.getAttribute('frame-size') || '';
    const frameCount = numericAttribute(this, 'frame-count', 9);
    const frameDuration = numericAttribute(this, 'frame-duration-ms', 200);
    const frameSizes = csvValues(this.getAttribute('frame-sizes'));
    const disabledFrameSizes = csvValues(this.getAttribute('disabled-frame-sizes'));
    const frameDurations = csvValues(this.getAttribute('frame-duration-options')).map(Number).filter(value => value > 0);
    const frameCountMinimum = numericAttribute(this, 'frame-count-min', 2);
    const frameCountMaximum = numericAttribute(this, 'frame-count-max', 16);
    const frameText = key => window.StudioI18n?.t(`smart.${key}`) || '';
    const frameSliders = showFrames ? [
      ['frameDurationMs', {
        label: frameText('frameRate'), minimum: 0, maximum: Math.max(0, frameDurations.length - 1),
        disabled: frameDurations.length === 0,
        value: Math.max(0, frameDurations.indexOf(frameDuration)),
        ticks: frameDurations.map((_value, index) => index),
        labels: frameDurations.map((value, index) => ({ value, index })).filter(({ value, index }) =>
          index === 0 || index === frameDurations.length - 1 || [200, 100, 40].includes(value)
        ).map(({ index }) => index),
        text: index => this.frameRateText(frameDurations[index]),
        labelText: index => Number((1000 / frameDurations[index]).toFixed(2)),
      }],
      ['frameCount', {
        label: frameText('frameCount'), minimum: frameCountMinimum, maximum: frameCountMaximum, value: frameCount,
        ticks: inclusiveScaleValues(frameCountMinimum, frameCountMaximum, 1),
        labels: inclusiveScaleValues(frameCountMinimum, frameCountMaximum, 2),
        text: value => this.frameCountText(value), labelText: value => value,
      }],
    ] : [];
    if (showFrames) entryParts.unshift(frameSize.replace('x', ' × '));
    if (!hideResolution && this.resolution) entryParts.push(this.resolutionText());
    if (!hideQuality) entryParts.push(qualityLabels[this.quality] || this.quality);
    if (showDuration) entryParts.push(`${duration.value}s`);
    if (showFrames) entryParts.push(this.frameCountText(frameCount));

    const pixelText = key => window.StudioI18n?.t(`smart.customSize.${key}`) || '';
    this._standardPixelLabel = '';
    this.syncContract();
    this.shadowRoot.innerHTML = `
      <style>
        :host { --ic-generation-settings-entry-foreground: var(--ui-color-text-primary); --ic-generation-settings-label-foreground: var(--ui-color-text-tertiary); --ic-generation-settings-selected-foreground: var(--ui-color-text-primary); position: relative; display: inline-block; min-inline-size: 0; color: var(--ui-color-text-primary); font-family: var(--ui-font-sans); }
        :host([hidden]) { display: none; }
        ${ANCHORED_OVERLAY_MOTION_STYLES.replaceAll('[part~="surface"]', '[part="panel"]')}
        [part="trigger"] { box-sizing: border-box; block-size: 2rem; min-block-size: 2rem; max-inline-size: 15rem; display: inline-flex; align-items: center; gap: var(--ui-space-2); padding-inline: var(--ui-space-2); border: var(--ui-border-width-thin) solid transparent; border-radius: var(--ui-radius-pill); background: var(--ui-color-action-tertiary); color: var(--ic-generation-settings-entry-foreground); font: var(--ui-text-body-compact); white-space: nowrap; cursor: pointer; }
        [part="trigger"]:hover, :host([open]) [part="trigger"] { background: var(--ui-color-action-tertiary-hover); }
        [part="trigger"]:focus-visible { outline: var(--ui-focus-ring); outline-offset: var(--ui-focus-ring-offset); box-shadow: var(--ui-focus-ring-shadow); }
        [part="trigger"]:disabled { color: var(--ui-color-text-disabled); background: var(--ui-color-action-tertiary-disabled); border-color: var(--ui-color-border-disabled); opacity: 1; cursor: not-allowed; }
        .trigger-label { min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; }
        .trigger-icon { --ic-icon-size: var(--ui-icon-size-s); --ic-icon-stroke-width: var(--ui-icon-stroke-width-s); flex: 0 0 auto; }
        [part="panel"] { position: fixed; inset: auto; z-index: var(--ui-z-popover); inline-size: 20rem; max-inline-size: min(20rem, calc(100vw - 2 * var(--ui-space-4))); max-block-size: min(32rem, calc(100vh - 2 * var(--ui-space-4))); box-sizing: border-box; display: grid; gap: var(--ui-space-3); overflow: auto; margin: 0; padding: var(--ui-space-3); border: var(--ui-border-width-thin) solid var(--ui-color-border-secondary); border-radius: var(--ui-radius-s); background: var(--ui-color-surface); box-shadow: var(--ui-shadow-overlay); }
        .setting-section { display: grid; gap: var(--ui-space-2); min-inline-size: 0; }
        [data-standard-size][aria-disabled="true"] { opacity: .35; }
        .pixel-heading { display:flex; align-items:center; justify-content:space-between; }
        .pixel-heading button { border:0; background:transparent; color:var(--ui-color-text-tertiary); font:var(--ui-text-caption); cursor:pointer; }
        .pixel-pair { display:grid; grid-template-columns:1fr auto 1fr; gap:var(--ui-space-2); align-items:center; }
        .pixel-pair input { box-sizing:border-box; width:100%; min-width:0; height:var(--ui-control-height-s); border:var(--ui-border-width-thin) solid var(--ui-color-border-secondary); border-radius:var(--ui-radius-s); background:var(--ui-color-surface); color:var(--ui-color-text-primary); padding:var(--ui-space-2); font:var(--ui-text-body); }
        .pixel-pair input[aria-invalid="true"] { border-color:var(--ui-color-border-danger); }
        .pixel-pair button { border:0; background:transparent; color:var(--ui-color-text-primary); cursor:pointer; }
        .pixel-pair input:focus-visible, .pixel-pair button:focus-visible, .pixel-heading button:focus-visible { outline:var(--ui-focus-ring); outline-offset:var(--ui-focus-ring-offset); }
        .pixel-message { margin:0; color:var(--ui-color-text-tertiary); font:var(--ui-text-caption); }
        .pixel-message.invalid { color:var(--ui-color-text-danger); }
        :host [hidden] { display:none; }
        .setting-label { color: var(--ic-generation-settings-label-foreground); font: var(--ui-text-label); }
        .warning { margin: 0; padding: var(--ui-space-2); border-radius: var(--ui-radius-s); background: var(--ui-color-surface-warning); color: var(--ui-color-text-primary); font: var(--ui-text-caption); }
        ic-aspect-ratio-picker { --ic-aspect-ratio-selected-foreground: var(--ic-generation-settings-selected-foreground); inline-size: 100%; }
        .segments { display: grid; grid-template-columns: repeat(var(--segment-count), minmax(0, 1fr)); gap: var(--ui-space-1); padding: var(--ui-space-1); border-radius: var(--ui-radius-s); background: var(--ui-color-surface-subtle); }
        .segment { min-inline-size: 0; block-size: var(--ui-control-height-s); padding-inline: var(--ui-space-2); border: var(--ui-border-width-thin) solid transparent; border-radius: var(--ui-radius-s); background: var(--ui-color-action-tertiary); color: var(--ui-color-text-tertiary); font: var(--ui-text-body-compact); cursor: pointer; }
        .segment:hover { background: var(--ui-color-action-tertiary-hover); color: var(--ui-color-text-primary); }
        .segment[aria-checked="true"] { color: var(--ic-generation-settings-selected-foreground); border-color: var(--ui-color-border-primary); background: var(--ui-color-action-secondary); box-shadow: var(--ui-shadow-raised); font-weight: var(--ui-font-weight-medium); }
        .segment:focus-visible { outline: var(--ui-focus-ring); outline-offset: var(--ui-focus-ring-offset); box-shadow: var(--ui-focus-ring-shadow); }
        .duration-heading { display: flex; align-items: baseline; justify-content: space-between; gap: var(--ui-space-3); }
        .duration-value { color: var(--ic-generation-settings-label-foreground); font: var(--ui-text-body); font-variant-numeric: tabular-nums; }
        .duration-scale { --duration-thumb-size: 1.25rem; --duration-track-height: .375rem; position: relative; block-size: 2rem; }
        .duration-ticks { position: absolute; inset-inline: calc(var(--duration-thumb-size) / 2); inset-block-start: 50%; block-size: 0; pointer-events: none; }
        .duration-ticks::before { content: ''; position: absolute; inset-inline: 0; inset-block-start: -0.1875rem; block-size: var(--duration-track-height); border-radius: var(--ui-radius-pill); background: var(--ui-color-surface-subtle); }
        .duration-tick { position: absolute; inset-inline-start: var(--tick-position); inline-size: 0.3125rem; block-size: 0.3125rem; border-radius: var(--ui-radius-pill); background: var(--ui-color-border-tertiary); translate: -50% -50%; }
        .duration-slider { position: absolute; inset: 0; inline-size: 100%; block-size: 2rem; margin: 0; appearance: none; -webkit-appearance: none; background: transparent; cursor: pointer; }
        .duration-slider::-webkit-slider-runnable-track { block-size: var(--duration-track-height); border-radius: var(--ui-radius-pill); background: transparent; }
        .duration-slider::-webkit-slider-thumb { inline-size: var(--duration-thumb-size); block-size: var(--duration-thumb-size); margin-block-start: calc((var(--duration-track-height) - var(--duration-thumb-size)) / 2); appearance: none; -webkit-appearance: none; border: var(--ui-border-width-thin) solid var(--ui-color-border-primary); border-radius: var(--ui-radius-pill); background: var(--ui-color-surface); box-shadow: var(--ui-shadow-none); }
        .duration-slider::-moz-range-track { block-size: var(--duration-track-height); border: 0; border-radius: var(--ui-radius-pill); background: transparent; }
        .duration-slider::-moz-range-thumb { inline-size: var(--duration-thumb-size); block-size: var(--duration-thumb-size); border: var(--ui-border-width-thin) solid var(--ui-color-border-primary); border-radius: var(--ui-radius-pill); background: var(--ui-color-surface); box-shadow: var(--ui-shadow-none); }
        .duration-slider:focus-visible { outline: none; }
        .duration-slider:focus-visible::-webkit-slider-thumb { outline: var(--ui-focus-ring); outline-offset: var(--ui-focus-ring-offset); box-shadow: var(--ui-focus-ring-shadow); }
        .duration-slider:focus-visible::-moz-range-thumb { outline: var(--ui-focus-ring); outline-offset: var(--ui-focus-ring-offset); box-shadow: var(--ui-focus-ring-shadow); }
        .duration-labels { position: relative; block-size: 1.3125rem; margin-inline: calc(1.25rem / 2); color: var(--ui-color-text-tertiary); font: var(--ui-text-body); font-variant-numeric: tabular-nums; }
        .duration-label { position: absolute; inset-inline-start: var(--label-position); translate: -50% 0; white-space: nowrap; }
        .duration-label:first-child { translate: 0 0; }
        .duration-label:last-child { translate: -100% 0; }
        .duration-label.is-current { color: var(--ic-generation-settings-selected-foreground); }
        .segment:disabled { color: var(--ui-color-text-disabled); cursor: not-allowed; }
        .frame-warning { margin: 0; color: var(--ui-color-text-danger); font: var(--ui-text-caption); }
        @media (max-width: 700px) {
          .frame-settings .segment { min-block-size: 2.5rem; }
          .frame-settings .duration-slider, .frame-settings .duration-scale { block-size: 2.75rem; }
        }
      </style>
      <button part="trigger" type="button" aria-expanded="${String(this.open)}" ${disabled ? 'disabled' : ''}>
        <span class="trigger-label">${htmlEscape(entryParts.join(' / '))}</span>
        <ic-icon class="trigger-icon" name="expand" size="small" aria-hidden="true"></ic-icon>
      </button>
      <section part="panel" aria-label="${htmlEscape(this.getAttribute('label') || '')}" popover="manual">
        ${this.getAttribute('warning') ? `<p class="warning">${htmlEscape(this.getAttribute('warning'))}</p>` : ''}
        ${showFrames ? `<div class="setting-section frame-settings">
          <span class="setting-label">${htmlEscape(resolutionLabel)}</span>
          <div class="segments" style="--segment-count:${Math.min(3, frameSizes.length)}" role="radiogroup" aria-label="${htmlEscape(resolutionLabel)}">
            ${frameSizes.map(value => `<button class="segment" type="button" role="radio" data-frame-size="${htmlEscape(value)}" aria-checked="${value === frameSize}" ${disabled || disabledFrameSizes.includes(value) ? 'disabled' : ''}>${htmlEscape(value.replace('x', ' × '))}</button>`).join('')}
          </div>
        </div>` : ''}
        ${hideRatio ? '' : `<div class="setting-section" data-standard-size>
          <span class="setting-label">${htmlEscape(ratioLabel)}</span>
          <ic-aspect-ratio-picker name="generation-ratio" label="${htmlEscape(ratioLabel)}" value="${htmlEscape(this.ratio)}" presets="${htmlEscape(ratios.join(','))}" source-label="${htmlEscape(sourceLabel)}" keep-ratio-label="${htmlEscape(this.getAttribute('keep-ratio-label') || '')}" adaptive-label="${htmlEscape(this.getAttribute('adaptive-label') || '')}" hide-label data-component-variant="${htmlEscape(this.getAttribute('ratio-variant') || 'generation-settings')}" ${this.ratio ? '' : 'required'} ${singleRatio ? 'data-selection-forced' : ''} ${ratioDisabled ? 'disabled' : ''}></ic-aspect-ratio-picker>
        </div>`}
        ${hideResolution ? '' : `<div class="setting-section" data-standard-size>
          <span class="setting-label">${htmlEscape(resolutionLabel)}</span>
          <div class="segments" style="--segment-count:${resolutions.length}" role="radiogroup" aria-label="${htmlEscape(resolutionLabel)}">
            ${resolutions.map(value => `<button class="segment" type="button" role="radio" aria-checked="${String(value === this.resolution)}" aria-pressed="${String(value === this.resolution)}" data-resolution="${htmlEscape(value)}">${htmlEscape(this.resolutionText(value))}</button>`).join('')}
          </div>
        </div>`}
        ${this.customSizeLimits() ? `<div class="setting-section" data-custom-size>
          <div class="pixel-heading"><span class="setting-label">${htmlEscape(pixelText('label'))}</span><button type="button" data-clear-pixels>${htmlEscape(pixelText('clear'))}</button></div>
          <div class="pixel-pair">
            <input data-pixel="width" type="text" inputmode="numeric" value="${htmlEscape(this.getAttribute('pixel-width') || '')}" placeholder="${htmlEscape(pixelText('widthPlaceholder'))}" aria-label="${htmlEscape(pixelText('width'))}" aria-describedby="pixel-error">
            <button type="button" data-swap-pixels aria-label="${htmlEscape(pixelText('swap'))}"><ic-icon name="switch-horizontal" size="small" aria-hidden="true"></ic-icon></button>
            <input data-pixel="height" type="text" inputmode="numeric" value="${htmlEscape(this.getAttribute('pixel-height') || '')}" placeholder="${htmlEscape(pixelText('heightPlaceholder'))}" aria-label="${htmlEscape(pixelText('height'))}" aria-describedby="pixel-error">
          </div>
          <p id="pixel-error" class="pixel-message" data-pixel-error role="status" hidden></p>
        </div>` : ''}
        ${hideQuality ? '' : `<div class="setting-section">
          <span class="setting-label">${htmlEscape(qualityLabel)}</span>
          <div class="segments" style="--segment-count:${this.qualities.length > 4 ? 3 : this.qualities.length}" role="radiogroup" aria-label="${htmlEscape(qualityLabel)}">
            ${this.qualities.map(value => `<button class="segment" type="button" role="radio" aria-checked="${String(value === this.quality)}" aria-pressed="${String(value === this.quality)}" data-quality="${htmlEscape(value)}">${htmlEscape(qualityLabels[value] || value)}</button>`).join('')}
          </div>
        </div>`}
        ${frameSliders.map(([field, config]) => this.frameSliderMarkup(field, config)).join('')}
        ${showFrames && this.getAttribute('frame-warning') ? `<p id="frame-error" class="frame-warning" role="status">${htmlEscape(this.getAttribute('frame-warning'))}</p>` : ''}
        ${showDuration ? `<div class="setting-section duration-section">
          <div class="duration-heading">
            <span class="setting-label">${htmlEscape(durationLabel)}</span>
            <output class="duration-value">${htmlEscape(duration.value)}s</output>
          </div>
          <div class="duration-scale">
            <div class="duration-ticks" aria-hidden="true">
              ${duration.ticks.map(value => `<span class="duration-tick" style="--tick-position:${((value - duration.minimum) / Math.max(1, duration.maximum - duration.minimum)) * 100}%"></span>`).join('')}
            </div>
            <input class="duration-slider" type="range" min="${htmlEscape(duration.minimum)}" max="${htmlEscape(duration.maximum)}" step="${htmlEscape(duration.step)}" value="${htmlEscape(duration.value)}" aria-label="${htmlEscape(durationLabel)}" aria-valuetext="${htmlEscape(this.durationAriaText(duration.value))}" ${disabled ? 'disabled' : ''}>
          </div>
          <div class="duration-labels" aria-hidden="true">
            ${duration.labels.map(value => `<span class="duration-label ${value === duration.value ? 'is-current' : ''}" style="--label-position:${((value - duration.minimum) / Math.max(1, duration.maximum - duration.minimum)) * 100}%" data-duration-label="${htmlEscape(value)}">${htmlEscape(value)}s</span>`).join('')}
          </div>
        </div>` : ''}
      </section>`;

    this.shadowRoot.querySelector('[part="trigger"]')?.addEventListener('click', () => {
      if (!disabled) {
        if (this.open) this.hide('trigger');
        else this.show();
      }
    });
    this.shadowRoot.querySelector('ic-aspect-ratio-picker')?.addEventListener('input', event => {
      event.stopPropagation();
      const value = event.currentTarget.value;
      if (value === this.ratio) return;
      this.ratio = value;
      this.emitSetting('ratio', value);
    });
    this.shadowRoot.querySelectorAll('[data-resolution]').forEach(button => button.addEventListener('click', () => {
      const value = button.dataset.resolution;
      if (value === this.resolution) return;
      this.resolution = value;
      this.emitSetting('resolution', value);
    }));
    this.shadowRoot.querySelectorAll('[data-quality]').forEach(button => button.addEventListener('click', () => {
      const value = button.dataset.quality;
      if (value === this.quality) return;
      this.quality = value;
      this.emitSetting('quality', value);
    }));
    this.shadowRoot.querySelectorAll('[data-frame-size]').forEach(button => button.addEventListener('click', () => {
      this.setAttribute('frame-size', button.dataset.frameSize);
      this.emitSetting('frameSize', button.dataset.frameSize);
    }));
    frameSliders.forEach(([field, config]) => {
      const section = this.shadowRoot.querySelector(`[data-frame-section="${field}"]`);
      const slider = section.querySelector('input');
      slider.addEventListener('input', () => {
        const value = Number(slider.value);
        section.querySelector('output').textContent = config.text(value);
        slider.setAttribute('aria-valuetext', config.text(value));
        section.querySelectorAll('[data-frame-label]').forEach(label => {
          label.classList.toggle('is-current', Number(label.dataset.frameLabel) === value);
        });
      });
      slider.addEventListener('change', () => {
        const value = field === 'frameDurationMs' ? frameDurations[Number(slider.value)] : Number(slider.value);
        this.setAttribute(field === 'frameDurationMs' ? 'frame-duration-ms' : 'frame-count', value);
        this.emitSetting(field, value);
      });
    });
    if (showFrames) {
      this.shadowRoot.querySelector('[data-frame-section="frameDurationMs"] output').textContent = this.frameRateText(frameDuration);
      this.shadowRoot.querySelector('[data-frame-control="frameDurationMs"]').setAttribute('aria-valuetext', this.frameRateText(frameDuration));
    }
    const durationSlider = this.shadowRoot.querySelector('.duration-section .duration-slider');
    const previewDuration = () => {
      if (!durationSlider) return;
      const value = Number(durationSlider.value);
      const output = this.shadowRoot.querySelector('.duration-section .duration-value');
      if (output) output.textContent = `${value}s`;
      durationSlider.setAttribute('aria-valuetext', this.durationAriaText(value));
      this.shadowRoot.querySelectorAll('[data-duration-label]').forEach(label => {
        label.classList.toggle('is-current', Number(label.dataset.durationLabel) === value);
      });
    };
    durationSlider?.addEventListener('input', previewDuration);
    durationSlider?.addEventListener('change', () => {
      const value = Number(durationSlider.value);
      if (value === Number(this.duration)) return;
      this.duration = value;
      this.emitSetting('duration', value);
    });
    this.shadowRoot.querySelectorAll('[data-pixel]').forEach(input => {
      input.addEventListener('input', () => { this._pixelAdjustment = false; this.syncPixels({emit:true}); });
      input.addEventListener('blur', () => this.syncPixels({emit:true,commit:input.dataset.pixel}));
      input.addEventListener('keydown', event => {
        if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); this.syncPixels({emit:true,commit:input.dataset.pixel}); }
      });
    });
    this.shadowRoot.querySelector('[data-clear-pixels]')?.addEventListener('click', () => {
      this.shadowRoot.querySelectorAll('[data-pixel]').forEach(input => { input.value = ''; });
      this._pixelAdjustment = false;
      this.syncPixels({emit:true});
    });
    this.shadowRoot.querySelector('[data-swap-pixels]')?.addEventListener('click', () => {
      const width = this.shadowRoot.querySelector('[data-pixel="width"]');
      const height = this.shadowRoot.querySelector('[data-pixel="height"]');
      [width.value,height.value] = [height.value,width.value];
      this._pixelAdjustment = false;
      this.syncPixels({emit:true});
    });
    this.syncPixels();
    this.syncOpenPresentation();
    if (focusedFrameField) this.shadowRoot.querySelector(`[data-frame-control="${focusedFrameField}"]`)?.focus({ preventScroll: true });
    if (this.panel) this.panel.scrollTop = panelScrollTop;
    if (this.open) queueMicrotask(() => this.positionPanel());
  }

  syncOpenPresentation() {
    const panel = this.panel;
    const trigger = this.shadowRoot.querySelector('[part="trigger"]');
    trigger?.setAttribute('aria-expanded', String(this.open));
    if (!panel) return;
    if (this.open || this.dataset.motionState === 'exiting') {
      openTopLayer(panel, 'popover');
      setOverlayInteraction(panel, this.dataset.motionState !== 'exiting');
      if (this.open) queueMicrotask(() => this.positionPanel());
    } else {
      closeTopLayer(panel);
      setOverlayInteraction(panel, true);
    }
  }

  show() {
    if (this.open && this.dataset.motionState !== 'exiting') {
      this.positionPanel();
      return;
    }
    if (this.hasAttribute('disabled')) return;
    this.syncContract();
    const generation = ++this._motionGeneration;
    this.dataset.motionState = 'entering';
    setOverlayInteraction(this.panel, true);
    this.dispatchEvent(new CustomEvent('ic-show', { bubbles:true, composed:true }));
    this.open = true;
    queueMicrotask(async () => {
      this.positionPanel();
      await nextOverlayPaint();
      if (generation !== this._motionGeneration || !this.open) return;
      this.dataset.motionState = 'open';
      await waitForOverlayMotion(this.panel);
      if (generation !== this._motionGeneration || !this.open) return;
      this.dispatchEvent(new CustomEvent('ic-after-show', { bubbles:true, composed:true }));
    });
  }

  hide(reason = 'programmatic') {
    if (!this.open) return;
    const generation = ++this._motionGeneration;
    this.dataset.motionState = 'exiting';
    setOverlayInteraction(this.panel, false);
    this.open = false;
    this.dispatchEvent(new CustomEvent('ic-hide', { bubbles:true, composed:true, detail:{ reason } }));
    queueMicrotask(async () => {
      await waitForOverlayMotion(this.panel);
      if (generation !== this._motionGeneration || this.open || this.dataset.motionState !== 'exiting') return;
      this.dataset.motionState = 'closed';
      this.syncOpenPresentation();
      setOverlayInteraction(this.panel, true);
      this.dispatchEvent(new CustomEvent('ic-after-hide', { bubbles:true, composed:true, detail:{ reason } }));
    });
  }
}

define('ic-generation-settings-picker', IcGenerationSettingsPicker);
