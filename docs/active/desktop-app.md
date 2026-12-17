# Reroll 桌面版内部分发

Reroll 桌面版内置 Electron 和 Chromium。主机版与成员版共用一个安装包，安装后即可连接画布。

## 安装

- **Mac（Apple 芯片，macOS 14 或以上）** 打开 `Reroll_0.1.0_aarch64.dmg`，把 Reroll 拖到「应用程序」，推出磁盘映像，再从「应用程序」打开。内部包采用本地 ad-hoc 签名，Apple 公证尚未配置。如果系统阻止打开，确认包来自团队后，先尝试打开一次，再到「系统设置 → 隐私与安全性」选择「仍要打开」。[Apple 打开 App 的说明](https://support.apple.com/zh-cn/102445)
- **Windows 10 / 11（x64）** 双击 `*-setup.exe`，选择简体中文或 English，使用默认的当前用户安装方式。团队管理员也可部署同版本的 `.msi`。安装后从「开始」菜单打开 Reroll。

## 首次打开

- **主机版** 由组长在一台常开的电脑上使用。填写组名，选择已有的[本机工作区](local-workspace.md)或创建空工作区。已有管理员可直接登录，新工作区按提示创建首位管理员。若系统询问本地网络权限，在可信的办公网络允许 Reroll 访问。Windows 防火墙提示时选「专用网络」。[Windows 防火墙说明](https://support.microsoft.com/en-us/windows/security/firewall/risks-of-allowing-apps-through-windows-firewall) · [Mac 本地网络权限](https://support.apple.com/guide/mac-help/control-access-to-your-local-network-on-mac-mchla4f49138/mac)
- **成员版** 和主机连到同一个局域网，从列表选组，再登录或注册。新账号由组长审批。列表没有出现目标组时，可以向组长索取局域网地址并手动连接。Reroll 记住所选的组，主机换了地址或端口会重新发现。切换组可从原生 Reroll 菜单进入「桌面设置」。
- 主机版关闭窗口后默认留在托盘。Mac 从菜单栏，Windows 从通知区域，选择「打开 Reroll」「桌面设置」或「退出 Reroll」。退出或切换到成员版会停止本机主机。开机自启默认关闭，可在桌面设置中开启。

## 管理主机服务

主机和成员的工作台都使用整个窗口内容区。管理员在主机电脑上打开左下角菜单，进入「设置 → 保存位置」，可以查看和复制局域网地址，也可以重启主机服务。重启期间组员会短暂断开，服务恢复后桌面成员版会自动重新连接。原生 Reroll 菜单和托盘也提供桌面设置及主机操作。

## 在 Mac 上使用多个 Antigravity CLI 账号

在运行主机的 Mac 上用管理员账号打开「模型供应商 → Antigravity CLI → 连接设置」。已在终端登录的账号标为「本机」。点「添加账号」，在浏览器中用自己的另一个 Google 订阅账号登录。每个新增账号由官方 agy 单独保存登录状态。移除新增账号会删除它在这台 Mac 上的独立会话和历史，保留本机原有登录。

关掉账号右侧的开关可保留登录。Reroll 会记住这台主机上的选择，生图、聊天和自动切换都会跳过停用的账号。全部停用后，Reroll 不会向 Antigravity CLI 发送新任务。已经发出的请求不受影响。

用「设为首选」指定先用哪个账号。关闭首选账号后，列表中第一个启用的账号成为首选。启用「额度用尽时自动切换」后，只有 agy 明确报告额度用尽时，Reroll 才会按列表顺序换账号继续同一项任务。每个账号最多试一次。生图和聊天分开判断，遇到超时、服务繁忙或已有部分图片时不会换账号重复提交。

在 Mac 上，若额外账号已有 agy 保存的私有登录文件，Reroll 会让该账号继续使用此文件。本机账号保留 agy 的默认行为。不要为了生成图片重置系统钥匙串。

Antigravity CLI 普通生图默认等待 300 秒，智能分层默认等待 900 秒。启动服务时可设置 `ANTIGRAVITY_IMAGE_TIMEOUT`，也兼容 `GEMINI_CLI_IMAGE_TIMEOUT`（前者优先，单位为秒，范围 60–1800）。超时后，先检查生成结果和用量，避免重复提交。

## 继承旧账号和模型设置

首次配置主机时选择旧版 Infinite Canvas 使用的同一个工作区。Reroll 会核对旧版状态根目录和其中的安装记录，预览匹配的账号和模型配置。看到「打开已有工作区」和账号数量后，点击确认，再用原账号和密码登录。

- **试装版停在「创建管理员」，还没提交**。从托盘或原生菜单退出试装版，并正常退出仍占用该工作区的旧服务。保留原工作区和应用数据，安装并打开新版。沿用已选工作区，或从「桌面设置」重新选择同一个目录。看到账号预览后确认打开。
- **已创建管理员或已有账号库**。使用现有账号登录。工作区和当前安装的已有账号库均受保护。如需复验导入，使用单独的试验数据目录和已备份的试验工作区。若提示冲突、无法验证，或新版仍要求创建管理员，先停在当前页面核对所选路径和备份。

## 检查更新与升级

桌面端按电脑的本地日期判断当天是否已检查过更新。如果还没检查过，启动 4 秒后会在后台检查 GitHub Releases 上的最新正式版本。之后默认每 12 小时检查一次，当天重启或电脑唤醒时，只有到期才会检查。网络故障或请求受限时，桌面端会等到下次重试时间，跨日重启也一样，不影响局域网使用。

也可以随时从原生 **Reroll 菜单 → 检查更新…**、主机托盘菜单或桌面设置页脚手动检查。

- 发现新版本时，可点击「前往下载」打开 GitHub Release 页面下载新版安装包，或选择「稍后提醒」「跳过此版本」。
- 升级时直接覆盖安装即可，工作区、账号库与桌面配置保存在独立数据目录中，不会丢失。
- 仅更新后端与画布网页功能时，通常只需升级主机端；成员端在主机重启后会自动重连并使用新版画布。桌面壳本身有变更时再同步覆盖安装成员端。

## 构建与下载

在对应平台上使用 Python 3.12、[uv](https://github.com/astral-sh/uv#installation) 和 Node.js 24。Mac 需要 Xcode 命令行工具。Windows 需要 Visual Studio「使用 C++ 的桌面开发」工作负载和可随包分发的 MSVC、OpenMP 运行库。

```sh
npm --prefix desktop ci
python3 scripts/build_desktop.py --profile release --verify
```

Windows 终端用 `python` 调用同一脚本。构建脚本验证随包的 Python，生成对应平台的安装包，通过验证后在 `desktop/dist/artifacts/` 归档最新 Release，并打印产物的绝对路径、字节数和 SHA-256。Mac 产出 `.app`、`.dmg` 和保留权限的 `.app.tar.gz`，Windows 产出 `.exe` 和 `.msi`。复核算法及本地开发命令见[桌面工程说明](../../desktop/README.md)。

GitHub **Actions → Desktop release** 会在 `main` 分支更新 `VERSION` 时自动运行（也可以选择任意分支手动运行）。两台原生运行器分别构建和测试。Windows 会从 EXE 静默安装位置和 MSI 管理解包位置各启动一次包内后端。

- `main` 分支合入/推送新的 `VERSION` 后，无需手动打标签：工作流验证通过后会自动创建 `desktop-v<VERSION>` 标签并发布 **GitHub Release**，附带 macOS `.dmg`/`.app.tar.gz`、Windows `.exe`/`.msi` 与 `SHA256SUMS.txt`，客户端随后即可自动检测到新版本。
- 手动运行分支工作流时，可在运行的 **Artifacts** 下载 `Reroll-macOS-arm64` 或 `Reroll-Windows-x64`（如需手动发布，勾选 `publish_release`）。分发时保留包内的许可文件。[构建工作流](../../.github/workflows/desktop-release.yml) · [第三方许可](../../THIRD_PARTY_NOTICES.md)
