import { define } from '../registration.js?v=asset-8c35a8eca837';
import { IcContainerElement, sharedStyles } from '../containers-data.js?v=asset-aa797404de2a';
const LIST_KINDS = new Set(['unordered', 'ordered', 'description']);

export class IcList extends IcContainerElement {
  static observedAttributes = ['label', 'kind'];
  validateContract() {
    const label = this.getAttribute('label')?.trim();
    const kind = this.getAttribute('kind') || 'unordered';
    if (!label) return 'label is required for ic-list';
    if (!LIST_KINDS.has(kind)) return 'kind must be unordered, ordered, or description';
    const expected = { unordered: 'UL', ordered: 'OL', description: 'DL' }[kind];
    const children = [...this.children].filter(item => item.tagName !== 'TEMPLATE');
    if (children.length !== 1 || children[0].tagName !== expected) return `ic-list kind ${kind} requires exactly one native ${expected.toLowerCase()} child`;
    return '';
  }
  validateAndExpose() {
    const valid = super.validateAndExpose();
    this.setAttribute('role', 'region');
    this.setAttribute('aria-label', this.getAttribute('label')?.trim() || '');
    return valid;
  }
  render() {
    this.shadowRoot.innerHTML = `<style>${sharedStyles}
      :host { display:block; min-width:0; }
      .list { min-width:0; color:var(--ui-color-text-primary); }
      ::slotted(ul),::slotted(ol),::slotted(dl) { margin:0; padding:0; }
      ::slotted(ul),::slotted(ol) { padding-inline-start:var(--ui-space-6); }
      :host-context([data-ui-density="small"]) .list { font-size:var(--ui-density-font-size); }
    </style><div class="list"><slot></slot></div>`;
    this.validateAndExpose(); this.bindSlotValidation();
  }
}


define('ic-list', IcList);
