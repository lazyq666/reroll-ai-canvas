# Reroll MCP bridge

For terminal-capable Agents, start with the [Reroll CLI](#reroll-cli). The CLI uses
its installed Skill and can generate with the editor closed. The MCP bridge remains
available for workflows that use live canvas selection, node authoring, or `run_tasks`.

## Manual installation

Install on the computer running your Agent (Python 3.11+):

```sh
python -m pip install ./tools/reroll-mcp
```

For Claude, copy this configuration (use the installed executable's absolute
path when it is not on the client's PATH):

```json
{"mcpServers":{"reroll":{"command":"reroll-mcp","env":{"REROLL_URL":"http://127.0.0.1:3000","REROLL_ALLOWED_DIRS":"[]"}}}}
```

The bridge accepts `REROLL_URL` or `REROLL_TARGET`. To share a signed-in CLI grant on
this machine, set `REROLL_CLIENT_NAME=Reroll CLI` in the MCP environment and use the
same service URL as the CLI. Existing integrations can continue to supply
`REROLL_AGENT_TOKEN` for the explicitly configured URL. Use `REROLL_CREDENTIAL_DIR`
to override the private credential directory in both processes. The browser editor
must remain open for MCP canvas run claims.

`REROLL_ALLOWED_DIRS` is a JSON array of absolute directories; `[]` permits no local
reads. `REROLL_DOWNLOAD_DIR` optionally overrides `~/Downloads/Reroll`. Use the same
`REROLL_URL` as the browser. Restart the MCP process after environment changes.

Only trusted networks should use plain HTTP. The bridge never sends local paths,
never follows server redirects with credentials, and never overwrites downloads.
Connections go directly to `REROLL_URL`; ambient proxy environment variables are not used.
It uses the [official MCP Python SDK v1](https://py.sdk.modelcontextprotocol.io/v1/)
with a `<2` dependency boundary; it exposes stdio only.

When the user supplies a `Reroll workspace=... canvas=... nodes=...` line, start with
`read_node_reference(reference)` and pass the complete line. It verifies every target
and returns its latest persisted content, full text, type and version. Use the returned
explicit `canvas_id` for subsequent editing calls. Reading this explicit reference
preserves the session's existing Canvas lock and does not need an open editor.
On any failure, explain the diagnostic and wait for the user's decision. Do not edit
a valid subset or substitute a title search. Successful reading identifies objects;
the user's separate instruction determines whether to edit, and existing version
checks still apply. See the reference contract.

For work without a copied reference, start with `get_current_canvas`, `get_selection` and `get_model_capability`.
`create_generation_tasks` accepts 1–50 recipes; `capability.authoring.parameters` lists the fields
that can be authored through the existing Composer settings; refs support `node`, `node_name`,
`selection` (1-based), `asset`, `media`, `search` and `file`. A node's media `index`
is 0-based. Run with `dry_run=true` first: local files are represented by bounded
metadata, with no upload or Canvas write. Correct ambiguous or missing references,
then submit. A unique explicit `idempotency_key` lets the caller recover a lost
response; automatic transport retries reuse the generated key.

The recipe's `model` is an object, not a model-name string:

```json
{"kind":"image","prompt":"A quiet landscape","model":{"provider_id":"<provider from list_models>","model":"<model from list_models>"},"params":{"count":1}}
```

Use only parameters listed in `capability.authoring.parameters`; hidden catalog
defaults are validated automatically and do not need explicit overrides.

For video, pass `operation="video.generate"` to `get_model_capability`.
`output.audio.default` describes whether audio generation is enabled by default
(`null` means unconfirmed), while `output.audio.configurable` describes whether the
audio option can be adjusted. The maintained Dreamina Seedance 2.0/2.5 profiles
default to audio on and expose no audio toggle. Omit `params.generate_audio` when
it is absent from `authoring.parameters`. The legacy
`composer_options.generate_audio="unsupported"` describes the unavailable control;
it does not mean that generated video is silent. These fields describe generation
behavior; they do not inspect an individual output file's audio track.

The first selected Canvas stays locked until `use_canvas` or `create_canvas`.
`run_tasks` requires run scope and an open editor signed in to the same Account.
Without one, requests wait up to 24 hours. Authoring alone never triggers generation.

New submissions are placed near their existing reference Nodes. Without an
existing reference they are centered in the editor viewport, or near the Canvas
origin when offline, with deterministic avoidance in both axes. Existing Nodes
stay in place. Creation receipts include `frame_geometry` and `task_geometries`
(`{x, y, width, height}` in Canvas coordinates). Dry runs return planned geometry;
idempotent retries return the original receipt even after a later move. After
creation, independently call `get_generation_task` to verify its current
`geometry`, `frame_geometry`, model, parameters and inputs. `get_canvas` and
`get_selection` also return current Node geometry.

`get_task_status`, `download_outputs` and `undo_submission` operate on task or submission IDs.
Undo refuses subsequent edit conflicts and tasks that have started running.

## Editing an existing task without a browser

The bridge exposes 22 tools. Use `get_generation_task(node_id)` for the full persisted
prompt, settings, editability, node version and ordered input instances. `get_canvas`
only provides a 200-character summary and explicitly reports truncation.
Use `search_media` then `preview_media` to see actual image pixels (native MCP image
content, full frame and alpha preserved). Preview sources are `{media_id}`, `{asset_id}`,
`{node_id, media_index}` or `{node_id, output_id}`; ambiguous selections return candidates.
`max_edge` defaults to 1600 and supports 64–4096, without upscaling. Video/audio previews
are not included. Detail, preview and save only require the service and an approved
credential; no open editor is needed.

Call `update_generation_task` with `expected_node_revision` from the detail, `changes`,
and `dry_run=true`. Save with the same version, `dry_run=false`, and a stable
`idempotency_key`. Read `get_generation_task` independently afterward. Saving returns
the full persisted `after`, new node/canvas versions, `persisted:true` and
`generation_started:false`. A conflicting version changes nothing. A retry of the same
key/request returns the original saved result, even after subsequent edits.

Only specified fields change; `params` merges by key. If `refs` is supplied,
`refs_mode="replace"` replaces all effective media inputs; `{}` clears them. Preserve
desired inputs using the detail's `recipe.refs`, including `{input: reference_id}` for
task-scoped independent input instances. `{node, output_id}` binds a specific output;
multi-output sources never silently choose the latest. Historical references remain
stored but cannot reappear as inputs after replacement. Import local files explicitly
before an update. `return_after` is accepted; the full result is always returned.

Compatibility: calls without a version retain the original unchecked save behavior;
they cannot use dry run and do not provide the new readback guarantees. New callers
should always use the versioned flow. API-backed draft image/video tasks are editable;
other engines and runtime-dependent Loop/Splitter inputs are outside this P0 contract.
See the full interface contract.

After upgrading server code, restart the service. Reinstall/restart an installed bridge
to expose the new tools. Neither updating source files nor a test process upgrades an
already-running user service or client.

### Local repair / 局部修复

`get_image_repair`, `update_image_repair`, and `run_image_repair` operate the existing
Local repair feature. They prepare its red selection strokes and **Repair requirements**
field, which remain visible and editable when you open the panel. They do not introduce
pixel masks or a different compositing mode.

1. Call `get_image_repair(node_id, image_index=0, canvas)` and inspect the image with
   `preview_media(source=preview_source, canvas)`. Use the returned original width/height
   for coordinates, even when the preview is smaller.
2. Validate `update_image_repair` with `expected_revision` from that read. The default is
   `dry_run=true`. For example, `changes` can be:

   ```json
   {
     "strokes": [
       {"tool": "brush", "size": 28, "points": [{"x": 280, "y": 240}, {"x": 720, "y": 240}, {"x": 720, "y": 420}, {"x": 280, "y": 420}, {"x": 280, "y": 240}]}
     ],
     "prompt": "Remove the highlights. Preserve the eye colors and positions."
   }
   ```

3. Save with `dry_run=false`, the same revision and a stable `idempotency_key`, then read
   independently again. The panel's existing geometry computes the green crop frame
   when opened or executed. Optional fields: `model:{provider_id,model}`, `aspect_ratio`,
   `resolution_tier`, `count`, `transparent_png`. Omitted fields are preserved; an empty
   strokes list clears the selection. A rectangle uses two `{x,y}` corners. Limits:
   64 strokes, 16384 points total, brush diameter 1–500 original pixels.
4. Only when generation is requested, call `run_image_repair` with the latest revision
   and a separate stable idempotency key. It requires `run` scope and an open canvas
   editor under the same account; the existing confirmation preference still applies.
5. Read `get_image_repair.run_requests` for request state and `output_node_ids`; pass
   those IDs to `get_task_status` / `download_outputs`. Saved output slots prevent a
   reclaimed request from creating another set. A slot left before submission after
   an editor interruption may need manual retry; reusing the same key never reruns it.

中文：先读取原图与版本，按原图像素写入圈选和修复要求，校验后保存；用户可打开原面板继续编辑。
准备不会生成。显式运行后沿用现有裁剪、生成和羽化贴回；原图或草稿已变化时拒绝旧请求。
HTTP and state ownership are documented in the
local repair specification.
Server and installed bridge upgrades/restarts are required to expose these tools.

Tests:

```sh
python -m pip install tomlkit==0.13.3
python -m unittest discover -s tools/reroll-mcp/tests
```

<a id="reroll-cli"></a>

## Reroll CLI / 命令行

Open **Agent access** from the account menu. Choose **Local** or **Local network**,
then **Copy access prompt** and paste it into an Agent that can run terminal commands.
Local prompts show just the detected desktop OS. Network prompts and unrecognized
devices include both commands because the Agent may run on another computer.

The installer authorizes the CLI, sets the default service and prepares the bundled
stdio bridge. The Agent registers the Skill and MCP server for its own user profile,
using Magpie Library when managed. It reports the connection, workspace, available
models and each registration result. Conflicting settings are left intact. A new
session or a client restart may be needed for discovery.

从账号菜单打开「Agent 接入」，选择「本机」或「局域网」，点击「复制接入 Prompt」并粘贴给
能执行终端命令的 AI。本机模式识别到电脑系统后只提供对应命令。局域网模式可能跨设备，
因此和无法识别系统时一样保留两套命令，由 AI 只执行适用的一条。

安装器会授权 CLI、设好默认服务并准备 MCP。AI 只为当前客户端注册 Skill 和 MCP，
受 Magpie 管理时通过 Library 操作。AI 会报告连接地址、工作区、可用模型和两项注册结果。
遇到同名冲突会保留原配置。部分客户端需要新开会话或重启才能发现它们。

The [onboarding instructions](SKILL.md#access-prompts) use the returned
`skill_path` and `mcp.command`, `mcp.args`, `mcp.env`. The MCP server shares the
CLI's device grant at the same URL and saved profile (`REROLL_TARGET`) with `REROLL_CLIENT_NAME=Reroll CLI` and
`REROLL_ALLOWED_DIRS=[]`. If the Python MCP SDK is missing, the installer uses
a private virtual environment and may need internet access. If this fails, the
CLI stays connected. The installed CLI can retry with
`reroll --prepare-mcp <authorized-URL>` and return the launch settings.

MCP 复用 CLI 在同一地址的授权，默认不能读取本机文件。首次缺少依赖时，安装器会在独立的
Python 环境中联网安装。若下载失败，CLI 仍可使用。恢复网络后，AI 可用已安装的
`reroll --prepare-mcp <已授权地址>` 重新获取启动配置，无需再次配对。

Each prompt is a sensitive credential tied to the signed-in account, service
address, and current workspace. It can be used once within ten minutes. On the
local network, teammates sign in as themselves to copy their own prompt. Use
HTTPS where available and plain HTTP only on a trusted network. Remove a device’s
authorization under **Connected devices**. Agent access starts enabled and an
administrator can turn it off for the instance.

The access prompt replaces the earlier terminal and browser pairing flow so the
user can finish onboarding with one paste. Previously authorized devices remain
valid. Existing account confirmation and concurrency preferences continue to
load for compatibility. New CLI runs use the independent Agent queue.

### Manual installation / 手动安装

Use the address shown in the dialog and replace `http://HOST:PORT` below. Python
3.11 or later must be available on the device. The server supplies the entire CLI
and Skill and the standalone installation needs no package registry. Re-run the
same installer after updating the server to upgrade the CLI.

将下面的 `http://HOST:PORT` 换成弹窗显示的地址。客户端需已有 Python 3.11 或更新版本。
CLI 和 Skill 都从当前 Reroll 服务下载。服务端升级后，可重跑同一个安装命令更新 CLI。

macOS and Linux (Bash or Zsh)

```bash
(set -o pipefail && curl -fsSL http://HOST:PORT/api/agent/installer/install.sh | bash) && export PATH="$HOME/.local/bin:$PATH"
```

Windows PowerShell

```powershell
irm http://HOST:PORT/api/agent/installer/install.ps1 | iex
```

Windows CMD

```bat
curl.exe -fsSLO http://HOST:PORT/api/agent/installer/install.bat && install.bat
```

The macOS/Linux command makes `reroll` available in the same Bash or Zsh session.
The installer also updates the user PATH for new terminals. If you run just
`curl -fsSL http://HOST:PORT/api/agent/installer/install.sh | bash`, open a new terminal
to load the updated PATH. `reroll doctor --json` reports `skill_path` for Agents
to read directly, usually at `~/.config/reroll/skills/reroll/SKILL.md`.

在 macOS 或 Linux 的 Bash、Zsh 里运行上面整行命令，当前终端就能调用 `reroll`。安装器也会配置
新终端的 PATH。如果只运行 `curl -fsSL http://HOST:PORT/api/agent/installer/install.sh | bash`，打开一个新终端即可。
`reroll doctor --json` 的 `skill_path` 指向 Agent 可直接读取的 Skill，通常位于
`~/.config/reroll/skills/reroll/SKILL.md`。

### Connect and generate / 连接和生成

Use `reroll doctor --json` to check the default connection. Use `reroll search`
to find reusable history before a creation request. Check `reroll models` before
submitting a run. Omit `--provider` to route a logical model automatically or
specify a provider ID to use only that channel.

用 `reroll doctor --json` 核对默认连接。创作前用 `reroll search` 搜索可复用的历史，
再用 `reroll models` 核对模型。省略 `--provider` 可按逻辑模型名自动选择渠道，指定渠道 ID 则只用该渠道。

```sh
reroll models --json
reroll models --kind video
reroll generate 'A quiet mountain landscape' \
  --provider '<provider_id>' --model '<model_id>' \
  --ratio 3:4 --resolution 2K --output ./results --json
reroll generate 'An isolated potion bottle' --kind image \
  --provider '<provider_id>' --model '<model_id>' --ratio 1:1 \
  --resolution 2K --background transparent --n 1 --dry-run --json
reroll generate 'Keep image 1’s character and use image 2’s palette' \
  --provider '<provider_id>' --model '<model_id>' \
  --image ./character.png --image ./palette.png \
  --ratio 3:4 --resolution 2K --output ./results --json
reroll generate 'Clouds in motion' \
  --provider jimeng --model seedance2.0fast \
  --first-frame ./first.png --last-frame ./last.png \
  --resolution 720p --duration 5 --async --json
reroll result '<run_id>' --output ./results --json
```

When pinning a provider, use the exact provider and model IDs returned by `models`. With `--json`,
`models` includes the parameters and input limits for each operation. Use
`--kind image` or `--kind video` on `generate` if a Provider configures the same
model ID for both. Image generation uses declared defaults for ratio and resolution.
`--ratio auto` requires one reference. Multiple image references require an explicit
ratio and retain their order, including repeated files.

For `generate` with images, `--dry-run` checks advertised settings and local inputs without
uploading, creating an output directory or starting a generation. It cannot
confirm provider availability or cost. Omit it to generate. Use `--request-id`
and `--async` only on a real submission. Check the selected operation's
`parameters` for `--quality`, `--thinking-level` and the `count` limit for `--n`.

Use a specific quality only when the control is visible and editable. If no
channel supports the combination, `no_capable_provider` lists the reasons in
`error.details.skipped` before submission. Compare `routing.candidate_providers`
with `routing.attempted_providers` to see which channels actually ran. On a
switch, `routing.fallbacks` records the reason and available HTTP status.
For `generation_failed`, inspect `error.details` for the HTTP status and any
recognized provider code, type, parameter or message. Raw responses stay private.

Use `--background transparent` (or `--transparent-png`) for a transparent PNG.
Check `direct_run.background` for the supported modes. On older servers only
`parameters.background.values` applies to direct generation. A Canvas-only
`transparent_png` option may require a server update. Leave `--background` out
for the default. Use `auto` only when listed. Check `outputs[].has_transparency`
for both visible and non-opaque pixels in a still image. A missing field means
the result was not checked. Inspect the edges before delivery.

Video accepts repeatable `--image`, `--video`, and `--audio` references, or
`--first-frame` and `--last-frame`. Use `--reference-mode multimodal_all_around`
to select mixed references explicitly. The model determines which settings apply,
including `--aspect-ratio`, `--resolution`, `--duration` in seconds, `--fps`,
`--generate-audio` / `--no-generate-audio`, and `--camera-fixed`.
Uploads contain the selected file bytes and filenames.

HTTP clients can upload reference files to `POST /api/agent/v1/media` and pass
the returned `media_id` in `images`, `videos`, `audios`, `first_frame`, or
`last_frame`. Submit a video to `POST /api/agent/v1/video-runs` with a stable
`request_id`. Use `GET /api/agent/v1/video-runs/by-request?request_id=...` to
find the receipt, then poll `GET /api/agent/v1/video-runs/{run_id}` and download
using the returned `download_url`.

固定渠道时请使用 `models` 返回的渠道和模型 ID。`models --json` 会列出各操作的参数与输入限制。
同一 Provider 把同一个模型 ID 配置为两种用途时，可在 `generate` 中用 `--kind image` 或
`--kind video` 明确指定。生图的 `--ratio auto` 要求恰好一张参考图，多张参考图要指定比例。
生图时用 `--dry-run` 预检参数和本地参考图，不上传、不创建输出目录、不生成，也不预估费用。
真正提交时去掉该选项，再按需指定 `--async` 或 `--request-id`。按当前操作支持的选项设置
`--quality`、`--thinking-level` 和张数 `--n`。

仅在画质可见且可编辑时指定画质档位。没有渠道满足参数组合时，提交前会返回
`no_capable_provider`，各渠道的跳过原因见 `error.details.skipped`。候选顺序见
`routing.candidate_providers`，实际尝试顺序见 `routing.attempted_providers`。
发生切换时，`routing.fallbacks` 记录原因和可用的 HTTP 状态码。若返回
`generation_failed`，可在 `error.details` 查看 HTTP 状态码和能安全识别的上游错误码、类型、
参数及消息。原始响应保留在本地。

透明 PNG 使用 `--background transparent` 或 `--transparent-png`。请查看当前操作的
`direct_run.background`。旧版服务只支持 `parameters.background.values` 列出的直出模式，
若只有画布的 `transparent_png` 开关，需升级服务才能直接生成。省略背景选项会保留模型默认值。
静态图片的 `outputs[].has_transparency` 为真时，表示同时存在可见像素和非完全不透明的像素。
缺少此字段表示尚未验证，交付前请复核背景和边缘。

视频支持重复传入 `--image`、`--video` 和 `--audio`，也可用 `--first-frame` 和
`--last-frame` 指定首尾帧。按模型能力选择比例、分辨率、时长、帧率、音频和镜头设置。

`reroll targets` (or `reroll profiles`) lists saved profiles and discovered running
local services with their address, Workspace, health and default. `reroll use`
saves a default by alias, URL, or local port. Commands use `--target`, then
`REROLL_TARGET`, then `REROLL_URL`, then the saved default. With no selection, the
CLI uses `http://127.0.0.1:3000`. If the service or Workspace changes at a saved
address, explicitly save the replacement under a new alias. Run `reroll result`
against the same target that issued the Run ID.

`reroll targets`（也可用 `reroll profiles`）会列出已保存配置、发现的本机服务、地址、工作区和
健康状态。`reroll use` 按别名、URL 或本机端口保存默认项。选择顺序为 `--target`、
`REROLL_TARGET`、`REROLL_URL`、已保存的默认项。都未指定时使用 `http://127.0.0.1:3000`。
同一地址换服务或工作区后，用新别名明确保存。取结果时使用生成 Run ID 的同一目标。

The CLI keeps credentials separately by URL, service, Workspace, and client name.
An unscoped cached credential can be replaced with a fresh access prompt.
`REROLL_AGENT_TOKEN` remains supported at the explicit legacy `REROLL_URL`. When the
server supplies an identity, the CLI remembers it before using the credential again.

`reroll canvases`, `reroll canvas <id-or-name>`, `reroll upload <file>`, and
`reroll media <media-id>` operate on persisted data. `reroll canvas` without an ID
uses the active editor’s context. Live selection and MCP canvas run claims require
an open editor signed into the same account. The CLI and Skill describe those limits.
Account permissions, access settings, and device revocation apply.

CLI runs use a separate queue and `data/agent-runs.sqlite3` in the selected
Workspace. The editor claims Canvas runs. CLI submissions
and uploads still observe Account rate limits and Provider limits. Update both the
server and the CLI to use video generation.

CLI 任务在所选工作区使用独立队列和 `data/agent-runs.sqlite3`。账号提交频率限制和 Provider
限制仍生效。使用 CLI 视频功能需要升级服务端和 CLI。

Set `REROLL_LANGUAGE=zh` or `en` to select CLI copy; otherwise the shell locale is used.
In `--json` mode stdout contains one result object; progress and diagnostics go to
stderr. By default, the command waits and saves the result in `./reroll-output`
relative to the current directory. Use `--output` to select another folder.
Existing filenames get numbered alternatives. Images report the detected format
and dimensions. With `--async`, generation returns the Run ID after submission.
Use `reroll result <run_id>` to retrieve images, video, repairs or layers.

设置 `REROLL_LANGUAGE=zh` 或 `en` 选择文案；未设置时使用 shell 语言。`--json` 的 stdout
只有一个完整对象，进度写入 stderr。默认等待生成并下载到当前目录下的 `./reroll-output`。
同名文件追加序号，图片会返回实测像素尺寸。`--async` 在提交后立即返回 Run ID，图片、视频、局部修复和智能分层
都可通过 `reroll result <run_id>` 等待和下载。

| Exit / 退出码 | Meaning / 含义 |
| --- | --- |
| 0 | Output saved or asynchronous submission accepted / 已保存结果或已提交异步任务 |
| 1 | Known input, authorization, generation or download failure / 已知失败 |
| 2 | Missing or unsupported command arguments / 命令用法错误 |
| 3 | Wait ended with a known Run ID; use `result` / 已知任务继续运行，使用 `result` 取回 |
| 4 | Submission unconfirmed; keep `request_id` and retry the original input / 提交结果未知，保留请求身份对账 |
| 130 | Interrupted; an accepted run is not canceled / 用户中断，已接收任务不取消 |

Waiting, including download, is limited to 900 seconds per command. A timeout or
Ctrl-C does not cancel the server task. Use `result <run_id>` after a known-run timeout
or download failure. For an unconfirmed submission, repeat the original command with the
reported `--request-id` and the original prompt, reference files and settings.
The same ID and inputs reconcile the original Run, including after model/default
changes. Different inputs produce `request_conflict`. An ordinary new `generate`
uses a fresh ID. Never replace the ID automatically after an unknown response.

每次等待任务与下载最多 900 秒，超时或 Ctrl-C 不取消服务端任务。已知任务超时或下载失败后，
使用 `result <run_id>` 取回原结果。提交结果未知时，使用返回的 `--request-id`，以及原提示词、
参考素材和设置原样重试原命令。即使模型或默认值后来变化，同一身份与输入仍对账原任务；
不同输入返回 `request_conflict`。普通的新 `generate` 自动创建新身份，不应在未知响应后自动换号。

### Masked repair / 局部修复

**LAZ-264 · Architecture A.** The external Agent reads the image, locates the target and checks the result.
The service draws the grid, rasterizes shapes, renders the overlay, composites the patch and encodes PSDs.
This keeps the standalone Python 3.11+ CLI free of third-party dependencies. No additional vision model,
browser session or Canvas node is involved. Both commands use the independent Agent queue.

在 `reroll models --kind image --json` 中查看 `supports_binary_mask`。默认模型为
`gemini-nano-banana-3`，默认渠道为 `auto`。网格和预览会上传图片至所连接的工作区，均不调用付费模型。
第一张 `--image` 是不透明原图，后续同名参数按顺序添加参考图。

```sh
reroll repair --image portrait.png --grid-only --output ./checks --json
reroll repair --image portrait.png --grid-only --crop 500,400,850,800 --output ./checks --json
reroll repair 'A relaxed hand with five fingers holding the cup' --image portrait.png \
  --box 610,490,740,640 --expand 12 --dry-run --preview-mask ./checks/hand.png --json
reroll repair 'A relaxed hand with five fingers holding the cup' --image portrait.png \
  --box 610,490,740,640 --expand 12 --psd --request-id hand-1 --output ./results --json
```

Use the actual image to choose coordinates. The origin is the top left. A zoomed grid keeps the full
image's 0..1000 coordinates. Repeat shapes to select their union. `--expand` adds a margin in original
pixels on each side. Check the red overlay before submitting. Grid and repair previews upload images
to the selected Workspace without starting a generation.

| Selection / 选区 | Units / 单位 |
| --- | --- |
| `--box x1,y1,x2,y2` | Opposite corners on the 0..1000 grid / 左上角和右下角，原图归一化坐标 |
| `--rect x,y,w,h` | Top left, width and height in pixels / 左上角及宽高，像素 |
| `--polygon '500,400;650,410;580,520'` | Grid coordinates by default. Use `'px:50,40;65,41;58,52'` for pixels / 默认归一化，加 `px:` 使用像素 |
| `--ellipse cx,cy,rx,ry` | Center and radii in pixels / 圆心和两个半径，像素 |
| `--mask mask.png` | Opaque binary PNG matching the original dimensions / 等大纯黑白 PNG，白色重绘，黑色保留 |

Use a mask file on its own, without shapes or expansion. The native protocol scales the input pair
together within its 2K pixel budget. The final PNG retains original dimensions and every unselected
pixel. Add `--psd` for an editable original and patch per output (up to 64 million source pixels). Use `--n` for multiple results within
the model's limit. Ratio, resolution and background overrides are unavailable for repairs.

裁切放大后仍按原图刻度读数。多个几何选区自动合并，`--expand` 按原图像素向四周外扩。
传入 `--mask` 时不能再传几何选区或外扩值。默认下载原尺寸合成图，未选中区域逐像素保留。
`--psd` 额外下载原图和修复补丁组成的双层文件，原图最多 6400 万像素。可用 `--n` 指定张数，修复尺寸和背景由协议决定。

### Editable layers / 智能分层

Check `operations["image.layer_decomposition"]` in `reroll models --json`. Both modes take one local image.
Use `--dry-run` to check settings and local image headers without uploading or generating.

| Model / 模型 | Prompt and layout / 提示词与图层 | Resolution / 分辨率 |
| --- | --- | --- |
| `gemini-nano-banana-3` (default) | Required prompt, full-size layers / 必填提示词，整图对齐。 `--thinking-level minimal\|medium\|high` (default `high`) | `1K`, `2K` (default) |
| `gemini-cli` / `auto` (Antigravity CLI) | Required prompt, original-size PNGs / 必填提示词，保留原图尺寸 | `1K`, `2K` (default) |
| `apimart` / `seedream-5-0-pro` | Optional prompt, positioned regions / 提示词可选，按区域定位 | `auto`, `1K`, `1.5K`, `2K` (default) |

```sh
reroll layers 'Separate the person, cup and background' --image portrait.png --dry-run --json
reroll layers 'Separate the person, cup and background' --image portrait.png --output ./results
reroll layers 'Separate the shapes' --provider gemini-cli --image shapes.png --save-layers --dry-run --json
reroll layers --provider apimart --model seedream-5-0-pro --image portrait.png --async --json
reroll result '<run_id>' --save-layers --output ./results --json
```

The default download is an editable PSD. Add `--save-layers` or `--all` for the base, transparent PNGs
and a JSON manifest. Its `bbox` is `[left, top, right, bottom]` on the original layer canvas. The PNG's
pixel size can differ from the region size. For a repair mask, position the layer first, then convert
its alpha to opaque black and white. Keep the original source dimensions.

智能分层仅需一张本地图片。预检不会上传。默认下载 PSD，`--save-layers` 或 `--all` 另存底图、
透明 PNG 和清单。清单包含文件名、图层名、顺序 `z_index`、像素尺寸和位置 `bbox`。
区域图层需要放回对应位置，再将透明度转成与原图等大的纯黑白蒙版，才能交给局部修复。

**HTTP.** Use `POST /api/agent/v1/repair-runs` or `POST /api/agent/v1/layer-runs` with
`request_id`, `provider_id`, `model`, `prompt` and `images: [{"media_id": "..."}]` from Agent uploads.
Repairs accept `shapes: [{"type":"box","coords":[610,490,740,640]}]`, `expand`, `n` and `psd`,
or a `mask` media reference. Layers accept `resolution`, `thinking_level` and `save_layers`.
POST to `repair-runs/grid` with `image` and optional `crop`, or `repair-runs/preview` with the repair
parameters and `preview_mask: true` for a base64 PNG in `image.data`.
Use the same route prefix with `GET /by-request?request_id=...`, `GET /{run_id}` and each
`outputs[].download_url`. Files are scoped to the submitting account. PSDs are assembled on download
from persisted results. Use `result --psd` or `result --save-layers` to get extra files later.

### Search Canvas history / 搜索画布历史

Search the team's history before creating. Results come from active Canvases the
signed-in account can access. Use `--json` for the full prompt, model parameters,
ordered references, outputs, and source Canvas and node. Use each managed asset's
`media_id` and `canvas_id` to download it, then pass the local file to `reroll generate`.

创作前先查团队画布历史。`--json` 返回完整提示词、模型参数、有序参考素材、成品和
来源节点。通过素材的 `media_id` 和 `canvas_id` 下载，再把本地文件用作生成参考。

```sh
reroll search 'ceramic lantern' --kind solutions --media-kind image --succeeded-only --json
reroll search 'night market' --kind prompts --limit 10
reroll search 'pattern' --kind assets --canvas-id '<canvas_id>' --offset 10 --limit 10
reroll media '<media_id>' --canvas '<canvas_id>' --name lantern.png --output ./references
reroll generate '<recipe.prompt>' --provider '<provider_id>' --model '<model_id>' \\
  --image ./references/lantern.png --ratio 3:4 --resolution 2K
```

Use `--model` to match a model name and `next_offset` from JSON to read the next page.
The Agent API serves the same search at `GET /api/agent/v1/corpus/search`.
Signed-in browsers use `GET /api/corpus/search` with the same filters.
`GET /api/agent/v1/corpus/search/{id}` returns one result. The `detail_path`
includes its source Canvas ID. Managed media exposes a bearer-authorized
`download_url` on the same service and checks access again at download time.
External media keeps its original URL.
