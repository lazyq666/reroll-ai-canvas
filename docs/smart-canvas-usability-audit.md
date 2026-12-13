# 全画布易用性盘点与优化清单

LAZ-252 · LAZ-242 子任务 8 · 2026-12-12

从第一次打开 Reroll 开始走一遍。选项目并新建画布，从空白处加提示词和图片节点。连线后选择生成节点，再运行生成。打开结果做一次裁剪或画笔编辑，再选多个节点排布、编组或放进分区。最后用一条失败记录找到出错节点，确认能够回到原来的工作位置。

## P0 本轮已修

| 场景 | 问题及原因 | 入口或代码 | 界面现在如何引导 |
| --- | --- | --- | --- |
| 空白画布 | 刚进来只有工具图标，容易先去试指针或抓手。新建入口靠发现双击或右键 | [`#smartCanvasDock` 和 `#createMenu`](../static/smart-canvas.html) | 左栏和底栏都把正圆主色背景的 `+` 放在第一位，悬停显示「新建节点」。指针和抓手保留淡色选态。`+` 邻近弹出已有菜单，从画布视口中心创建 |
| 第一个节点 | 用户需要先知道菜单或拖放手势，才能结束空白状态 | [`#smartCanvasEmptyActions`](../static/smart-canvas.html)、[`render` 和 `createNodeFromMenu`](../static/js/smart-canvas.js) | 中央只显示「上传图片」「提示词」「生成」三个图标按钮。第一个节点出现后收起，画布清空后恢复。生成节点保留中性色图标和「生成」，选中即可编辑提示词，通过 `@` 添加引用 |
| 连线与导航 | 设置里标了 `⌘/`，按键却打不开面板。帮助把普通滚轮写成缩放，Mac 的 Command 拖拽也没有识别 | [`#smartShortcutDialog`](../static/smart-canvas.html)、[`canvas-interaction.js`](../static/js/smart-canvas/canvas-interaction.js) | `⌘/`、`Ctrl+/` 都打开快捷键面板。普通滚轮平移，带 Command 或 Ctrl 缩放和拖拽连线。面板显示复制副本、复制为图片、复制节点引用和 Shift 划线断开 |
| 多选 | 只能逐个加选或框选，Shift 点回已选节点也移不出选区 | [`selectSmartCanvasNodes`](../static/js/smart-canvas.js)、[`viewport-selection.js`](../static/js/smart-canvas/viewport-selection.js) | `⌘A` 或 `Ctrl+A` 全选画布上的节点，编组作为整体入选。Shift 点击切换单个节点的选态。输入、弹窗和拖动继续使用各自现有行为 |
| Image Studio | 切换模式会立即清除画笔、遮罩或裁剪草稿 | [`requestImageEditMode`](../static/js/smart-canvas/image-studio.js)、[`#imageEditModeToolbar`](../static/smart-canvas.html) | 有草稿才提示「修改未保存」。「继续编辑」保留画面和选态，「舍弃修改」才执行原操作 |
| 报错与恢复 | 一条失败会压住后续复制和撤销反馈，日志又缺少回到画布的路径 | [`showGenerationFailureAlert`、`toast`](../static/js/smart-canvas.js)、[`generation-log-modal.js`](../static/js/smart-canvas/generation-log-modal.js) | 失败提醒和短消息各自显示。日志提供「定位节点」，点击后选中对应节点并移到视口中央。节点已移除时就地说明，仍可复制诊断 |

## P1 已实现

| 场景 | 问题及原因 | 入口或代码 | 界面现在如何引导 |
| --- | --- | --- | --- |
| 连线 | 拖线时看不出目标会收到什么 | [`smartPortConnection`](../static/js/smart-canvas.js)、[`connection-layer.js`](../static/js/smart-canvas/connection-layer.js) | 拖近有效目标时高亮端口，以「参考图」「提示词」等短标签标出输入。标签贴近端口，并收在视口边缘。接通后保留当前选区，选择目标可查看接入的引用 |
| 生成 | 点不到生成按钮时，需要在提示词、模型、引用和同步状态之间逐处检查 | [`#runBtn`、`#smartRunResolution`](../static/smart-canvas.html)、[`smartNodeGenerationEligibility`、`syncRunButtonState`](../static/js/smart-canvas.js) | 参数和运行操作同处 Composer 底行。按钮旁显示「填提示词」「选模型」「模型设置」「重连」等当前动作。修复过程保留输入 |
| Image Studio | 关闭或换图也会舍弃草稿。原图加载失败时应用不可用，缺少恢复入口 | [`navigatePreviewImage`、`closeImageEditor`、`loadImageStudioOriginal`](../static/js/smart-canvas/image-studio.js) | 切模式、关闭和换图共用草稿提示。原图失败时在预览旁显示「加载失败」和「重试原图」，收到当前图片的原图后才可应用。窄屏模式栏用图标让出关闭按钮的位置，裁剪比例换行并保留全部选项 |
| 多选排布、编组与分区 | 「编组」和「分区」的效果需要试过才知道，缩小视图时更难区分 | [`planSmartSelectionArrangement`、`showSmartSelectionPreview`](../static/js/smart-canvas.js)、[`smart-container.js`](../static/js/smart-canvas/smart-container.js) | 多选浮动工具栏直接显示图标和文字。悬停或用键盘聚焦可看预览。排布显示虚线落点，编组显示紧凑卡片，分区显示围住选区的边框。点击才提交，解散后保留节点 |
| 报错与恢复 | 日志能回节点，但下一步常需要从技术信息里找 | [`generation-failure-feedback.js`](../static/js/smart-canvas/generation-failure-feedback.js)、[`generation-log-modal.js`](../static/js/smart-canvas/generation-log-modal.js) | 节点显示已知原因，日志突出「模型设置」「API 设置」「查原任务」等动作，技术诊断可展开或复制。节点的「查原任务」和「重新生成」分开。窄屏日志列表和详情分别滚动，底部动作可直接点到 |

## P2 长期打磨

| 场景 | 问题及原因 | 入口或代码 | 让界面自己说话 |
| --- | --- | --- | --- |
| 列表回访与素材复用 | 列表搜索面向画布记录。只记得一段提示词或一张旧图时，很难知道在哪个项目或画布 | [`#canvasSearch`](../static/canvas-list.html)、[`node-reference.js`](../static/js/smart-canvas/node-reference.js) | 检索结果带素材预览、项目和画布名，点结果回到原节点。跨画布语料检索由 LAZ-251 负责 |
| 中大型画布的定位和连线 | 画布内容多时，即使能点到节点，也难从缩略状态看出上游、下游与当前位置 | [`#minimap`](../static/smart-canvas.html)、[`viewport-selection.js`](../static/js/smart-canvas/viewport-selection.js)、[`connection-layer.js`](../static/js/smart-canvas/connection-layer.js) | 小地图跟随当前节点，选中时突出相关连线。新节点与生成结果的落点、锚点规则交给 LAZ-246 |
| 成组编辑与批次 | Smart Group、分区和 Batch Run 邻近出现，容易把空间组织和执行范围混在一起 | [`#createMenu`](../static/smart-canvas.html)、[`smart-container.js`](../static/js/smart-canvas/smart-container.js)、[`generation-cascade.js`](../static/js/smart-canvas/generation-cascade.js) | 在运行前以节点高亮标出这次会执行的范围。批次的输入、分界和产出由 LAZ-253 定义 |
| 报错后找帮助 | 查看生成日志能提供诊断。产品意见、复现和支持回访需要自己的入口 | [`#smartLogModal`](../static/smart-canvas.html)、[`generation-log-modal.js`](../static/js/smart-canvas/generation-log-modal.js) | 日志保留定位与诊断动作。问题反馈弹窗和按钮由 LAZ-247 负责 |

LAZ-252 在日志里移动视口并选中已有节点。LAZ-246 处理 `node-placement.js` 和 `generation-output.js` 的锚点落位。NanoBanana 3 和局部重绘模型协议归 LAZ-249。

## 验收步骤

在仓库根目录运行 `E2E_PORT=8842 .venv/bin/python tests/e2e/e2e_live_app.py`，将 `.venv/bin/python` 替换为已安装项目依赖的 Python 3.12 也可。Chrome 打开 [本地体验实例](http://127.0.0.1:8842/login)，登录 `e2e_admin` / `RerollE2E!2026`。实例使用一次性工作区和本地模拟模型，准备一张用于上传的 PNG 即可。端口可通过 `E2E_PORT` 更换，退出服务会清理本次体验数据。

### P0

- [ ] 在工作台选一个项目并新建画布 → 页面留在项目列表，新卡片出现。点击新卡片打开画布。
- [ ] 打开空白画布，将工具栏分别切到左侧和底部 → `+` 都在第一位，背景呈正圆，加号居中。悬停出现「新建节点」，点击就近展开新建菜单。指针和抓手保留淡色选态。
- [ ] 在空白画布分别点「上传图片」「提示词」「生成」 → 对应节点出现后中央动作消失。删除最后一个节点或撤销创建 → 中央动作恢复。
- [ ] 用 `+` 新建生成节点 → 显示中性色图标和「生成」。选中后 Composer 出现，输入框提示「提示词 · @ 引用」。
- [ ] 焦点在空白处，按 `⌘/` 或 `Ctrl+/` → 打开快捷键，`Esc` 关闭。普通滚轮平移，按住 `⌘` 或 `Ctrl` 滚动缩放。
- [ ] 选中节点按 `⌘/Ctrl+D` → 出现副本。选中图片按 `⌘/Ctrl+Shift+C` → 剪贴板收到图像。选中节点按 `⌘/Ctrl+L` → 剪贴板收到包含节点标识的 Reroll 引用。
- [ ] 按住 `⌘` 或 `Ctrl` 从节点拖到另一节点，再把批量运行拖到已有线段 → 先接通节点，再插入批量运行。按住 `Shift` 从两侧划过线段 → 该线断开。
- [ ] 画布上有两个以上节点时按 `⌘/Ctrl+A` → 选中画布节点，编组作为整体。再 `Shift` 点击同一节点 → 先移出选区，再点可加回。编辑文字、打开弹窗或拖动时按 `⌘/Ctrl+A` → 不改变画布选区。
- [ ] 双击图片，分别画一笔、缩小裁剪框、涂一块蒙版，再切换到预览 → 只显示「修改未保存」和两个动作。「继续编辑」保留原工具与编辑内容，「舍弃修改」切换工具并清空草稿。
- [ ] 保留一条生成失败提醒，在画布复制节点或执行无法撤销的操作 → 短消息出现并自行消失，失败提醒仍在。悬停失败详情可继续打开生成日志。
- [ ] 打开生成日志，点「定位节点」 → 日志关闭，原节点移到视口中央并选中。删除该节点再打开同一条日志 → 显示节点已移除，仍可复制诊断。

### P1

- [ ] 上传一张图片并建一条提示词，分别从两者的输出口拖向生成节点 → 高亮实际输入口并显示「参考图」或「提示词」。目标靠近窗口边缘时标签仍可读。松手后出现连线，当前选区保持。手动选中目标可查看引用。目标原本已选中时，Composer 会随连线更新引用。
- [ ] 选中生成节点，清空输入 → Run 旁出现「填提示词」，点后光标进入输入框。先填写一段，再使用已失效的模型 → 选择器标出不可用，点「选模型」就地展开可用项，画布位置保持。列表为空时「模型设置」打开设置。已有提示词保留，修复按钮不会提交任务。
- [ ] 在同步明确失败而且有未提交提示词时，点 Run 旁「重连」 → 重新建立连接，提示词保留，页面不自动运行生成。
- [ ] 双击一张有同组其他图片的图片，在画笔、裁剪或蒙版中修改，再按 `Esc`、点关闭按钮或点下一张 → 均出现草稿提示。「继续编辑」保持当前图片和草稿，「舍弃修改」才关闭或换图。
- [ ] 复现原图失败，打开 Image Studio 后点「重试原图」 → 错误提示消失，在原图加载前无法应用修改。加载成功后可应用。重试还在等待时换图 → 迟到的原图响应不会替换当前图片。
- [ ] 多选两个节点 → 浮动工具栏直接显示「宫格」「水平」「垂直」「树状」「创建编组」「创建分区」等文字。悬停或用 Tab 聚焦排布按钮 → 显示对应落点的虚线，移开即消失，节点位置保持原样。点选排布 → 节点移动到预览位置。
- [ ] 多选后依次预览并创建编组与分区 → 编组是紧凑卡片集，分区描边包围现有节点。选择编组或分区后点「解散编组」或「移除分区」 → 外层消失，原节点仍在画布上。
- [ ] 打开模型未找到或凭据错误的失败节点及日志 → 分别显示「模型设置」或「API 设置」，点后打开对应页。节点已删除时仍能去设置、展开技术详情和复制诊断。
- [ ] 打开可恢复任务 → 节点显示「查原任务」，有可用运行快照时单独显示「重新生成」。在日志中选中对应的失败记录，点击「查原任务」 → 只查询那次任务。选中该节点过往无关记录 → 没有指向当前任务的查询按钮。
- [ ] 在工作台切换中文与 English，分别用桌面和 375 px 视口查看空白动作、Dock 菜单、Composer、单选与多选工具栏、快捷键面板 → 菜单与控制条留在视口。Composer 底行左侧为参数，右侧为运行区。多选按钮的文字在窄屏仍可读。
- [ ] 在两种语言的 375 px 视口打开 Image Studio，再打开失败日志 → 模式栏与关闭按钮各有空间，裁剪比例和应用可触达。日志的恢复、定位、复制动作始终在底部。打开 Chrome 控制台检查脚本错误。`12fde05` 基线已有裁剪后的 Web Awesome 样式文件缺失提示。

### 难复现的状态

在已运行 `npm ci` 的仓库根目录执行 `node --test tests/smart_canvas_usability_browser_smoke.cjs`。设置 `SMART_CANVAS_BROWSER` 可指定本机 Chrome。设置 `SMART_CANVAS_USABILITY_SCREENSHOTS` 可将视图和页面、控制台诊断写入指定目录。下面可用 `--test-name-pattern` 单独复现，测试会打开实际页面、模拟对应的错误并检查界面结果。

| 状态 | `--test-name-pattern` |
| --- | --- |
| 缺提示词、模型失效、无可用模型、同步中断 | `'A blocked Run'` |
| 连线保留选区、正常更新引用、多选按钮文字与预览 | `'Dragging a wire|Arrangement previews'` |
| 草稿切模式、关闭和换图 | `'Image Studio preserves|Image Studio protects'` |
| 原图 503 与迟到响应 | `'Retry original unlocks|retries a failed original'` |
| 失败提醒与短消息、定位失效节点 | `'Copy and undo feedback|Generation logs locate'` |
| 模型与凭据报错、可恢复与历史任务 | `'failed node and its log|Recoverable results'` |
| 中英文 375 px 视口的端口、Composer、工具栏、日志与编辑保护 | `'375px'` |
