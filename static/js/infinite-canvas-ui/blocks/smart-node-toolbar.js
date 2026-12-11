import { ensureBlockStyles } from './styles.js?v=asset-f0ef5972c298';
ensureBlockStyles();
import { define } from '../registration.js?v=asset-682b51a34dce';
import { IcFloatingToolbar } from '../navigation-command/floating-toolbar.js?v=asset-b9ccae901dc2';

export class IcSmartNodeToolbar extends IcFloatingToolbar {
  connectedCallback() {
    this.classList.add('smart-node-floating-menu');
    this.dataset.smartToolbarMenu = '1';
    if (!this.hasAttribute('overflow')) this.setAttribute('overflow', 'scroll');
    super.connectedCallback();
  }
}

define('ic-smart-node-toolbar', IcSmartNodeToolbar);
