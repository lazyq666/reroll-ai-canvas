import { moveComposite } from './shared.js?v=asset-5d91c8f5b450';


export class IcComposite extends HTMLElement {
  constructor() { super(); this._lastContractError = ''; this.attachShadow({mode: 'open'}); this._childObserver = new MutationObserver(() => this.render()); }
  connectedCallback() { if (Object.hasOwn(this, 'density')) { const value = this.density; delete this.density; this.density = value; } this.render(); this._childObserver.observe(this, {childList: true}); this.addEventListener('keydown', event => this.onKeydown(event)); this.addEventListener('click', event => this.onClick(event)); }
  disconnectedCallback() { this._childObserver.disconnect(); }
  attributeChangedCallback() { if (this.isConnected) this.render(); }
  get density() { return this.getAttribute('density') || ''; }
  set density(value) { if (value) this.setAttribute('density', value); else this.removeAttribute('density'); }
  get orientation() { return this.getAttribute('orientation') || 'horizontal'; }
  items() { return [...this.children].filter(item => item.matches('button,[href],[data-value]') && !item.hasAttribute('disabled')); }
  onKeydown(event) { moveComposite(this.items(), event.target.closest('button,[href],[data-value]'), event, this.orientation); }
  onClick() {}
}

