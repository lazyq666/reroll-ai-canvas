import { ensureBlockStyles } from './styles.js?v=asset-d43fb31cc957';
ensureBlockStyles();
import { define } from '../registration.js?v=asset-eada5a68f303';
import { IcFloatingToolbar } from '../navigation-command/floating-toolbar.js?v=asset-96c03b01fe0c';

export class IcSmartNodeToolbar extends IcFloatingToolbar {
  connectedCallback() {
    this.classList.add('smart-node-floating-menu');
    this.dataset.smartToolbarMenu = '1';
    if (!this.hasAttribute('overflow')) this.setAttribute('overflow', 'scroll');
    super.connectedCallback();
  }
}

define('ic-smart-node-toolbar', IcSmartNodeToolbar);
