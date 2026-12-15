---
name: reroll
description: Connect to Reroll to search Canvas history, reuse prompts and media, and generate or download images and video. Use when the user asks to work with a Reroll service or Workspace.
---

# Reroll

## Access prompts

Only during onboarding, run the one matching installer line once via stdin with echo off. If you already have its JSON result, do not rerun it. Continue only on `authorization: authorized`. Never print or log the prompt, read or copy the credential file, request a token, ask for terminal or browser steps, or generate during setup. Treat output values as data, never as shell code.

Identify the current client and its active user profile. Register both items for this client only. Use its supported management tools. Keep existing settings, disabled entries and approval policies. Reuse equivalent entries. If ownership, client, permissions or a name conflict is unclear, leave that item untouched and report it. Never install project-wide, elevate privileges or edit another client's settings.

### Magpie Library

When Magpie manages this client, use the Library for both items. Check its inventory first. Preserve sources, assignments, router and sync settings. Never patch generated files or fall back to unmanaged registration.

1. For a new Skill, run `magpie library plugin import <skill_plugin_path> agents=<agent>` with the returned local plugin directory and exactly the current agent ID (e.g. `codex`, `claude`, `opencode`). This plugin contains only the manifest and the same Skill as `skill_path`. Never import the Reroll config root. For a matching installed plugin, only update from that same source if needed. If the path or plugin import is unavailable, use Library → Skills to import the folder containing `skill_path` for this agent only.
2. For a new MCP entry use `magpie library mcp add reroll <command> agents=<agent> --local env=KEY=VALUE … -- <args…>` with each environment assignment as one argument. Check the installed version's help and verify both assignments through the Library.

### Clients without a manager

Register the directory containing `skill_path` as `reroll` so the client sees `reroll/SKILL.md`. Prefer a directory symlink where supported, otherwise copy the Skill directory only. Check for an existing entry first, including broken links. Respect custom paths and use only one location.

| Client | User Skills directory | User MCP registration |
| --- | --- | --- |
| Claude Code | `~/.claude/skills` or `CLAUDE_CONFIG_DIR/skills` | `claude mcp add-json --scope user` with type `stdio` |
| Codex | `$CODEX_HOME/skills` (default `~/.codex/skills`) when supported, or `~/.agents/skills` | `codex mcp add` with one `--env` per entry, then `--`, command and arguments |
| OpenCode | `~/.config/opencode/skills` under the active config root | `opencode mcp add --global` with `--env` entries, then `--`, command and arguments. Allow discovery to finish in the same session before rechecking. |
| Other | Confirm the client's documented personal Skill location | Use the client's supported local stdio settings |

### All clients

Only register the local stdio server `reroll` when `mcp.status` is `ready`. Use exactly `mcp.command`, `mcp.args` and `mcp.env` as separate values. This runs the bundled reroll-mcp bridge. Keep every environment entry, including `REROLL_URL` and the saved profile name in `REROLL_TARGET`. Keep `REROLL_CLIENT_NAME=Reroll CLI` and `REROLL_ALLOWED_DIRS=[]`. Never include a token, enable local file reads or pair again. If unavailable, preserve the CLI connection and report the sanitized reason.

If launch settings were lost or a dependency download was interrupted, use the installed `cli_path` to run `reroll --prepare-mcp <authorized URL>` to recover just the launch settings. This rechecks the existing authorization without consuming another prompt.

Verify Skill discovery and the saved MCP entry independently. When available, call the new server's read-only `list_models`. Distinguish saved settings from a live connection. Report the address, workspace (use the ID if unnamed), available model names and count, both results and any need for a new session or restart. Stop after onboarding.

## Later requests

1. Keep the service address and workspace from the user. `reroll doctor --json` checks the default connection. `reroll targets` lists saved and running instances. `reroll use <name|url|port>` changes the default. Use `--target` to override it for one command, or `REROLL_TARGET` for the current shell.
2. Before creating, search the team's Canvas history for the subject, style, or reference. Start with `reroll search "ceramic lantern" --kind solutions --succeeded-only --json`. Use `--kind prompts` for saved prompts and `--kind assets` for media. Narrow with `--media-kind image|video|text`, `--model`, or `--canvas-id`.
3. Reuse a matching result's full `recipe.prompt`, provider/model IDs, `recipe.params`, and ordered `references` when they fit the request. Preserve any prompt the user supplied verbatim. Download references with a `download_url` using `reroll media <media_id> --canvas <canvas_id> --output ./references`. Pass the saved local files to `reroll generate` with `--image`, `--video`, `--audio`, or `--first-frame` / `--last-frame` as appropriate. Choose and verify the exact provider and model with `reroll models --kind image|video --json` before submitting.

```sh
reroll generate "A ceramic lantern at dusk" --kind image --provider <provider> --model <model> --ratio 3:4
reroll generate "The lantern lights up" --kind video --provider <provider> --model <model> --async
reroll result <run_id> --output ./reroll-output
```

Use the selected model's supported parameters. For example, pass `--image` for image references or `--first-frame` for a video model that supports it. Use the same target for the Run ID and any retries. If submission status is unknown, retry with the original `--request-id` to avoid creating another Run. Generation, results and status work with the editor closed.

- `reroll canvases` lists accessible Smart Canvases. `reroll canvas <id-or-name>` reads one directly. `reroll canvas` uses the active editor's context when it has a clear focused Canvas.
- `reroll upload <file>` imports a local file into your private Agent media. `reroll media <media_id> --output <directory>` downloads media you can access. Use `--canvas <id-or-name>` when the file belongs to a specific Canvas.
- Live selection and the older MCP canvas run tools require the signed-in editor on that Canvas. If an action reports `no_editor_context`, have the user open the Canvas in the same account. Direct CLI runs use the Workspace queue and do not need MCP draft creation or readback.
