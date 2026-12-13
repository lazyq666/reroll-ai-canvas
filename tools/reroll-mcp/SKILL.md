---
name: reroll
description: Connect to Reroll to search Canvas history, reuse prompts and media, and generate or download images and video. Use when the user asks to work with a Reroll service or Workspace.
---

# Reroll

Claude Code, Codex, Antigravity and Cursor can all run `reroll` from a terminal and read this Skill directly. The installer puts the Skill in the path shown by `reroll doctor`. Keep the service address and Workspace from the user's request.

1. For a Reroll access prompt, execute its single command for this system. Read the installed Skill and the command's built-in doctor result. When `authorization` is `authorized`, report that Reroll is connected, its address and workspace, and the available model names and count. End there. On failure, report the sanitized reason. Keep the one-use prompt and the credential file private. Do not request credentials, ask for terminal or browser steps, or generate during onboarding.
2. For later requests, keep the service address and workspace from the user. `reroll doctor --json` checks the default connection. `reroll targets` lists saved and running instances. `reroll use <name|url|port>` changes the default. Use `--target` to override it for one command, or `REROLL_TARGET` for the current shell.
3. Before creating, search the team's Canvas history for the subject, style, or reference. Start with `reroll search "ceramic lantern" --kind solutions --succeeded-only --json`. Use `--kind prompts` for saved prompts and `--kind assets` for media. Narrow with `--media-kind image|video|text`, `--model`, or `--canvas-id`.
4. Reuse a matching result's full `recipe.prompt`, provider/model IDs, `recipe.params`, and ordered `references` when they fit the request. Preserve any prompt the user supplied verbatim. Download references with a `download_url` using `reroll media <media_id> --canvas <canvas_id> --output ./references`. Pass the saved local files to `reroll generate` with `--image`, `--video`, `--audio`, or `--first-frame` / `--last-frame` as appropriate. Choose and verify the exact provider and model with `reroll models --kind image|video --json` before submitting.

```sh
reroll generate "A ceramic lantern at dusk" --kind image --provider <provider> --model <model> --ratio 3:4
reroll generate "The lantern lights up" --kind video --provider <provider> --model <model> --async
reroll result <run_id> --output ./reroll-output
```

Use the selected model's supported parameters. For example, pass `--image` for image references or `--first-frame` for a video model that supports it. Use the same target for the Run ID and any retries. If submission status is unknown, retry with the original `--request-id` to avoid creating another Run. Generation, results and status work with the editor closed.

- `reroll canvases` lists accessible Smart Canvases. `reroll canvas <id-or-name>` reads one directly. `reroll canvas` uses the active editor's context when it has a clear focused Canvas.
- `reroll upload <file>` imports a local file into your private Agent media. `reroll media <media_id> --output <directory>` downloads media you can access. Use `--canvas <id-or-name>` when the file belongs to a specific Canvas.
- Live selection and the older MCP canvas run tools require the signed-in editor on that Canvas. If an action reports `no_editor_context`, have the user open the Canvas in the same account. Direct CLI runs use the Workspace queue and do not need MCP draft creation or readback.
