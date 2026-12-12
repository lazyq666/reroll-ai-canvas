import { i as css } from '../../vendor/webawesome/3.10.0/package/dist-cdn/chunks/chunk.TLFIX76K.js';

// A semantic, inherited control context. These private implementation variables
// bridge native composites and the pinned engine; callers use density, not vars.
export const CONTROL_DENSITY_STYLES = css`
  :host([density="compact"]) {
    --ic-control-height: var(--ui-control-height-s);
    --ic-control-font-size: var(--ui-font-size-2);
    --ic-control-inline-padding: var(--ui-space-2);
    --ic-control-gap: var(--ui-space-1);
  }
  :host([density="normal"]) {
    --ic-control-height: var(--ui-density-control-height);
    --ic-control-font-size: var(--ui-density-font-size);
    --ic-control-inline-padding: var(--ui-density-inline-padding);
    --ic-control-gap: var(--ui-density-gap);
  }
`;
