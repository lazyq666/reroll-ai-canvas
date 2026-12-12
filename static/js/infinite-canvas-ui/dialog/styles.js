import { i as css } from '../../../vendor/webawesome/3.10.0/package/dist-cdn/chunks/chunk.TLFIX76K.js';

const DIALOG_STYLE_MARKER = 'ic-dialog-v3';


export function ensureDialogStyles() {
  if (document.querySelector(`style[data-ic-dialog-styles="${DIALOG_STYLE_MARKER}"]`)) return;

  const stylesheet = document.createElement('style');
  stylesheet.dataset.icDialogStyles = DIALOG_STYLE_MARKER;
  stylesheet.textContent = `
ic-dialog[immersive] {
      zoom: 1;
    }



  `;
  document.head.append(stylesheet);
}

// One shared stylesheet, adopted by each owner; public parts remain available.
export const DIALOG_STYLES = css`
:host([content="panel"]) [part~="body"] { min-height:0; padding:0; overflow:hidden; }
:host([close-button-hidden]) [part~="close-button"] { display:none; }

:host(ic-dialog) [part~="dialog"],
:host(ic-confirmation-dialog) [part~="dialog"] {
      inline-size: min(calc(100dvw - (2 * var(--ui-space-4))), var(--ui-dialog-size-medium));
      max-block-size: calc(100dvh - (2 * var(--ui-space-4)));
      color: var(--ui-color-text-primary);
      background-color: var(--ui-color-surface);
      border: var(--ui-border-width-thin) solid var(--ui-color-border-secondary);
      border-radius: var(--ui-radius-m);
      box-shadow: var(--ui-shadow-modal);
    }

:host(ic-dialog[size="small"]) [part~="dialog"],
:host(ic-confirmation-dialog) [part~="dialog"] {
      inline-size: min(calc(100dvw - (2 * var(--ui-space-4))), var(--ui-dialog-size-small));
    }

:host(ic-dialog[size="small"][variant="compact"]) [part~="dialog"] {
      inline-size: min(calc(100dvw - (2 * var(--ui-space-4))), var(--ic-dialog-compact-inline-size, 32rem));
    }

:host(ic-dialog[variant="compact"]) [part~="header"] {
      padding: var(--ui-space-6) var(--ui-space-6) var(--ui-space-4);
    }

:host(ic-dialog[variant="compact"]) [part~="body"] {
      min-block-size: 0;
      padding: 0 var(--ui-space-6) var(--ui-space-6);
    }

:host(ic-dialog[variant="compact"]:has(> [slot="footer"])) [part~="body"] {
      padding-block-end: 0;
    }

:host(ic-dialog[variant="compact"]) [part~="footer"] {
      padding: var(--ui-space-4) var(--ui-space-6) var(--ui-space-6);
      border-block-start: 0;
    }

:host(ic-dialog[size="large"]) [part~="dialog"] {
      inline-size: min(calc(100dvw - (2 * var(--ui-space-4))), var(--ic-dialog-inline-size, var(--ui-dialog-size-large)));
      block-size: var(--ic-dialog-block-size, var(--ui-dialog-block-size-large));
      max-inline-size: none;
      max-block-size: none;
    }

:host(ic-dialog[size="x-large"]) [part~="dialog"] {
      inline-size: var(--ui-dialog-size-x-large);
      block-size: var(--ui-dialog-block-size-x-large);
      max-inline-size: none;
      max-block-size: none;
    }

:host(ic-dialog[immersive]) [part~="dialog"] {
      inset: 0;
      inline-size: 100dvw;
      block-size: 100dvh;
      max-inline-size: none;
      max-block-size: none;
      margin: 0;
    }

:host(ic-dialog) [part~="body"],
:host(ic-confirmation-dialog) [part~="body"] {
      overflow: auto;
      overscroll-behavior: contain;
    }

:host(ic-dialog[without-visible-header]) [part~="header"] {
      position: absolute;
      inline-size: 1px;
      block-size: 1px;
      overflow: hidden;
      clip-path: inset(50%);
    }

:host(ic-dialog) [part~="footer"],
:host(ic-confirmation-dialog) [part~="footer"] {
      justify-content: flex-end;
      flex-wrap: wrap;
      gap: var(--ui-space-2);
    }
`;
