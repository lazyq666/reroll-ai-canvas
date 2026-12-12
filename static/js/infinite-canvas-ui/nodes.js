export { IcCanvasNode } from './nodes/node.js?v=asset-e53d74e8883a';
export { IcCanvasMultiSelection } from './nodes/multi-selection.js?v=asset-df17c5e9aae2';
export { IcPromptNodeFocusSurface } from './nodes/prompt-focus-surface.js?v=asset-8973b2096e95';
export {
  CANVAS_FRAME_DEFAULT_COLOR,
  CANVAS_NODE_KINDS,
  CANVAS_NODE_STATES,
  canvasNodeClasses,
  canvasNodeStateTokens,
  escapeCanvasNodeAttribute,
  isCanvasNodeKind,
  renderCanvasNodeMarkup,
  renderReadOnlyPromptNodeBodyMarkup,
} from './nodes/shared.js?v=asset-9cead60a8e18';

import { CANVAS_NODE_KINDS, renderCanvasNodeMarkup, renderReadOnlyPromptNodeBodyMarkup } from './nodes/shared.js?v=asset-9cead60a8e18';
globalThis.InfiniteCanvasUiNodeComponents = Object.freeze({
  kinds: CANVAS_NODE_KINDS, render: renderCanvasNodeMarkup, renderReadOnlyPromptBody: renderReadOnlyPromptNodeBodyMarkup,
});
