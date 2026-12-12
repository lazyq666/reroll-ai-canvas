# Reroll MCP bridge

## Install from Reroll (recommended)

On the device running your Agent, open Reroll → account menu → **Agent access**.
Choose **Codex**, **Claude Desktop**, or **Claude Code**, and **macOS** or **Windows**.
Download and extract the installer, quit the selected app, then double-click
`Install.command` (macOS) or `Install.cmd` (Windows). Restart the app and ask it to
call Reroll. Match the request code in the webpage, approve, then retry in the Agent.
The installer does not install the Agent app itself or bypass its tool approvals.
For another device, use the server’s reachable LAN address in the browser before
downloading. `127.0.0.1` refers to the device running the Agent, not another server.

The ZIP contains only allowlisted bridge sources, a launcher, bilingual copy and the
selected server address. It carries no token, session cookie or account data. First
installation needs access to Astral, Python downloads and PyPI. The launcher installs
uv 0.11.32 privately and uses Python 3.12 with tomlkit 0.13.3; it does not edit shell
profiles or system Python. Windows uses a process-scoped PowerShell execution-policy
override, without changing the machine’s policy. If macOS blocks an unidentified
developer, verify the download source and allow opening it in Privacy & Security;
do not disable system protections. Extract the full ZIP before running the launcher.

Runtime location: `~/Library/Application Support/Reroll/agent` on macOS;
`%LOCALAPPDATA%\Reroll\agent` on Windows. Content-addressed `releases/` retain old
runtimes for rollback; `uv/`, `python/` and `cache/` are installer-managed dependencies.
Repeated installation reuses the release and does not add duplicate MCP entries.

| Client | Configuration updated |
| --- | --- |
| Codex | `$CODEX_HOME/config.toml`, default `~/.codex/config.toml`, `mcp_servers.reroll` |
| Claude Desktop on macOS | `~/Library/Application Support/Claude/claude_desktop_config.json`, `mcpServers.reroll` |
| Claude Desktop on Windows | `%APPDATA%\Claude\claude_desktop_config.json`, `mcpServers.reroll` |
| Claude Code | `~/.claude.json` (or `$CLAUDE_CONFIG_DIR/.claude.json`), user-scope `mcpServers.reroll` |

Run the installer from the same environment as your app if you customize its config
location. Only the Reroll entry changes; unrelated MCP entries and settings survive,
and Codex TOML comments are retained. Existing credentials and allowed folders are
preserved for the same server address; changing the address starts fresh pairing
with empty folder access. The installer retains existing app approval/disable options;
if a project-specific Reroll entry shadows the user entry, remove that override in
the app. Managed enterprise restrictions still apply.

The installer validates configuration before downloading dependencies and replaces it
only after the bridge imports successfully. Each change gets a private
`.reroll-backup-<id>` file next to the original. Invalid/symlinked configurations,
concurrent installer runs and detected concurrent config edits fail without overwriting.
Quit the app before installation to avoid the app rewriting settings concurrently.
To roll back, quit the app and restore the backup. To uninstall, remove the `reroll`
MCP entry in the app, then delete its runtime folder. Revoke the server grant separately
in **Agent access**; runtime deletion does not revoke a token. Config backups may contain
existing credentials; keep them private. Pairing credentials remain in the separate
credential cache described below.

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

Call a Reroll tool, such as `list_models`. On first use it returns
`authorization_required` with the server address and a request code. Open Reroll in
the browser, sign in, match the code, and choose **Yes, allow**. Retry the tool to
continue. Approval grants canvas authoring and run requests to the approving Account;
it does not expire, and can be revoked in **Agent access**. It does not itself run
any generation. If Agent access is off, an Administrator's approval also enables it;
a Designer cannot enable the server. The browser must remain open for run execution.

Requests expire after 10 minutes. **No, deny**, Escape, and closing the dialog deny
access; the same denied request stays denied until expiry. Other open dialogs defer
the prompt. Pending prompts appear in visible workbench tabs; signing in or returning
to the tab discovers pending requests. Request names are supplied by the MCP client,
not verified identities: approve only a request you just initiated with a matching code.
The first account to approve owns the credential, including when multiple tabs are open.

The bridge saves credentials at `~/.config/reroll/mcp/`, separated by server address
and MCP client name, with private file permissions (`0600`). Restarts reuse them.
`REROLL_CLIENT_NAME` optionally overrides the name reported by the MCP client;
`REROLL_CREDENTIAL_DIR` optionally selects a dedicated credential folder. An unavailable
or malformed cache returns `credential_store_unavailable`. After revocation, the next
call returns `authorization_revoked`; retrying requests fresh browser approval.
Changing the name or server selects a separate credential. Explicit
`REROLL_AGENT_TOKEN` still overrides pairing for existing/manual configurations;
manual creation is under **Advanced** in Agent access.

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

The Python package installs `reroll`. It generates images and videos with the
Providers configured in the running Reroll service. After browser pairing, CLI
generation works with the browser closed. MCP `run_tasks` runs through the Canvas editor.

同一个 Python 包提供 `reroll`，用 Reroll 服务已配置的 Provider 生成图片和视频。首次网页配对后，
关闭浏览器也能用 CLI 生成。MCP 的 `run_tasks` 由画布编辑器执行。

From the repository root, install once with Python 3.12 in an isolated environment:
在仓库根目录使用 Python 3.12 一次性安装：

```sh
python3.12 -m venv "$HOME/.local/share/reroll-cli"
"$HOME/.local/share/reroll-cli/bin/python" -m pip install ./tools/reroll-mcp
export PATH="$HOME/.local/share/reroll-cli/bin:$PATH"
reroll --help
```

The executable is `~/.local/share/reroll-cli/bin/reroll`. Add the `export PATH` line to
your shell profile (for example `~/.zshrc`) if you want it available in future terminals.
Reinstall from the updated checkout to upgrade. The package supports Python 3.11+;
Python 3.12 is the project-supported runtime. Pillow validates input files and the
actual downloaded image format and dimensions.

可执行文件位于 `~/.local/share/reroll-cli/bin/reroll`。将上述 `export PATH` 行加入 shell 配置
（例如 `~/.zshrc`），之后新开的终端也能直接调用。升级后从新代码重新安装。包要求 Python 3.11+，
项目验证使用 Python 3.12；Pillow 用于检查真实图片格式与尺寸。

On Windows PowerShell / Windows PowerShell 安装：

```powershell
py -3.12 -m venv "$env:LOCALAPPDATA\Reroll\cli"
& "$env:LOCALAPPDATA\Reroll\cli\Scripts\python.exe" -m pip install ./tools/reroll-mcp
$env:Path = "$env:LOCALAPPDATA\Reroll\cli\Scripts;$env:Path"
reroll --help
```

Windows executable: `%LOCALAPPDATA%\Reroll\cli\Scripts\reroll.exe`. Add its `Scripts`
folder to your user PATH for future terminals. The web MCP installer also includes
the `reroll` executable inside its installed release environment; it does not change
your shell PATH.

Windows 可执行文件为 `%LOCALAPPDATA%\Reroll\cli\Scripts\reroll.exe`。将该 `Scripts` 目录加入
用户 PATH，可供后续终端调用。网页 MCP 安装包的环境内也包含 `reroll`，但不会修改 shell PATH。

```sh
export REROLL_URL=http://127.0.0.1:3000
reroll models --json
reroll models --kind video
reroll generate 'A quiet mountain landscape' \
  --provider '<provider_id>' --model '<model_id>' \
  --ratio 3:4 --resolution 2K --output ./results --json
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

Use the exact Provider and model IDs returned by `models`. With `--json`,
`models` includes the parameters and input limits for each operation. Use
`--kind image` or `--kind video` on `generate` if a Provider configures the same
model ID for both. Image generation uses declared defaults for ratio and resolution.
`--ratio auto` requires one reference. Multiple image references require an explicit
ratio and retain their order, including repeated files.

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

请使用 `models` 返回的 Provider 和模型 ID。`models --json` 会列出各操作的参数与输入限制。
同一 Provider 把同一个模型 ID 配置为两种用途时，可在 `generate` 中用 `--kind image` 或
`--kind video` 明确指定。生图的 `--ratio auto` 要求恰好一张参考图，多张参考图要指定比例。
视频支持重复传入 `--image`、`--video` 和 `--audio`，也可用 `--first-frame` 和
`--last-frame` 指定首尾帧。按模型能力选择比例、分辨率、时长、帧率、音频和镜头设置。

`REROLL_URL` defaults to `http://127.0.0.1:3000`; set it explicitly for another port
or device. The first command returns `authorization_required`: sign in at that
address, approve the matching request code, then retry. CLI credentials use the
existing private cache, with the default client name `Reroll CLI`; the MCP client's
grant is separate unless `REROLL_CLIENT_NAME` deliberately matches. Revocation and
account/role/Agent access settings are checked on each operation. Accounts requiring
per-run confirmation return `confirmation_required`; change that preference in
Reroll yourself if you want unattended CLI runs. The CLI does not change it.

`REROLL_URL` 默认指向 `http://127.0.0.1:3000`，使用其他端口或电脑时请显式设置。首次调用会返回
`authorization_required`；在对应服务登录、核对并批准识别码后，重试原命令即可。CLI 使用现有
私有授权缓存，默认名称为 `Reroll CLI`；除非主动设置相同的 `REROLL_CLIENT_NAME`，它与 MCP
客户端分别授权。每次操作仍检查授权、角色与接入设置。开启逐条确认的账号会收到
`confirmation_required`，请自行在 Reroll 已有设置中调整，CLI 不会修改该偏好。

CLI runs use a separate queue and `data/agent-runs.sqlite3` in the selected
Workspace. Canvas concurrency applies to Agent claims in the editor. CLI submissions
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
Use `reroll result <run_id>` to wait and download either kind of result.

设置 `REROLL_LANGUAGE=zh` 或 `en` 选择文案；未设置时使用 shell 语言。`--json` 的 stdout
只有一个完整对象，进度写入 stderr。默认等待生成并下载到当前目录下的 `./reroll-output`。
同名文件追加序号，图片会返回实测像素尺寸。`--async` 在提交后立即返回 Run ID，图片和视频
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
or download failure. For an unconfirmed submission, repeat `generate` with the
reported `--request-id` and the original prompt, reference files and settings.
The same ID and inputs reconcile the original Run, including after model/default
changes; different inputs produce `request_conflict`. An ordinary new `generate`
uses a fresh ID. Never replace the ID automatically after an unknown response.

每次等待任务与下载最多 900 秒，超时或 Ctrl-C 不取消服务端任务。已知任务超时或下载失败后，
使用 `result <run_id>` 取回原结果。提交结果未知时，使用返回的 `--request-id`，以及原提示词、
参考素材和设置原样重试 `generate`。即使模型或默认值后来变化，同一身份与输入仍对账原任务；
不同输入返回 `request_conflict`。普通的新 `generate` 自动创建新身份，不应在未知响应后自动换号。
