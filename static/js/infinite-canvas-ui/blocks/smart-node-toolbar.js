import { ensureBlockStyles } from './styles.js?v=asset-f0ef5972c298';
ensureBlockStyles();
import { define } from '../registration.js?v=asset-8c35a8eca837';
import { IcFloatingToolbar } from '../navigation-command/floating-toolbar.js?v=asset-270e83ef2fbc';

export class IcSmartNodeToolbar extends IcFloatingToolbar {
  connectedCallback() {
    this.classList.add('smart-node-floating-menu');
    this.dataset.smartToolbarMenu = '1';
    if (!this.hasAttribute('overflow')) this.setAttribute('overflow', 'scroll');
    super.connectedCallback();
  }
}

define('ic-smart-node-toolbar', IcSmartNodeToolbar);
