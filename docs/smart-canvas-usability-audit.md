# 全画布易用性盘点与优化清单

LAZ-252 · LAZ-242 子任务 8 · 2026-12-12

从第一次打开 Reroll 开始走一遍。选项目并新建画布，从空白处加提示词和图片节点，连线后运行生成。打开结果做一次裁剪或画笔编辑，再选多个节点排布、编组或放进分区。最后用一条失败记录找到出错节点，确认能够回到原来的工作位置。

## P0 本轮已修

| 场景 | 问题及原因 | 入口或代码 | 界面现在如何引导 |
| --- | --- | --- | --- |
| 空白画布 | 刚进来只有工具图标，容易先去试指针或抓手。新建入口靠发现双击或右键 | [`#smartCanvasDock` 和 `#createMenu`](../static/smart-canvas.html) | 左栏和底栏都把主色 `+` 放在第一位，悬停显示「新建节点」。指针和抓手保留淡色选态。`+` 邻近弹出已有菜单，从画布视口中心创建 |
| 第一个节点 | 用户需要先知道菜单或拖放手势，才能结束空白状态 | [`#smartCanvasEmptyActions`](../static/smart-canvas.html)、[`render` 和 `createNodeFromMenu`](../static/js/smart-canvas.js) | 在画布中央提供上传图片、新建提示词、新建生成三个动作。第一个节点出现即收起，画布清空后恢复。提示词保留 `@` 引用提示 |
| 连线与导航 | 设置里标了 `⌘/`，按键却打不开面板。帮助把普通滚轮写成缩放，Mac 的 Command 拖拽也没有识别 | [`#smartShortcutDialog`](../static/smart-canvas.html)、[`canvas-interaction.js`](../static/js/smart-canvas/canvas-interaction.js) | `⌘/`、`Ctrl+/` 都打开快捷键面板。普通滚轮平移，带 Command 或 Ctrl 缩放和拖拽连线。面板显示复制副本、复制为图片、复制节点引用和 Shift 划线断开 |
| 多选 | 只能逐个加选或框选，Shift 点回已选节点也移不出选区 | [`selectSmartCanvasNodes`](../static/js/smart-canvas.js)、[`viewport-selection.js`](../static/js/smart-canvas/viewport-selection.js) | `⌘A` 或 `Ctrl+A` 全选画布上的节点，编组作为整体入选。Shift 点击切换单个节点的选态。输入、弹窗和拖动继续使用各自现有行为 |
| Image Studio | 切换模式会立即清除画笔、遮罩或裁剪草稿 | [`requestImageEditMode`](../static/js/smart-canvas/image-studio.js)、[`#imageEditModeToolbar`](../static/smart-canvas.html) | 只有草稿将被舍弃时，才在点选的模式旁提示「继续编辑」或「舍弃」。继续编辑会回到当前工作，保留画面和选态 |
| 报错与恢复 | 一条失败会压住后续复制和撤销反馈，日志又缺少回到画布的路径 | [`showGenerationFailureAlert`、`toast`](../static/js/smart-canvas.js)、[`generation-log-modal.js`](../static/js/smart-canvas/generation-log-modal.js) | 失败提醒和短消息各自显示。日志提供「定位节点」，点击后选中对应节点并移到视口中央。节点已移除时就地说明，仍可复制诊断 |

## P1 高价值下一批

| 场景 | 问题及原因 | 入口或代码 | 让界面自己说话 |
| --- | --- | --- | --- |
| 画布列表入口 | 创建画布后列表会刷新，但还需要自己在卡片中找刚创建的画布 | [`#newCanvasBtn`、`#createCanvasDialog`](../static/canvas-list.html)、[`createCanvasFromList`](../static/js/canvas-list.js) | 创建完成后滚动并聚焦新卡片，让 Enter 直接打开。当前项目和空结果里的「清除筛选」各自留在原处 |
| 新建与连线 | 「新建生成」和普通图片节点看起来接近。添加输入也分散在端口、Quick Add 和 Composer，新手难判断端口能接什么 | [`referenceGenerationTargetHtml`、`createReferencedNodeFromMenu`](../static/js/smart-canvas.js)、[`connection-layer.js`](../static/js/smart-canvas/connection-layer.js) | 连线拖近有效目标时标出输入位置和类型。连接成功后让同一输入缩略图出现在 Composer，不依赖快捷键说明 |
| 生成 | 点不到生成按钮时，需要在提示词、模型、引用和同步状态之间逐处检查 | [`#runBtn`](../static/smart-canvas.html)、[`smartNodeGenerationEligibility`、`syncRunButtonState`](../static/js/smart-canvas.js) | 在真实阻塞处就地给一个可执行动作，如聚焦提示词、打开模型选择或显示同步状态。已有可编辑内容留在原位 |
| Image Studio | 模式切换有了保护，关闭或切到另一张图片仍可能遇到草稿去留问题。原图加载失败时，继续编辑需要先找原因 | [`navigatePreviewImage`、`closeImageEditor`、`syncImageStudioSourceState`](../static/js/smart-canvas/image-studio.js) | 让关闭和换图复用草稿提示。原图失败时在预览旁给「重试原图」，恢复可编辑后再显示可用的应用按钮 |
| 多选排布、编组与分区 | 多选能排布，不过「编组」和「分区」的后果要做过一次才看得出，缩小视图时更难 | [`arrangeSelectedSmartNodes`](../static/js/smart-canvas.js)、[`selection-arrangement.js`](../static/js/smart-canvas/selection-arrangement.js)、[`smart-container.js`](../static/js/smart-canvas/smart-container.js) | 排布前预览实际位置。编组显示为整张卡，分区显示为包围现有节点的边界，解散后保留内部节点 |
| 报错与恢复 | 日志能回节点，但用户仍要自己判断应该等待、改输入、换连接还是重试 | [`generation-failure-feedback.js`](../static/js/smart-canvas/generation-failure-feedback.js)、[`generation-recovery.js`](../static/js/smart-canvas/generation-recovery.js) | 给每种可判断的失败一个合适的下一步，例如「检查模型设置」或「查询结果」。查询原任务与再次发起任务分别标清 |

## P2 长期打磨

| 场景 | 问题及原因 | 入口或代码 | 让界面自己说话 |
| --- | --- | --- | --- |
| 列表回访与素材复用 | 列表搜索面向画布记录。只记得一段提示词或一张旧图时，很难知道在哪个项目或画布 | [`#canvasSearch`](../static/canvas-list.html)、[`node-reference.js`](../static/js/smart-canvas/node-reference.js) | 检索结果带素材预览、项目和画布名，点结果回到原节点。跨画布语料检索由 LAZ-251 负责 |
| 中大型画布的定位和连线 | 画布内容多时，即使能点到节点，也难从缩略状态看出上游、下游与当前位置 | [`#minimap`](../static/smart-canvas.html)、[`viewport-selection.js`](../static/js/smart-canvas/viewport-selection.js)、[`connection-layer.js`](../static/js/smart-canvas/connection-layer.js) | 小地图跟随当前节点，选中时突出相关连线。新节点与生成结果的落点、锚点规则交给 LAZ-246 |
| 成组编辑与批次 | Smart Group、分区和 Batch Run 邻近出现，容易把空间组织和执行范围混在一起 | [`#createMenu`](../static/smart-canvas.html)、[`smart-container.js`](../static/js/smart-canvas/smart-container.js)、[`generation-cascade.js`](../static/js/smart-canvas/generation-cascade.js) | 在运行前以节点高亮标出这次会执行的范围。批次的输入、分界和产出由 LAZ-253 定义 |
| 报错后找帮助 | 查看生成日志能提供诊断。产品意见、复现和支持回访需要自己的入口 | [`#smartLogModal`](../static/smart-canvas.html)、[`generation-log-modal.js`](../static/js/smart-canvas/generation-log-modal.js) | 日志保留定位与诊断动作。问题反馈弹窗和按钮由 LAZ-247 负责 |

LAZ-252 在日志里移动视口并选中已有节点。LAZ-246 处理 `node-placement.js` 和 `generation-output.js` 的锚点落位。NanoBanana 3 和局部重绘模型协议归 LAZ-249。

用 `node --test tests/smart_canvas_usability_browser_smoke.cjs` 可复跑首批交互，使用实际 Smart Canvas 页面和模拟数据。
