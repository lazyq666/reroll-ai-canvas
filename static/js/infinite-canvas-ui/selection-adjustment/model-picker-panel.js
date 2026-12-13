const PLACEHOLDER_VALUES = new Set([
  '__unavailable_model__',
  '__no_model__',
  '__unavailable__',
  '__no_provider__',
]);

const SEARCH_ICON_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"></circle><path d="m21 21-4.3-4.3"></path></svg>';
const CHECK_ICON_SVG = '<svg class="ic-mp-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"></path></svg>';
export const GENERIC_PROVIDER_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="6.5" rx="2"></rect><rect x="3" y="13.5" width="18" height="6.5" rx="2"></rect><circle cx="7.5" cy="7.25" r="1" fill="currentColor" stroke="none"></circle><circle cx="7.5" cy="16.75" r="1" fill="currentColor" stroke="none"></circle></svg>';
export const GENERIC_MODEL_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1.8"></rect><rect x="14" y="3" width="7" height="7" rx="1.8"></rect><rect x="8.5" y="14" width="7" height="7" rx="1.8"></rect></svg>';

const PANEL_STYLE_TEXT = `
  #listbox[data-ic-model-picker-split="true"] {
    box-sizing: border-box;
    inline-size: 21.5rem;
    max-inline-size: min(24rem, calc(100vw - 1.5rem));
    max-block-size: none;
    padding: 0;
    overflow: hidden;
  }

  #listbox[data-ic-model-picker-split="true"] > slot:not([name]) {
    display: none;
  }

  .ic-mp-root {
    display: flex;
    flex-direction: column;
    inline-size: 100%;
    color: var(--ui-color-text-primary);
    font: var(--ui-text-body-compact);
    user-select: none;
  }

  .ic-mp-search {
    display: flex;
    align-items: center;
    gap: var(--ui-space-2, 0.5rem);
    padding: var(--ui-space-2) var(--ui-space-3);
    border-block-end: 1px solid var(--ui-color-border-secondary);
  }

  .ic-mp-search-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    inline-size: 0.875rem;
    block-size: 0.875rem;
    flex: 0 0 0.875rem;
    color: var(--ui-color-text-tertiary);
  }

  .ic-mp-search-icon svg {
    inline-size: 100%;
    block-size: 100%;
    display: block;
  }

  .ic-mp-search-input {
    flex: 1 1 auto;
    min-inline-size: 0;
    border: 0;
    outline: none;
    padding: 0;
    background: transparent;
    color: var(--ui-color-text-primary);
    font: var(--ui-text-body-compact);
  }

  .ic-mp-search-input::placeholder {
    color: var(--ui-color-text-placeholder);
  }

  .ic-mp-search-clear {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    inline-size: 1.125rem;
    block-size: 1.125rem;
    flex: 0 0 1.125rem;
    border: 0;
    border-radius: 999px;
    padding: 0;
    background: var(--ui-color-action-tertiary-hover);
    color: var(--ui-color-text-secondary);
    font-size: 0.75rem;
    line-height: 1;
    cursor: pointer;
  }

  .ic-mp-search-clear:hover {
    color: var(--ui-color-text-primary);
  }

  .ic-mp-search-clear[hidden] {
    display: none;
  }

  .ic-mp-row-provider-icon {
    display: inline-block;
    inline-size: 1em;
    block-size: 1em;
    margin-inline-end: var(--ui-space-1);
    object-fit: contain;
    vertical-align: text-bottom;
  }
  .ic-mp-row-provider-icon[data-monochrome="true"] {
    filter: var(--ic-monochrome-icon-filter, none);
  }

  .ic-mp-body {
    display: grid;
    grid-template-columns: 3rem minmax(0, 1fr);
    min-block-size: 10rem;
    max-block-size: 17rem;
  }

  .ic-mp-root--multiple .ic-mp-body {
    grid-template-columns: minmax(0, 1fr);
    min-block-size: 0;
    max-block-size: min(17rem, 45vh);
  }

  .ic-mp-root--multiple .ic-mp-rail {
    display: none;
  }

  .ic-mp-rail {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--ui-space-1);
    padding: calc(var(--ui-space-3) / 2);
    border-inline-end: 1px solid var(--ui-color-border-secondary);
    overflow-y: auto;
    overscroll-behavior: contain;
  }

  .ic-mp-rail-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    inline-size: 2.125rem;
    block-size: 2.125rem;
    flex: 0 0 2.125rem;
    padding: 0;
    border: 0;
    border-radius: var(--ui-radius-s, 0.5rem);
    background: transparent;
    color: var(--ui-color-text-primary);
    cursor: pointer;
    transition: background-color 120ms ease, opacity 120ms ease;
  }

  .ic-mp-rail-btn:hover {
    background: var(--ui-color-action-tertiary-hover);
  }

  .ic-mp-rail-btn.is-selected,
  .ic-mp-rail-btn.is-search-match {
    background: var(--ui-color-action-secondary-selected);
  }

  .ic-mp-rail-btn.is-search-focus {
    background: var(--ui-color-action-secondary-selected-hover, var(--ui-color-action-secondary-selected));
  }

  .ic-mp-rail-btn.is-search-dimmed {
    opacity: 0.26;
  }

  .ic-mp-rail-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    inline-size: 1.125rem;
    block-size: 1.125rem;
    overflow: hidden;
    border-radius: 3px;
  }

  .ic-mp-rail-icon[data-brand-mark="true"] {
    justify-content: flex-start;
  }

  .ic-mp-rail-icon img {
    display: block;
    inline-size: 100%;
    block-size: 100%;
    object-fit: contain;
  }

  .ic-mp-rail-icon[data-brand-mark="true"] img {
    inline-size: auto;
    max-inline-size: none;
    block-size: 1rem;
    object-fit: fill;
  }

  .ic-mp-rail-icon img[data-monochrome="true"] {
    filter: var(--ic-monochrome-icon-filter, none);
  }

  .ic-mp-rail-icon svg {
    display: block;
    inline-size: 1rem;
    block-size: 1rem;
  }

  .ic-mp-list {
    display: flex;
    flex-direction: column;
    gap: calc(var(--ui-space-1) / 2);
    padding: calc(var(--ui-space-3) / 2);
    overflow-y: auto;
    overscroll-behavior: contain;
  }

  .ic-mp-row {
    display: flex;
    align-items: center;
    gap: var(--ui-space-2);
    inline-size: 100%;
    min-block-size: 2rem;
    padding: var(--ui-space-1) var(--ui-space-2);
    border: 0;
    border-radius: var(--ui-radius-s, 0.5rem);
    background: transparent;
    color: var(--ui-color-text-primary);
    font: var(--ui-text-body-compact);
    text-align: start;
    cursor: pointer;
    transition: background-color 100ms ease;
  }

  .ic-mp-row:hover,
  .ic-mp-row.is-active {
    background: var(--ui-color-action-tertiary-hover);
  }

  .ic-mp-row.is-current {
    background: var(--ui-color-action-secondary-selected);
  }

  .ic-mp-root--multiple .ic-mp-row {
    flex-shrink: 0;
  }

  .ic-mp-root--multiple .ic-mp-row.is-current {
    background: var(--ui-color-action-secondary-selected-hover);
  }

  .ic-mp-row:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }

  .ic-mp-row-main {
    display: inline-flex;
    align-items: center;
    gap: calc(var(--ui-space-3) / 2);
    min-inline-size: 0;
    flex: 1 1 auto;
    overflow: hidden;
  }

  .ic-mp-row-title {
    flex: 0 1 auto;
    min-inline-size: 0;
    line-height: 1.25rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .ic-mp-provider-tag {
    box-sizing: border-box;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: 0 0 auto;
    block-size: 1rem;
    max-inline-size: 6.25rem;
    padding: var(--ui-space-0) calc(var(--ui-space-3) / 2);
    border: 1px solid color-mix(in srgb, var(--ui-color-border-primary) 65%, transparent);
    border-radius: var(--ui-radius-pill, 999px);
    color: color-mix(in srgb, var(--ui-color-text-tertiary) 82%, var(--ui-color-text-secondary));
    font-size: var(--ui-font-size-1, 0.625rem);
    font-weight: 400;
    line-height: normal;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .ic-mp-row-title mark,
  .ic-mp-provider-tag mark {
    background: color-mix(in srgb, var(--ui-color-text-link) 22%, transparent);
    color: inherit;
    border-radius: 3px;
    padding: var(--ui-space-0);
  }

  .ic-mp-check {
    inline-size: 0.875rem;
    block-size: 0.875rem;
    flex: 0 0 0.875rem;
    margin-inline-start: auto;
    color: var(--ui-color-text-primary);
  }

  .ic-mp-empty {
    padding: 2rem 0.75rem;
    text-align: center;
    color: var(--ui-color-text-tertiary);
    font-size: 0.75rem;
  }
`;

function translateModelPicker(key, fallback, params) {
  const i18n = typeof window !== 'undefined' ? (window.StudioI18n || window.I18n) : null;
  if (i18n && typeof i18n.t === 'function') {
    const translated = params ? i18n.t(key, params) : i18n.t(key);
    if (translated && translated !== key) return translated;
  }
  return fallback;
}

function defaultSearchPlaceholder() {
  return translateModelPicker('smart.modelPickerSearchPlaceholder', 'Search all models or providers...');
}

function emptySearchMessage(query) {
  return translateModelPicker('smart.modelPickerNoMatch', `No models matching "${query}"`, { query });
}

function otherModelsLabel() {
  return translateModelPicker('smart.modelPickerOtherModels', 'Other models');
}

function emptyModelsMessage() {
  return translateModelPicker('smart.modelPickerEmpty', 'No available models');
}

export function modelPickerCountLabel(count) {
  return translateModelPicker('smart.modelPickerSelectedCount', '{count} models').replace('{count}',String(count));
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    '\'': '&#39;',
  })[ch]);
}

function highlightMatch(text, query) {
  const source = String(text ?? '');
  if (!query) return escapeHtml(source);
  const index = source.toLowerCase().indexOf(query.toLowerCase());
  if (index === -1) return escapeHtml(source);
  return `${escapeHtml(source.slice(0, index))}<mark>${escapeHtml(source.slice(index, index + query.length))}</mark>${escapeHtml(source.slice(index + query.length))}`;
}

export function isSplitModelPickerSelect(select) {
  if (!select || select.dataset.componentVariant !== 'model-picker') return false;
  if (select.hasAttribute('data-model-picker-split')) return true;
  return select.authoredOptions.some(option => (
    Boolean(option.dataset.providerName || option.dataset.brandId)
  ));
}

function parseModelOptions(select) {
  const items = [];
  for (const option of select.authoredOptions) {
    if (PLACEHOLDER_VALUES.has(option.value)) continue;
    const label = option.label || option.textContent?.trim() || '';
    if (!option.value.trim() || !label) continue;
    items.push({
      option,
      value: option.value,
      label,
      rawModel: option.dataset.modelRaw?.trim() || label,
      disabled: option.disabled,
      brandId: option.dataset.brandId?.trim() || 'other',
      brandLabel: option.dataset.brandLabel?.trim() || otherModelsLabel(),
      brandIconSrc: option.dataset.brandIconSrc?.trim() || '',
      brandIconMonochrome: option.hasAttribute('data-brand-icon-monochrome'),
      brandIconBrandMark: option.hasAttribute('data-brand-icon-brand-mark'),
      providerName: option.dataset.providerName?.trim() || '',
      providerIconSrc: option.dataset.providerIconSrc?.trim() || '',
      providerIconMonochrome: option.hasAttribute('data-provider-icon-monochrome'),
    });
  }
  return items;
}

function groupBrands(items) {
  const seen = new Map();
  for (const item of items) {
    if (seen.has(item.brandId)) continue;
    seen.set(item.brandId, {
      id: item.brandId,
      label: item.brandLabel,
      src: item.brandIconSrc,
      monochrome: item.brandIconMonochrome,
      brandMark: item.brandIconBrandMark,
    });
  }
  const list = [...seen.values()];
  list.sort((a, b) => {
    if (a.id === 'other' && b.id !== 'other') return 1;
    if (b.id === 'other' && a.id !== 'other') return -1;
    return 0;
  });
  return list;
}

export class ModelPickerPanel {
  constructor(select) {
    this.select = select;
    this.root = null;
    this.styleEl = null;
    this.searchInput = null;
    this.clearButton = null;
    this.railEl = null;
    this.listEl = null;
    this.searchQuery = '';
    this.activeBrandId = '';
    this.searchFocusBrandId = '';
    this.highlightedIndex = -1;
    this.visibleRows = [];
    this.stopWheel = event => event.stopPropagation();
  }

  mount() {
    const shadow = this.select.shadowRoot;
    const listbox = shadow?.querySelector('#listbox');
    if (!shadow || !listbox) return false;

    if (!this.styleEl) {
      this.styleEl = document.createElement('style');
      this.styleEl.setAttribute('data-ic-model-picker-panel-style', '');
      this.styleEl.textContent = PANEL_STYLE_TEXT;
      shadow.append(this.styleEl);
    }

    listbox.dataset.icModelPickerSplit = 'true';

    if (!this.root) {
      const root = document.createElement('div');
      root.className = 'ic-mp-root';
      root.innerHTML = `
        <div class="ic-mp-search">
          <span class="ic-mp-search-icon">${SEARCH_ICON_SVG}</span>
          <input class="ic-mp-search-input" type="text" autocomplete="off" spellcheck="false" />
          <button class="ic-mp-search-clear" type="button" hidden aria-label="Clear">×</button>
        </div>
        <div class="ic-mp-body">
          <div class="ic-mp-rail" role="tablist"></div>
          <div class="ic-mp-list" role="listbox"></div>
        </div>
      `;
      this.root = root;
      this.searchInput = root.querySelector('.ic-mp-search-input');
      this.clearButton = root.querySelector('.ic-mp-search-clear');
      this.railEl = root.querySelector('.ic-mp-rail');
      this.listEl = root.querySelector('.ic-mp-list');

      // Keep interactions inside the split panel isolated from WaSelect's listbox handlers
      root.addEventListener('mousedown', event => event.stopPropagation());
      root.addEventListener('mouseup', event => event.stopPropagation());
      root.addEventListener('click', event => event.stopPropagation());
      root.addEventListener('keydown', event => this.handleKeyDown(event));
      this.railEl.addEventListener('wheel', this.stopWheel, { passive: false });
      this.listEl.addEventListener('wheel', this.stopWheel, { passive: false });

      this.searchInput.addEventListener('input', () => {
        this.searchQuery = this.searchInput.value;
        this.searchFocusBrandId = '';
        this.highlightedIndex = -1;
        this.syncClearButton();
        this.renderLists();
      });

      this.clearButton.addEventListener('click', () => {
        this.searchQuery = '';
        this.searchFocusBrandId = '';
        this.highlightedIndex = -1;
        this.searchInput.value = '';
        this.syncClearButton();
        this.renderLists();
        this.searchInput.focus({ preventScroll: true });
      });

      listbox.append(root);
    }

    this.searchInput.placeholder = this.select.dataset.searchPlaceholder || defaultSearchPlaceholder();
    this.root.classList.toggle('ic-mp-root--multiple', this.select.multiple);
    this.listEl.setAttribute('aria-multiselectable', String(this.select.multiple));
    this.syncClearButton();
    this.renderLists();
    return true;
  }

  unmount() {
    const listbox = this.select.shadowRoot?.querySelector('#listbox');
    if (listbox) delete listbox.dataset.icModelPickerSplit;
    this.railEl?.removeEventListener('wheel', this.stopWheel);
    this.listEl?.removeEventListener('wheel', this.stopWheel);
    this.root?.remove();
    this.styleEl?.remove();
    this.root = null;
    this.styleEl = null;
    this.searchInput = null;
    this.clearButton = null;
    this.railEl = null;
    this.listEl = null;
  }

  onShow() {
    if (!this.mount()) return;
    this.searchQuery = '';
    this.searchFocusBrandId = '';
    this.highlightedIndex = -1;
    if (this.searchInput) {
      this.searchInput.value = '';
      this.searchInput.placeholder = this.select.dataset.searchPlaceholder || defaultSearchPlaceholder();
    }
    this.syncClearButton();

    const items = parseModelOptions(this.select);
    const currentValue = Array.isArray(this.select.value) ? this.select.value[0] : this.select.value;
    const selectedItem = items.find(item => item.value === currentValue);
    if (selectedItem) {
      this.activeBrandId = selectedItem.brandId;
    } else if (items.length) {
      this.activeBrandId = items[0].brandId;
    }

    this.renderLists();
    requestAnimationFrame(() => {
      if (!this.select.open) return;
      this.searchInput?.focus({ preventScroll: true });
      if (this.select.multiple) this.listEl.scrollTop = 0;
      else this.listEl?.querySelector('.ic-mp-row.is-current')?.scrollIntoView({ block: 'nearest' });
    });
  }

  syncClearButton() {
    if (!this.clearButton) return;
    this.clearButton.hidden = !this.searchQuery;
  }

  handleKeyDown(event) {
    event.stopPropagation();
    if (event.key === 'Escape') {
      event.preventDefault();
      if (this.searchQuery) {
        this.searchQuery = '';
        this.searchFocusBrandId = '';
        this.highlightedIndex = -1;
        if (this.searchInput) this.searchInput.value = '';
        this.syncClearButton();
        this.renderLists();
      } else {
        this.select.hide();
        this.select.displayInput?.focus({ preventScroll: true });
      }
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (!this.visibleRows.length) return;
      this.highlightedIndex = (this.highlightedIndex + 1) % this.visibleRows.length;
      this.syncActiveRowClass();
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (!this.visibleRows.length) return;
      this.highlightedIndex = this.highlightedIndex <= 0
        ? this.visibleRows.length - 1
        : this.highlightedIndex - 1;
      this.syncActiveRowClass();
      return;
    }
    if (event.key === 'Enter' && !event.isComposing) {
      const targetIndex = this.highlightedIndex >= 0 ? this.highlightedIndex : 0;
      const target = this.visibleRows[targetIndex];
      if (target && !target.disabled) {
        event.preventDefault();
        this.chooseItem(target);
      }
    }
  }

  syncActiveRowClass() {
    if (!this.listEl) return;
    const buttons = [...this.listEl.querySelectorAll('.ic-mp-row')];
    buttons.forEach((button, index) => {
      const active = index === this.highlightedIndex;
      button.classList.toggle('is-active', active);
      if (active) button.scrollIntoView({ block: 'nearest' });
    });
  }

  chooseItem(item) {
    const adapter = this.select.optionAdapters?.get(item.option);
    if (!adapter || adapter.disabled) return;
    const multiple = this.select.multiple;
    const selected = new Set(multiple && Array.isArray(this.select.value) ? this.select.value : []);
    if (selected.has(item.value)) selected.delete(item.value);
    else selected.add(item.value);
    for (const authored of this.select.authoredOptions) {
      authored.selected = selected.has(authored.value);
      if (multiple) authored.toggleAttribute('selected', authored.selected);
    }
    this.activeBrandId = item.brandId;
    this.select.hasInteracted = true;
    this.select.valueHasChanged = true;
    this.select.setSelectedOptions(multiple ? this.select.getAllOptions().filter(option => selected.has(option.value)) : adapter);
    this.select.syncModelPickerTrigger();
    this.select.requestUpdate('value');
    this.select.updateComplete.then(() => {
      this.select.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true }));
      this.select.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      if (multiple) {
        this.renderLists();
        this.searchInput?.focus({ preventScroll: true });
      } else this.select.displayInput?.focus({ preventScroll: true });
    });
    if (!multiple) this.select.hide();
  }

  renderLists() {
    if (!this.railEl || !this.listEl) return;
    const items = parseModelOptions(this.select);
    const currentValue = Array.isArray(this.select.value) ? this.select.value[0] : this.select.value;
    const query = this.searchQuery.trim();
    const isSearching = query.length > 0;
    const q = query.toLowerCase();

    const matchedItems = isSearching
      ? items.filter(item => (
          item.label.toLowerCase().includes(q)
          || item.providerName.toLowerCase().includes(q)
          || (q.length >= 2 && (
            item.rawModel.toLowerCase().includes(q)
            || item.brandLabel.toLowerCase().includes(q)
          ))
        ))
      : [];

    if (this.select.multiple) {
      this.renderRows(isSearching ? matchedItems : items,query,currentValue);
      return;
    }

    const brands = groupBrands(items);
    if (!brands.some(brand => brand.id === this.activeBrandId)) {
      const selectedItem = items.find(item => item.value === currentValue);
      this.activeBrandId = selectedItem?.brandId || brands[0]?.id || '';
    }

    const matchedBrands = new Set(matchedItems.map(item => item.brandId));
    if (this.searchFocusBrandId && !matchedBrands.has(this.searchFocusBrandId)) {
      this.searchFocusBrandId = '';
    }

    // Left vertical brand rail (pure soft fill highlight, no border stroke)
    this.railEl.innerHTML = brands.map(brand => {
      let cls = 'ic-mp-rail-btn';
      if (isSearching) {
        if (this.searchFocusBrandId === brand.id) cls += ' is-search-focus';
        else if (matchedBrands.has(brand.id)) cls += ' is-search-match';
        else cls += ' is-search-dimmed';
      } else if (brand.id === this.activeBrandId) {
        cls += ' is-selected';
      }
      const iconHtml = brand.src
        ? `<img src="${escapeHtml(brand.src)}" alt=""${brand.monochrome ? ' data-monochrome="true"' : ''}>`
        : GENERIC_MODEL_SVG;
      const ariaSelected = isSearching
        ? String(matchedBrands.has(brand.id))
        : String(brand.id === this.activeBrandId);
      return `<button type="button" class="${cls}" role="tab" aria-selected="${ariaSelected}" data-brand-id="${escapeHtml(brand.id)}" title="${escapeHtml(brand.label)}" aria-label="${escapeHtml(brand.label)}"><span class="ic-mp-rail-icon"${brand.brandMark ? ' data-brand-mark="true"' : ''}>${iconHtml}</span></button>`;
    }).join('');

    this.railEl.querySelectorAll('.ic-mp-rail-btn').forEach(button => {
      button.addEventListener('click', () => {
        const brandId = button.dataset.brandId || '';
        if (isSearching) {
          if (!matchedBrands.has(brandId)) return;
          this.searchFocusBrandId = this.searchFocusBrandId === brandId ? '' : brandId;
        } else {
          this.activeBrandId = brandId;
        }
        this.highlightedIndex = -1;
        this.renderLists();
        this.searchInput?.focus({ preventScroll: true });
      });
    });

    // Right model list: NO section title or count header
    const rows = isSearching
      ? (this.searchFocusBrandId
        ? matchedItems.filter(item => item.brandId === this.searchFocusBrandId)
        : matchedItems)
      : items.filter(item => item.brandId === this.activeBrandId);

    this.renderRows(rows,query,currentValue);
  }

  renderRows(rows,query,currentValue) {
    this.visibleRows = rows;

    if (!rows.length) {
      this.listEl.innerHTML = `<div class="ic-mp-empty">${escapeHtml(query ? emptySearchMessage(query) : emptyModelsMessage())}</div>`;
      return;
    }

    const selected = new Set(Array.isArray(this.select.value) ? this.select.value : [currentValue]);
    this.listEl.innerHTML = rows.map((item, index) => {
      const isCurrent = selected.has(item.value);
      const providerIcon = this.select.multiple
        ? item.providerIconSrc
          ? `<img class="ic-mp-row-provider-icon" src="${escapeHtml(item.providerIconSrc)}" alt=""${item.providerIconMonochrome ? ' data-monochrome="true"' : ''}>`
          : `<span class="ic-mp-row-provider-icon">${GENERIC_PROVIDER_SVG}</span>`
        : '';
      const providerTagHtml = item.providerName
        ? `<span class="ic-mp-provider-tag" title="${escapeHtml(item.providerName)}">${providerIcon}${highlightMatch(item.providerName, query)}</span>`
        : '';
      return `<button type="button" class="ic-mp-row${isCurrent ? ' is-current' : ''}${index === this.highlightedIndex ? ' is-active' : ''}" role="option" aria-selected="${isCurrent ? 'true' : 'false'}" data-row-index="${index}"${item.disabled ? ' disabled' : ''}>
        <span class="ic-mp-row-main">
          <span class="ic-mp-row-title">${highlightMatch(item.label, query)}</span>
          ${providerTagHtml}
        </span>
        ${isCurrent ? CHECK_ICON_SVG : ''}
      </button>`;
    }).join('');

    this.listEl.querySelectorAll('.ic-mp-row').forEach(button => {
      button.addEventListener('click', () => {
        const index = Number(button.dataset.rowIndex);
        const item = this.visibleRows[index];
        if (item && !item.disabled) this.chooseItem(item);
      });
    });
  }
}
