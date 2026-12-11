export { IcCanvasNode } from './nodes/node.js?v=asset-78563b43643c';
export { IcCanvasMultiSelection } from './nodes/multi-selection.js?v=asset-32fe9a516f7f';
export { IcPromptNodeFocusSurface } from './nodes/prompt-focus-surface.js?v=asset-938bfc1bb58b';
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
