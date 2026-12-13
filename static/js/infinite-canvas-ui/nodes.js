export { IcCanvasNode } from './nodes/node.js?v=asset-f7cb6ba0bc3c';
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
} from './nodes/shared.js?v=asset-99ba4dfea0d8';

import { CANVAS_NODE_KINDS, renderCanvasNodeMarkup, renderReadOnlyPromptNodeBodyMarkup } from './nodes/shared.js?v=asset-99ba4dfea0d8';
globalThis.InfiniteCanvasUiNodeComponents = Object.freeze({
  kinds: CANVAS_NODE_KINDS, render: renderCanvasNodeMarkup, renderReadOnlyPromptBody: renderReadOnlyPromptNodeBodyMarkup,
});
