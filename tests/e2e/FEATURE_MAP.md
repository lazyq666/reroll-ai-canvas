# Reroll AI Canvas — Core E2E Feature Map

This suite tests Reroll end-to-end as a real user in Playwright Chromium against a
disposable full-stack instance (`tests/e2e/e2e_live_app.py`: real FastAPI backend +
temporary SQLite workspace + real WebSocket realtime collaboration + local
deterministic mock AI provider). It never touches your real workspace, credentials,
or paid upstream AI providers.

## Quick commands

```bash
# Run all 7 core user flows
npm run test:e2e

# List available flows
npm run test:e2e:list

# Run specific flow(s) only
node tests/e2e/run_e2e.cjs --flow=ai-generation-e2e,realtime-collaboration

# Capture milestone screenshots for every flow (not just on failure)
npm run test:e2e:screenshots

# Watch the real Chromium window while tests run
REROLL_E2E_HEADED=1 node tests/e2e/run_e2e.cjs --flow=canvas-authoring-persistence
```

## Core flow coverage

| # | Flow ID | User journey & acceptance assertions | Spec file |
| --- | --- | --- | --- |
| 1 | `onboarding-auth` | Fresh `/setup` wizard creates admin & workspace, skips providers, enters Reroll; unauthenticated `/` redirects to `/login`; bad password shows `#login-error`; Designer self-registers; Admin approves in Account Management and logs out; approved Designer signs in and receives `403` on `/api/admin/accounts`. | `tests/e2e/flows/01_onboarding_auth.cjs` |
| 2 | `studio-projects-canvases` | Signed-in user creates a new project in the sidebar, creates a Smart Canvas inside it, opens Smart Canvas and verifies title, returns to Canvas List, moves the canvas to Trash via card menu + confirmation dialog, restores it from Trash, and verifies survival across full page reload. | `tests/e2e/flows/02_studio_projects_canvases.cjs` |
| 3 | `canvas-authoring-persistence` | Inside Smart Canvas, right-click creates a Prompt node and edits text, uploads a real PNG via `#fileInput`, creates a Frame (`分区`), runs real keyboard Undo (`Cmd/Ctrl+Z`) and Redo (`Cmd/Ctrl+Shift+Z`) over realtime commits, and confirms all nodes + loaded image survive a full browser reload. | `tests/e2e/flows/03_canvas_authoring_persistence.cjs` |
| 4 | `ai-generation-e2e` | Creates a generation node in Smart Canvas, enters a prompt in `#promptInput`, clicks `#runBtn` to submit `POST /api/canvas-image-tasks`, completes generation via the local deterministic OpenAI-compatible stub provider (zero cost), confirms the stub received the prompt, and verifies the rendered image persists across reload. | `tests/e2e/flows/04_ai_generation_e2e.cjs` |
| 5 | `realtime-collaboration` | Admin and approved Designer open the same shared Smart Canvas in two isolated browser contexts simultaneously; both see `#presenceMembers`; Admin creates/edits a prompt and Designer receives it live without reload; Designer replies with a second prompt and Admin receives it live; both reload and see identical merged state. | `tests/e2e/flows/05_realtime_collaboration.cjs` |
| 6 | `share-readonly-revoke` | Admin uploads an image to a canvas, creates a read-only share link from the Canvas List card menu, and opens `#canvasSharePopover`; an unauthenticated guest opens `/share/<token>`, sees the canvas title and rendered image, and is rejected (`401`/`403`) on `DELETE`; Admin revokes the link with confirmation and guest reload is blocked (`404` / `#share-error`) with zero canvas nodes rendered. | `tests/e2e/flows/06_share_readonly_revoke.cjs` |
| 7 | `libraries-and-batch` | Publishes a canvas image to Workspace Asset Library and creates a Prompt Library template, verifying both open from the real Smart Canvas dock buttons; then runs the full Batch Generation flow (`/static/online.html`) with 2 prompt variants -> task preview table -> batch submission -> 2 rendered output images in `#batchResultGallery`. | `tests/e2e/flows/07_libraries_and_batch.cjs` |

## Failure evidence & artifacts

Every failure automatically saves evidence **before** closing browser tabs to
`<os.tmpdir()>/reroll-e2e-artifacts/<timestamp>/` (or `$REROLL_E2E_ARTIFACTS_DIR`):

- Full-page PNG screenshot(s) for each open browser page
- `failure-evidence.json` containing the error stack, active URLs, `pageerror` / console errors, HTTP `>= 400` responses, and the tail of FastAPI server logs
- `summary.json` with per-flow pass/fail status and duration

## Keeping E2E tests in sync

- When adding or changing a major user flow, update the corresponding flow script under `tests/e2e/flows/` and this table in the same change.
- Never point E2E tests at production workspaces or live paid API keys; extend `tests/e2e/e2e_live_app.py` for new mock upstream capabilities.
