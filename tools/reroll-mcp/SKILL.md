---
name: reroll
description: Use for Reroll onboarding, Canvas nodes, Workspace history, image creation, masked repairs, layered PSDs, video, and downloads. Choose models and settings for the requested deliverable using the connected Reroll service.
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

Keep the user's service and Workspace. Check `reroll doctor --json` and `reroll targets` if uncertain. Use `--target` for one command or `REROLL_TARGET` for one shell. `reroll use <name|url|port>` changes the saved default. Confirm the MCP server points to the same Workspace before mixing tools.

### Choose the work surface

- **CLI** for history, local files, direct image or video runs, masked repairs, layered PSDs, status and downloads. These work with the editor closed. Use `reroll canvases` and `reroll canvas <id-or-name>` to inspect a known Canvas.
- **MCP** for selected nodes, node references, draft placement, task changes and local repairs in a Canvas. Resolve the target first. For a copied node reference use `read_node_reference`. For a live selection use `get_selection`. For several directions on a Canvas, place distinct drafts side by side. Preview `create_generation_tasks` with `dry_run=true`. For edits, read `get_generation_task` first and use that revision with `update_generation_task`. Save only the requested drafts or changes and read them back. Use `run_tasks` only when generation was requested. Live selection and running Canvas tasks require the signed-in editor on that Canvas.
- **Both** when reusing team work on a Canvas. Search via CLI, then author there via MCP. Respect a specific tool request. If the chosen tool lacks a required setting, explain the alternative before switching. Do not create a Canvas or run a paid job for a request to plan, compare settings or prepare drafts.

### Select the model and inputs

1. Before creating, search relevant team examples with `reroll search "ceramic lantern" --kind solutions --succeeded-only --json`. Use `--kind prompts` or `--kind assets` for saved prompts or media. Narrow with `--media-kind`, `--model` or `--canvas-id`. Preserve the user's exact prompt. Reuse a fitting result's full `recipe.prompt`, provider/model IDs, `recipe.params` and ordered `references` only where compatible.
2. Read `reroll models --kind image --json` or MCP `list_models` and `get_model_capability`. For direct CLI/MCP runs, you may omit `--provider` / `provider_id` (or pass `auto`) with a logical model name (such as `gemini-nano-banana-3` or `gpt-image-2.6-sunburst`) so Reroll automatically routes by priority, filters out providers lacking requested capabilities (like `4K` or transparent background), and falls back on rate limits or upstream failures; pass an explicit provider ID when you need to lock a specific channel. Always check `image.generate` for text alone and `image.edit` for references, and verify input limits, allowed parameter values, count, format and transparency together. A listed field or an unknown capability is insufficient evidence of support. Prefer confirmed compatible choices, then relevant successful team results, consistency with the project and cost. Do not invent prices, speed, text accuracy or identity guarantees.
3. Honor explicit choices. If a required setting and a named model conflict, pause before spending. Explain the conflict and offer a compatible model or a specific compromise. Never silently change the model, crop, drop references or downgrade the requested size. For an unusual but valid choice, follow the user's preference.
4. For a local change preserve framing, scale and unaffected details. Prefer a masked repair where available. When borrowing style only, choose framing for the new use. Keep reference order and distinguish subject, composition and style. Ask briefly if roles are unclear or if switching orientation could require cropping versus extending the frame.

### Infer image settings from the brief

Use these defaults only when the user and project leave a choice open. Ask only about decisions that will materially change composition, cost or fidelity. State consequential assumptions briefly.

| Use | Starting composition |
| --- | --- |
| Icon, inventory item, sticker or avatar | 1:1, center the silhouette with roughly 10–15% clear space on each edge. |
| Mobile launch screen or vertical video cover | 9:16, clear of interface overlays. |
| Portrait poster | 3:4 or 2:3. Leave room for titles and credits. Keep exploratory art text-free unless copy was requested. Preserve exact supplied text and check spelling. |
| Desktop banner or hero | Use the slot's ratio, otherwise 16:9. Offset the subject to leave room for copy. |
| Edit a reference | Preserve its ratio. CLI `--ratio auto` requires exactly one image and can snap to a supported ratio. With multiple images specify a ratio explicitly. |

- **Resolution and quantity.** Start at 1K for exploration, 2K for routine delivery and 4K for requested large masters, close crops or print when justified by final pixels. Check actual tiers for this operation. A tier does not promise exact dimensions or native rendering. Default to one output for a specific edit or final. For “a few directions” propose three distinct 1K variations. Respect `count.maximum`. For costly, open-ended batches suggest proofing one direction before scaling up. Never add unrequested variants or upscale automatically.
- **Background.** Prefer transparent PNG for isolated UI overlays, cutouts and stickers. A desktop app icon, a glass object or the word PNG alone does not imply a transparent background.
- **Direct output.** Check for `transparent` in `direct_run.background`. On older servers check `parameters.background.values` instead. CLI uses `--background transparent` (alias `--transparent-png`). MCP `generate_image` accepts `background="transparent"` in `params`. Both use the same direct Run.
- **Canvas drafts.** Use only fields listed in `authoring.parameters`, such as `aspect_ratio`, `resolution_tier` and `count`. Choose `background="transparent"` when available or `transparent_png=true` if its allowed values include true. The Canvas switch alone does not guarantee direct output support.
- If transparency is required and unavailable, propose a compatible model first. Offer a contrasting solid matte and separate removal only if feasible and accepted. Warn about halos or lost detail on glass, smoke, glows and soft shadows. A prompt, checkerboard or PNG extension cannot establish transparency. Check `outputs[].has_transparency` and review edges on light and dark backgrounds where possible. If missing, verify the pixels independently or report transparency as unverified. If false, report the mismatch without automatically paying for a retry.

### Repair a local area in four steps

When the user says “修复多余手指” (fix extra fingers), use `reroll repair` with a model whose
`image.edit` supports binary masks. The default is `gemini-nano-banana-3` with automatic routing.
You locate and verify the hand. The server draws the selection. Grid and preview commands upload
to the connected Workspace without invoking a generation model.

1. **Locate.** Open the source and the PNG from `reroll repair --image portrait.png --grid-only --json`.
   Read the top-left origin and the 0..1000 scales. If the hand is small, repeat with
   `--crop 500,400,850,800`. The zoom keeps the original coordinates. Use values from the actual image.
2. **Select and describe.** Include the whole hand, wrist junction, object contact and room for shadows.
   Start with a loose `--box 610,490,740,640 --expand 12`. Repeat shapes for a union or use a quoted
   `--polygon '610,490;740,520;720,640;600,610'`. Expansion uses source pixels. For tighter control,
   `--rect x,y,w,h`, `--ellipse cx,cy,rx,ry` and a polygon with a `px:` prefix use pixels.
   If given a mask, use `--mask mask.png` alone. It must be opaque, same size and strictly black
   (preserve) and white (edit). Turn a conversational request into a positive description of the
   intended anatomy, pose, grip and light. Preserve any exact prompt the user supplied.
3. **Inspect the overlay.** Run the preview below and open the returned file. Confirm the red area
   covers all fingers and contact points while leaving the face and key details untouched. Adjust
   and preview again if needed. Resolve ambiguity with the user before spending.
4. **Submit and verify.** For an authorized edit, reuse the checked source, prompt, model and selection,
   removing `--dry-run --preview-mask hand-check.png`. Request `--psd` for an editable patch when needed.
   Open the downloaded PNG. Check finger count, occlusion, edges, lighting and unchanged surroundings
   against the original. Report any remaining defect and avoid automatic paid retries.

```sh
reroll repair "A relaxed hand with five anatomically correct fingers naturally gripping the cup, warm light from the left and soft contact shadows" --image portrait.png --box 610,490,740,640 --expand 12 --dry-run --preview-mask hand-check.png --json
```

The first `--image` is the opaque source. Repeat it for references. The service handles native mask
sizing and composites each patch at the original size. Omit ratio, resolution and background flags.

### Deliver an editable PSD

Check `operations["image.layer_decomposition"].media_contract.layer_decomposition_mode`.
Use the approved final PNG as the single input. Preview settings with `--dry-run` before generating.

- **Prompt** — `reroll layers "Separate the person, cup and background" --image final.png --dry-run --json`.
  Nano Banana 3 needs a prompt. Describe the desired stack. Layers span the full image. Choose 1K or
  2K (default) and `--thinking-level minimal`, `medium` or `high` (default).
- **Regions** — `reroll layers --provider apimart --model seedream-5-0-pro --image final.png --dry-run --json`.
  Instructions are optional. Choose auto, 1K, 1.5K or 2K (default). Omit thinking level.

Remove `--dry-run` for authorized generation. Deliver the PSD by default. For cutouts, animation
or inspection, add `--save-layers` to download the base, transparent PNGs and JSON. Check names,
stacking order, edges and placement. Position region layers using their manifest `bbox` before
comparing them with the composite. A transparent PNG needs a full-size binary mask conversion
before reuse in `repair`. For either command, use `--async` and `reroll result <run_id>` on the same
target. Add `--psd` for a prior repair or `--save-layers` for a prior decomposition without regenerating.

### Submit and verify

Use `reroll media <media_id> --canvas <canvas_id> --output ./references` for accessible Canvas references with a `download_url`. Pass local files in order with repeated `--image`. `reroll upload <file>` imports private Agent media. Keep MCP local file access restricted.

For example, to **check** a transparent inventory icon without uploading or generating, substitute exact model IDs from the current catalog.

```sh
reroll generate "Purple potion bottle" --kind image --provider <provider> --model <model> --ratio 1:1 --resolution 2K --background transparent --n 1 --dry-run --json
```

For `generate` with images, `--dry-run` checks local inputs and advertised settings only. A `validated` result does not prove provider availability or quality. Omit it to submit an authorized run. Use `--quality` and `--thinking-level` only for supported choices. For video check `reroll models --kind video --json` and use the supported `--image`, `--video`, `--audio`, `--first-frame` or `--last-frame` inputs.

```sh
reroll generate "The lantern lights up" --kind video --provider <provider> --model <model> --async
reroll result <run_id> --output ./reroll-output
```

Keep the target and Run ID. On uncertain submission, retry the original request with the same `--request-id` to avoid duplicates. Verify downloaded dimensions, count and required transparency. Report the actual settings and saved paths or Canvas nodes. Distinguish preflight, saved drafts, pending runs and completed outputs.
