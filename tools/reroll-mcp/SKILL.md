---
name: reroll
description: Connect to Reroll to generate and download images or video, inspect canvases, and move media. Use when the user asks to work with a Reroll service or Workspace.
---

# Reroll

Claude Code, Codex, Antigravity and Cursor can all run `reroll` from a terminal and read this Skill directly. The installer puts the Skill in the path shown by `reroll doctor`. Keep the service address and Workspace from the user's request.

1. Run `reroll doctor --target <name|url|port> --json` (or `reroll status`) to check the address, Workspace and login. `reroll targets` lists saved and running instances. `reroll use <name|url|port>` saves the default. Add `--name <alias>` to name a new profile. Use `--target` to override the default for one invocation, or `REROLL_TARGET` for the current shell.
2. If authorization is required, ask the user to sign in at the exact Reroll URL and choose **Agent access → Create pairing code**. The user runs `reroll login --target <name|url|port>` and enters the pairing code at the hidden terminal prompt. The terminal shows a device code. The account that created the pairing code enters the matching device code in **Agent access** and chooses **Allow device**. Wait for the terminal to finish, then run `reroll doctor` again. Keep both codes and the credential file out of chat, arguments and logs. If connections are disabled, ask an administrator to turn them on.
3. Choose the exact provider/model from `reroll models --kind image` or `reroll models --kind video`. Use `--json` for capabilities and structured results. Keep the user's prompt verbatim.

```sh
reroll generate "A ceramic lantern at dusk" --kind image --provider <provider> --model <model> --ratio 3:4
reroll generate "The lantern lights up" --kind video --provider <provider> --model <model> --async
reroll result <run_id> --output ./reroll-output
```

Use the selected model's supported parameters. For example, pass `--image` for image references or `--first-frame` for a video model that supports it. Use the same target for the Run ID and any retries. If submission status is unknown, retry with the original `--request-id` to avoid creating another Run. Generation, results and status work with the editor closed.

- `reroll canvases` lists accessible Smart Canvases. `reroll canvas <id-or-name>` reads one directly. `reroll canvas` uses the active editor's context when it has a clear focused Canvas.
- `reroll upload <file>` imports a local file into your private Agent media. `reroll media <media_id> --output <directory>` downloads media you can access. Use `--canvas <id-or-name>` when the file belongs to a specific Canvas.
- Live selection and the older MCP canvas run tools require the signed-in editor on that Canvas. If an action reports `no_editor_context`, have the user open the Canvas in the same account. Direct CLI runs use the Workspace queue and do not need MCP draft creation or readback.
