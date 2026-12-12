import './text-entry/input.js?v=asset-6cf5d62d6003';
import './actions/button.js?v=asset-c7c7f34d98f4';
import './icon.js?v=asset-ca9087e7a5bd';
import { define } from './registration.js?v=asset-8c35a8eca837';

const endpoint = '/api/corpus/search';
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[char]));
const tr = key => window.StudioI18n?.t?.(key) || key;

function storedUrl(value) {
  if (typeof value !== 'string' || !value) return '';
  try {
    const url = new URL(value, location.origin);
    return !url.username && !url.password && ['http:', 'https:'].includes(url.protocol) ? url.href : '';
  } catch {
    return '';
  }
}

export class IcCanvasCorpusHistory extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this._open = false;
    this.items = [];
    this.nextOffset = null;
    this.searchRequest = null;
    this.actionRequest = null;
    this.error = '';
    this._promptTarget = 'new';
    this.localize = () => {
      this.input.setAttribute('placeholder', tr('smart.corpus.search'));
      this.input.setAttribute('aria-label', tr('smart.corpus.search'));
      this.renderResults();
    };
  }

  connectedCallback() {
    if (!this.input) this.mount();
    window.addEventListener('studio-lang-change', this.localize);
  }

  disconnectedCallback() {
    window.removeEventListener('studio-lang-change', this.localize);
    this.open = false;
  }

  get label() { return tr('smart.corpus.history'); }

  set promptTarget(value) {
    this._promptTarget = value;
    if (this._open) this.renderResults();
  }

  set open(value) {
    if (this._open === value) return;
    this._open = value;
    if (value) {
      this.search();
      return;
    }
    clearTimeout(this.searchTimer);
    this.searchTimer = 0;
    this.searchRequest?.abort();
    this.actionRequest?.abort();
    this.searchRequest = this.actionRequest = null;
    this.items = [];
    this.nextOffset = null;
    this.error = '';
    this.input.value = '';
    this.renderResults();
  }

  focus(options) { this.input?.focus(options); }

  mount() {
    this.shadowRoot.innerHTML = `
      <style>
        :host { display:flex; flex-direction:column; height:100%; gap:var(--ui-space-4); padding:var(--ui-space-4) var(--ui-space-6) var(--ui-space-6); }
        * { box-sizing:border-box; }
        ic-input { width:min(100%, 28rem); flex:none; }
        [data-results] { min-height:0; overflow:auto; }
        .grid { display:grid; gap:var(--ui-space-3); grid-template-columns:repeat(auto-fill,minmax(min(100%, 18rem),1fr)); }
        article { display:flex; flex-direction:column; min-width:0; overflow:hidden; border:var(--ui-border-width-thin) solid var(--ui-color-border-secondary); border-radius:var(--ui-radius-l); }
        article > img { display:block; width:100%; aspect-ratio:16/9; object-fit:cover; background:var(--ui-color-surface-subtle); }
        .body { display:flex; flex:1; flex-direction:column; gap:var(--ui-space-2); min-width:0; padding:var(--ui-space-3); }
        .meta { display:flex; flex-wrap:wrap; gap:var(--ui-space-1) var(--ui-space-2); color:var(--ui-color-text-secondary); font:var(--ui-text-caption); overflow-wrap:anywhere; }
        .meta a { color:inherit; }
        p { margin:0; }
        .prompt { display:-webkit-box; overflow:hidden; -webkit-line-clamp:3; -webkit-box-orient:vertical; overflow-wrap:anywhere; white-space:pre-line; }
        .actions { display:flex; flex-wrap:wrap; gap:var(--ui-space-1); margin-block-start:auto; }
        .status { margin-block:var(--ui-space-3); color:var(--ui-color-text-secondary); }
        .more { margin-block:var(--ui-space-3); }
      </style>
      <ic-input type="search" size="s" autocomplete="off" maxlength="1000">
        <ic-icon slot="start" name="search"></ic-icon>
      </ic-input>
      <div data-results></div>
    `;
    this.input = this.shadowRoot.querySelector('ic-input');
    this.results = this.shadowRoot.querySelector('[data-results]');
    this.input.addEventListener('input', event => {
      if (!event.isComposing) this.queueSearch();
    });
    this.input.addEventListener('compositionend', () => this.queueSearch());
    this.results.addEventListener('click', event => {
      const button = event.target.closest('ic-button');
      if (button?.matches('[data-more]')) this.search(this.nextOffset);
      else if (button?.matches('[data-reuse]')) this.reuse(button);
    });
    this.localize();
  }

  queueSearch() {
    clearTimeout(this.searchTimer);
    this.searchRequest?.abort();
    this.searchRequest = null;
    this.items = [];
    this.nextOffset = null;
    this.error = '';
    this.searchTimer = setTimeout(() => {
      this.searchTimer = 0;
      this.search();
    }, 260);
    this.renderResults();
  }

  async search(offset = 0) {
    if (!this._open || this.searchRequest) return;
    const request = new AbortController();
    this.searchRequest = request;
    this.error = '';
    const query = new URLSearchParams({
      q: this.input.value, kind: 'solutions', succeeded_only: 'true', limit: '24', offset: String(offset),
    });
    this.renderResults();
    try {
      const response = await fetch(`${endpoint}?${query}`, { cache: 'no-store', signal: request.signal });
      if (!response.ok) throw new Error();
      const page = await response.json();
      if (request.signal.aborted) return;
      this.items = offset ? this.items.concat(page.items) : page.items;
      this.nextOffset = page.next_offset;
    } catch {
      if (!request.signal.aborted) this.error = tr('smart.corpus.loadFailed');
    } finally {
      if (this.searchRequest === request) {
        this.searchRequest = null;
        this.renderResults();
      }
    }
  }

  async reuse(button) {
    if (!this._open || this.actionRequest) return;
    const result = this.items[Number(button.dataset.result)];
    if (!result) return;
    const request = new AbortController();
    this.actionRequest = request;
    this.error = '';
    button.loading = true;
    try {
      const query = new URLSearchParams({ canvas_id: result.canvas_id });
      const response = await fetch(`${endpoint}/${encodeURIComponent(result.id)}?${query}`, {
        cache: 'no-store', signal: request.signal,
      });
      if (!response.ok) throw new Error();
      const item = await response.json();
      if (request.signal.aborted) return;
      const action = button.dataset.reuse;
      const media = action === 'prompt' ? null : (item[action] || []).find(
        candidate => candidate.media_id === button.dataset.media,
      );
      if (action !== 'prompt' && !media) throw new Error();
      this.dispatchEvent(new CustomEvent('ic-history-reuse', {
        bubbles: true, composed: true, detail: { item, media },
      }));
    } catch {
      if (!request.signal.aborted) this.error = tr('smart.corpus.unavailable');
    } finally {
      if (this.actionRequest === request) {
        this.actionRequest = null;
        button.loading = false;
        if (this.error) this.renderResults();
      }
    }
  }

  renderCard(item, index) {
    const image = storedUrl(item.thumbnail_url);
    const prompt = item.prompt || item.model_prompt;
    const referenceButtons = (field, label) => (item[field] || []).map((media, mediaIndex, list) => {
      const text = list.length > 1 ? `${label} ${mediaIndex + 1}` : label;
      return `<ic-button type="button" size="s" hierarchy="secondary" data-result="${index}"
        data-reuse="${field}" data-media="${escapeHtml(media.media_id)}"
        label="${escapeHtml(`${text}: ${media.name}`)}">${escapeHtml(text)}</ic-button>`;
    }).join('');
    const promptLabel = this._promptTarget === 'new' ? tr('smart.corpus.newPrompt') : tr('smart.corpus.usePrompt');
    const locator = new URLSearchParams({ id: item.canvas_id });
    if (item.node_id) locator.set('node_id', item.node_id);
    const source = item.canvas_title && item.canvas_id
      ? `<a target="_blank" rel="noopener" href="/static/smart-canvas.html?${escapeHtml(locator)}">${escapeHtml(item.canvas_title)}</a>`
      : '';
    return `<article>
      ${image ? `<img src="${escapeHtml(image)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : ''}
      <div class="body">
        <div class="meta">${item.model ? `<span>${escapeHtml(item.model)}</span>` : ''}${source}</div>
        ${prompt ? `<p class="prompt" title="${escapeHtml(prompt)}">${escapeHtml(prompt)}</p>` : ''}
        <div class="actions">
          ${prompt ? `<ic-button type="button" size="s" hierarchy="secondary" data-result="${index}" data-reuse="prompt">${escapeHtml(promptLabel)}</ic-button>` : ''}
          ${referenceButtons('outputs', tr('smart.corpus.insertOutput'))}
          ${referenceButtons('references', tr('smart.corpus.insertReference'))}
        </div>
      </div>
    </article>`;
  }

  renderResults() {
    if (!this.results) return;
    if (!this._open) {
      this.results.replaceChildren();
      return;
    }
    const status = this.error || (this.searchTimer || this.searchRequest ? tr('smart.corpus.searching') : (
      this.items.length ? '' : tr('smart.corpus.empty')
    ));
    this.results.innerHTML = `
      <div class="grid">${this.items.map((item, index) => this.renderCard(item, index)).join('')}</div>
      ${status ? `<p class="status" role="status">${escapeHtml(status)}</p>` : ''}
      ${this.nextOffset !== null && !this.searchRequest
        ? `<ic-button class="more" type="button" size="s" hierarchy="secondary" data-more>${escapeHtml(tr('smart.corpus.more'))}</ic-button>` : ''}
    `;
  }
}

define('ic-canvas-corpus-history', IcCanvasCorpusHistory);
