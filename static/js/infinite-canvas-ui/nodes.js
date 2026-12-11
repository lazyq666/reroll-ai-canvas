export { IcCanvasNode } from './nodes/node.js?v=asset-88502e1b10e3';
export { IcCanvasMultiSelection } from './nodes/multi-selection.js?v=asset-0bd1de7ffd51';
export { IcPromptNodeFocusSurface } from './nodes/prompt-focus-surface.js?v=asset-c4da5c66205f';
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
