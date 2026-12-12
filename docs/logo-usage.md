# Reroll 产品内 Logo 使用清单

产品已切换至 **08B 图形 + 02「双环连写」字标**，眼睛是动效主角，通过纯矢量参数化贝塞尔眼睑（沿 `19°` 眼轴形变，无矩形切割）驱动两支产品动效：

| 动效角色 | 方案与实现 | 用法 |
| --- | --- | --- |
| 首次入场动画 | **E3 · 纸角掀开 · 双环眨眼互动**（[brand-motion.js](../static/js/infinite-canvas-ui/brand-motion.js) · [studio-entry-motion.js](../static/js/studio-entry-motion.js)） | 2.55 秒，播放一次。从右下折角掀开亮相，左右张望并引出 `Reroll` 手写体，双 `ll` 短暂回望并与纸片微笑弯月互眨，停在精确 `1000×244` 组合标并顺滑停靠至左上角侧栏；若路由未就绪则无缝衔接 L5 循环等待 |
| 通用加载动画 | **L5 · 好奇探查 · Curious Radar**（[brand-motion.js](../static/js/infinite-canvas-ui/brand-motion.js) · [brand-loader.js](../static/js/infinite-canvas-ui/feedback-progress/brand-loader.js)） | 2.4 秒无缝循环，通过 `<ic-loading loading-animation="brand">` 在全部加载场景复用。眼珠先导快切四向探查、纸片微歪跟随、末尾异步双眨眼回到静止态 |

两支动画均为纯矢量内联 SVG：浅色模式采用单墨剪影与透明镂空眼白，深色模式采用 **D2 专属双层极性**（深色纸片 + 亮白外轮廓 + 实白眼白 + 深黑眼珠 + 亮白折角），避免直接反白导致眼白变黑、眼珠发白；静态图同步配套 [logo-dark.svg](../static/images/brand/logo-dark.svg)、[wordmark-dark.svg](../static/images/brand/wordmark-dark.svg) 与 [logo-dark.png](../static/images/brand/logo-dark.png)。系统开启“减少动态效果”或 `[data-ui-motion="reduced"]` 时显示对应主题的静态标志。

## 什么时候会动

工作台首次入场运行 E3 独立时间线；所有全页/区域品牌加载统一复用 `<ic-loading loading-animation="brand">`（L5）。

| 用户场景 | 表现 | 何时结束 | 入口 |
| --- | --- | --- | --- |
| 第一次进入工作台 | 会话就绪后从 0 秒播放 E3：折角掀开、字标写就、双环互眨，随后精确停靠到左上角 112 px 组合标；窄屏居中收尾 | 正常约 3.5 秒。刷新或浏览器已记住播放记录时跳过 | [工作台](../static/index.html#L50) · [入场时间线](../static/js/studio-entry-motion.js) |
| 首次入场时工作台还没准备好 | 2.55 秒后保持字标静止，旁边的 08B 图形无缝切入 L5 循环并渐显提示文案 | 工作台就绪后等到 L5 回到静止节拍再停靠收尾 | [等待分支](../static/js/studio-entry-motion.js) · [显示条件](../static/css/studio-entry-motion.css#L20) |
| 登录页检查登录状态 | 居中 40 px L5 品牌加载和状态文字 | 未登录显示表单，已登录跳转；校验失败显示重试 | [登录页](../static/login.html#L16) · [会话检查](../static/js/account-session.js#L67) |
| 打开或刷新工作台 | 同一套会话检查 L5 加载，跳过首次入场时仍会出现 | 用户及必要组件就绪，或转到登录、重试 | [工作台](../static/index.html#L38) |
| 新开或恢复智能画布 | 画布中央显示 L5 加载和状态文字，有节点轮廓时后方保留骨架 | 内容就绪或转入错误页 | [画布](../static/smart-canvas.html#L67) · [阶段](../static/js/smart-canvas/canvas-opening.js#L277) · [显示条件](../static/css/smart-canvas.css#L9) |
| 访客打开分享链接 | 只读画布中央浮层播放 L5，左上角保留静态 08B 图标和画布名 | 分享内容载入完成或链接错误 | [分享页](../static/share.html#L18) · [读取结果](../static/js/canvas-share.js#L720) |
| 服务启动、等待安全重启、维护、正在重启 | 启动时居中 L5；其他状态在标题区域显示隐藏内置文案的 L5，失败/恢复页使用静态图标 | 服务状态变更后刷新或进入产品 | [运行状态模板](../backend/infinite_canvas/app.py#L203) · [状态检查](../backend/infinite_canvas/app.py#L276) |
| 图片切换至 360° 全景 | 模板内置 L5 加载组件，首帧就绪后隐藏 | 全景首帧替换原图或失败提示 | [全景容器](../static/smart-canvas.html#L563) · [切换](../static/js/smart-canvas/image-studio.js#L1031) |

## 哪些位置常驻

尺寸按默认缩放的 CSS 像素记录。

| 位置 | 当前用法 |
| --- | --- |
| [工作台左上角](../static/index.html#L60) | 展开显示 112 px [wordmark.svg](../static/images/brand/wordmark.svg)（`1000×244`），收起显示 28 px [logo.svg](../static/images/brand/logo.svg)（`512×512`）。深色模式自动反色 |
| [登录与注册](../static/login.html#L31)、[首次设置](../static/setup.html#L17) | 48 px [logo.png](../static/images/brand/logo.png) 配页面文字 Reroll |
| [分享页顶栏](../static/css/canvas-share.css#L9) | 桌面 32 px，窄屏 24 px 静态图标配画布标题 |
| [启动失败与工作区恢复](../backend/infinite_canvas/app.py#L296)、[搬家进度](../backend/infinite_canvas/app.py#L510) | 失败与恢复页用 24 px，搬家详情用 48 px |
| 浏览器标签页 | [favicon.png](../static/images/brand/favicon.png)（128×128 透明底 08B 图形） |
| 脚本加载前或减少动态效果 | 全页加载以 [SVG 遮罩](../static/css/page-loading.css#L28) 1:1 占位，减少动态效果时通用加载停留静止 08B，首次入场显示静态 [wordmark.svg](../static/css/studio-entry-motion.css#L58) |
