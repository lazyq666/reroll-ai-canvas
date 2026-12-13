# Tests

The default deterministic suite is Python `unittest`:

```bash
.venv/bin/python -m unittest discover -s tests
```

The style ratchet runs as part of `python3 scripts/lint_repo_contracts.py`.
Its lexical scope, spacing grid and optional-property rules are documented in
`scripts/style_contracts.py`; focused regression cases live in
`tests/test_repo_contracts_lint.py`. `scripts/style-contracts-baseline.json`
records existing declarations by file, selector, property, value and occurrence
count, with the initial commit recorded separately. Remove retired entries when
fixing stock. Do not raise counts or replace entries to admit new violations.
CI requires zero excess allowances: stale identities and unused multiplicity
fail alongside new violations, so removing one cannot fund another.
Palette definitions in `design-tokens.css` and pinned vendor code have separate
owners; component defaults, runtime definitions and optional fallbacks are
recognized without excluding entire application files. Legacy catalog runtime
style fields are checked too, while source-evidence quotations are not.

For reproducible measurements, run `python3 scripts/style_contracts.py --metrics`
or pass `--root /path/to/snapshot`. CSS bytes/lines cover direct `static/css/*.css`
files; IC stylesheet lines count occupied physical lines of extracted CSS in
`static/js/infinite-canvas-ui/**/*.js`, excluding JS and inline attributes.
Repeated selector-class occurrences, `::part()` selectors, native button tags
and inline writes are inventory counters, not automatic removal targets.
CSSOM write sites include direct assignments, `cssText +=`, `setProperty` and
`Object.assign(element.style, {...})` (one write site per call), with comments
and ordinary strings excluded. Stylesheet sinks take priority over property-like
selector prefixes such as `ic-input::part(base)`. Legal multiline expressions are preserved;
ASI-terminated assignments stop at the next statement. Every violation belongs
to exactly one `by_scope` bucket, including `other_static`.

Theme preference, first-paint bootstrap and frame propagation contracts are in
`tests/test_theme_contract.py` and `tests/theme_contract_test.cjs`. The rendered
theme is the root `data-ui-theme` attribute; the shared token layer supplies
`color-scheme` and `light-dark()` values. Vendor CSS lives in the lower `vendor`
layer; unlayered page rules retain their priority during incremental migration.
The classic-canvas compatibility sheet is loaded only by its retired live-catalog
fixture context. Its production asset-graph exclusion and zero style debt are
checked by the theme contract suite; historical previews remain available.

JavaScript state and contract tests use the pinned Node.js development
dependencies:

```bash
npm ci
npm test
```

## Shell navigation

Shell navigation is covered by the T30 server/test pair below and the full-stack E2E suite.

## Browser tests

`node --test tests/smart_canvas_batch_browser_smoke.cjs` opens Smart Canvas
with two mock image models and an editable canvas. For manual testing, run
`SMART_CANVAS_PORT=0 SMART_CANVAS_BATCH_FIXTURE=1 python3.12 tests/smart_canvas_manual_server.py`
and open the printed URL. Select **Reference set** and click **Batch images**,
or right-click an empty part of the canvas and choose **Batch images**.
The card contains the inputs, model and size pickers, and run controls.
Add a second model to **Reference set** for model partitions. Switch to
**Together** for two varying inputs, or keep **Per image** and set two copies
for four varying inputs. With only one varying input, results stay in a column.
Its wires, configuration and results survive refresh until the fixture restarts.
Use `id=canvas-batch-wiring-mock` to connect four separate source nodes, or
`id=canvas-batch-legacy-mock` to run a saved splitter and loop.

`node --test tests/smart_canvas_batch_live_browser_smoke.cjs` uses the real
local application, a temporary SQLite workspace, and two loopback providers.
It checks manual connections at 1440×900 and 390×780, duplicate model names
across providers, generation parameters, batch placement, persistence and
node editing. It also checks native batch partitions, retry, cancellation, and
one-step undo while a provider response is still pending.
Both suites support `PYTHON`, `SMART_CANVAS_BROWSER` and a
`SMART_BATCH_SCREENSHOTS` output directory. The live suite needs the locked
Python dependencies. Neither suite needs provider credentials.

`node --test tests/smart_canvas_usability_browser_smoke.cjs` opens the production
Smart Canvas against mocked browser routes. It covers the add menu and empty
canvas, shortcuts and selection, connection gestures, Image Studio draft
confirmation, simultaneous alert and toast feedback, and log recovery.

`node tests/nano_banana_3_browser_smoke.cjs` checks the production Canvas with an
intercepted catalog and upload. It covers Gemini and HTTP relay submissions,
switching between prompt and region-based decomposition, and the repair brush's
full-resolution binary PNG. It uses Chrome (or `SMART_CANVAS_BROWSER`) without
provider credentials or calls.

`node tests/image_group_interaction_browser_smoke.cjs` serves the production
Smart Canvas through isolated Playwright routes and uses its transient review
session. It checks Image group thumbnail selection in Light/Dark and Chinese/English,
Delete/Backspace scope, far-view selection across zoom changes, whole-node
deletion, and ten-image splitting against standalone import sizes, order, the
shared 64-unit node gap and serialized reload. It needs Chrome
(or `SMART_CANVAS_BROWSER`) but no server, credentials or Workspace writes.
The transient session does not exercise server-backed save or Undo/Redo.

Files ending in `_browser_smoke.cjs` are targeted acceptance gates rather than
one globally runnable suite. Many start their own temporary server. Tests that
exercise a complete page may instead use a paired preview server in another
terminal:

| Preview server | Browser test |
| --- | --- |
| `canvas_list_content_management_browser_app.cjs` | `canvas_list_content_management_browser_smoke.cjs` |
| `t21_canvas_list_browser_app.cjs` | `t21_canvas_list_browser_smoke.cjs`, `canvas_list_viewport_interaction_browser_smoke.cjs` |
| `t30_studio_shell_browser_app.cjs` | `t30_studio_shell_browser_smoke.cjs` and the Studio Shell issue regressions |

For example:

```bash
npx playwright install chromium
node tests/t30_studio_shell_browser_app.cjs
```

Then, in another terminal:

```bash
SMART_CANVAS_BROWSER="$(node -e "process.stdout.write(require('playwright').chromium.executablePath())")" \
  node tests/t30_studio_shell_browser_smoke.cjs
```

The core public-component browser contract is automated in GitHub Actions. Run
it locally with:

```bash
IC_BROWSER_BIN="$(node -e "process.stdout.write(require('playwright').chromium.executablePath())")" \
  IC_RUN_BROWSER_TESTS=1 \
  .venv/bin/python -m unittest tests.test_infinite_canvas_ui_core
```

Live Provider, migration, multiplayer, performance, visual, and human gates
remain opt-in because they require credentials, existing data, controlled
hardware, or visual judgment. The relevant Current or Active specification
defines when one of those gates is required.

The self-contained LAZ-61 presence regression needs no existing accounts or
Provider credentials:

```bash
node tests/realtime_presence_browser_smoke.cjs
node tests/realtime_presence_live_browser.cjs
```

The live test starts `realtime_presence_live_app.py` on loopback port 18861,
creates seven accounts in a temporary instance, and opens eight isolated
browser sessions. It checks 60 seconds of application heartbeats, account-level
deduplication, ten real reconnect cycles, stable avatar images and an open
overflow list, and unchanged Canvas Revision during the Presence exercise.
The server, accounts and workspace are removed on exit. `PYTHON`,
`SMART_CANVAS_BROWSER` and `PRESENCE_LIVE_PORT` override local executables/port;
`PRESENCE_LIVE_STEADY_MS` and `PRESENCE_LIVE_CHURN_ROUNDS` adjust repetition.
This regression does not replace the original Canvas or two-device LAN gates.

The large-Canvas sync regression uses the full application with a temporary
SQLite workspace, a 212-node snapshot larger than 16 MiB, and two real browser
pages. It verifies initial delivery, a first no-op acknowledgement, concurrent
local/remote edits, explicit reconnect, duplicate acknowledgement and three
application heartbeats without unexpected closes or repeated saves:

```bash
node --test tests/smart_canvas_noop_ack_regression.cjs
node tests/canvas_sync_large_browser_smoke.cjs
```

`canvas_sync_large_live_app.py` creates its fixture on an ephemeral loopback port;
the browser runner cleans up the server and temporary workspace on exit. It has
no Provider configuration and blocks generation requests. `PYTHON` and
`SMART_CANVAS_BROWSER` select the local executables. The fast no-op tests obtain
real SQLite/CanvasSync replies from `canvas_noop_ack_fixture.py`; no live service,
account or existing Canvas is needed. Connection Manager tests separately retain
slow-client byte/count limits while a large initial snapshot is in flight.

## Committed-snapshot readiness

Use Python 3.12 and Node 24 for the release candidate and follow the
Public readiness contract.
A working-directory test result does not verify a commit with omitted files.

```bash
python3.12 scripts/public_readiness.py snapshot HEAD --base origin/main --output /tmp/readiness.json
```

`--base` must identify the previous main commit. Commit the release version pair
before running this command. Each group gets a disposable full-history copy and
fresh locked dependencies. Staged, unstaged and untracked files stay in the
development directory. Only metadata reports survive; command IDs, exit codes and safe test/file/line
diagnostics identify which check needs a targeted local rerun. Remote reruns
must include all jobs so the final gate has evidence from the same attempt. Empty or wholly skipped suites fail;
the deterministic suite retains its documented optional gates. Functional
collaboration regressions use controlled measurement inputs to test latency
limits; live networking, timeouts and the separate performance gates use real clocks.
On macOS, the core browser uses a mock keychain like Playwright so an isolated
home directory does not stall navigation while initializing system credentials.

Local failure-injection tests run without GitHub or dependency downloads:

```bash
python3.12 -m unittest tests.test_readiness_delivery
```

The shared inventory is `scripts/readiness/manifest.json`. Changes to that
inventory, workflow, or ruleset require behavioral acceptance, including remote
cancellation/refusal experiments in an isolated acceptance repository. Production
completion also needs a green PR, the final main push result and effective rule
readback; local fixtures cannot substitute for those gates.

## Frontend cache upgrades

Run `ASSET_TEST_PYTHON=.venv/bin/python node tests/frontend_cache_upgrade_browser.cjs`
after installing locked Python/Node dependencies and Playwright Chromium. This
self-contained fixture starts its own temporary service, uses real HTTP cache
and WebSockets, and checks old-cache upgrade behavior with fixed generation
results. It does not require the application server or paid model access.
The required Public readiness browser group runs it automatically. Generator
contracts and the read-only resource inventory are covered by
`python -m unittest tests.test_frontend_assets` and
`python scripts/sync_frontend_assets.py --check`.

Run `ASSET_TEST_PYTHON=.venv/bin/python node tests/frontend_update_browser.cjs`
for the long-open-page update prompt. It checks normal reload with cache enabled,
acknowledged Canvas saves, offline/generation/save-timeout guards, snoozing,
independent browser sessions, parent/child coordination, keyboard, languages and
themes. The compact notice also checks no modal backdrop or focus takeover,
background controls, green notification dot, navigation-map clearance, close snoozing
and narrow-window layout. Screenshots are written to `/tmp/frontend-update-light.png` and
`/tmp/frontend-update-dark.png`. `IC_BROWSER_BIN` can select an installed Chromium
browser. `python -m unittest tests.test_frontend_update_api` verifies the real
authenticated version API across admin and designer accounts.

### Canvas loading feedback

Run `node tests/canvas_list_loading_browser.cjs` for mutually exclusive loading,
empty, access and failure states on the real Canvas list, including delayed project
responses, refresh, project switching and Chinese/English updates. Set
`CANVAS_LIST_LOADING_SCREENSHOT` to save the pending-state screenshot.
Run `node tests/issue_195_smart_canvas_opening_browser_smoke.cjs` for progressive
Canvas opening, including stable loading position/size across phases and matching
static/animated brand bounds when the shared UI module arrives.

Run `node tests/canvas_opening_shell_browser.cjs` for the complete App Shell →
Canvas list → Smart Canvas path with both expanded and collapsed navigation.
It measures the brand indicator and iframe bounds from Boot through readiness,
then verifies that returning to the list preserves the sidebar preference.
`node tests/canvas_opening_shell_browser.cjs --serve` exposes the same real-page
fixture for the Chrome browser plugin; the hidden `#openingShellResult` output
contains the measured bounds and pass/fail verdict after opening the fixture Canvas.

## Workspace handoff

`.venv/bin/python -m unittest tests.test_workspace_handoff tests.test_workspace_handoff_http`
checks snapshot consistency, WAL, failure retention, occupation/startup gates, real Store shutdown,
conflict listing, verified archival, stale confirmation, sync replacement retention and recovery permissions.
Stopped-session cleanup covers byte-identical recommendations, node differences, explicitly selected
copy removal with verified backups, forbidden paths, WAL blockers, backup failures and cancellation/stop ordering.
`node tests/workspace_handoff_browser.cjs` checks the production handoff page with controlled HTTP
responses, language switching, themes, keyboard and narrow-window states. Real two-device OneDrive
acceptance remains a separate gate in the spec.

## End-to-End (E2E) core user flows

Full-stack Playwright E2E tests for Reroll's 10 core user journeys live under
`tests/e2e/` (see `tests/e2e/FEATURE_MAP.md` for the full flow matrix):

```bash
npm run test:e2e
npm run test:e2e:list
node tests/e2e/run_e2e.cjs --flow=ai-generation-e2e,realtime-collaboration
```

Each flow launches a disposable FastAPI + SQLite + WebSocket server
(`tests/e2e/e2e_live_app.py`) with a local deterministic OpenAI-compatible mock
provider, so no existing workspace data, credentials, or paid AI calls are used.
Failures automatically capture full-page screenshots, console/network errors,
and server logs into `<os.tmpdir()>/reroll-e2e-artifacts/`.
