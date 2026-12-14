# Reroll Desktop

Electron ships Chromium with Reroll on macOS arm64 and Windows x64. The canvas
uses the verified team server and the web app's sign-in flow. An installed host
starts the Python runtime bundled in `Resources/backend-runtime` on macOS or
`resources/backend-runtime` on Windows. Members connect to their team host.

## Develop locally

Use Node.js 22.12 or newer. To run a host from source, set
`REROLL_DESKTOP_PYTHON` to the absolute path of a Python 3.12 interpreter
with the project's locked dependencies. The source launcher also supports the
checkout's `.venv` when it is configured for the checkout.

```sh
npm --prefix desktop ci
npm --prefix desktop exec -- install-electron
npm --prefix desktop start
```

Choose **Host edition** to serve a workspace or **Member edition** to connect
to an existing host. The canvas fills the window. Administrators can view and
copy the LAN address and restart the host under **Settings → Storage location**.
Use the native Reroll menu or the host tray for desktop settings. Installation
and account inheritance are described in the [desktop distribution guide](../docs/active/desktop-app.md).

## Local state and testing

State lives under `~/Library/Application Support/com.reroll.canvas/` on macOS
and `%LOCALAPPDATA%\com.reroll.canvas\` on Windows. It contains
`desktop-config.json`, the Chromium profile and session data, and the host's
`host-state/` and runtime log. Workspaces have their own storage location.

Use a disposable home and `REROLL_DESKTOP_DATA_DIR` for local tests. The override
also keeps Chromium cache, downloads, crash reports and temporary files in
the disposable profile. Set
`REROLL_DESKTOP_SKIP_LOGIN_ITEMS=1` to suppress startup registration,
`REROLL_DESKTOP_DISABLE_UPDATE_CHECK=1` to skip the startup GitHub release check, and
`INFINITE_CANVAS_LEGACY_INSTALLATIONS_ROOT` to a disposable fixture directory.
The desktop integration test expects the absolute path to a suitable Python
interpreter via `REROLL_DESKTOP_TEST_PYTHON`.

```sh
python3 scripts/build_desktop_backend.py --verify
REROLL_DESKTOP_TEST_PYTHON="$PWD/desktop/resources/backend-runtime/python/bin/python3" npm --prefix desktop test
```

On Windows, set `$env:REROLL_DESKTOP_TEST_PYTHON` in PowerShell to the absolute
path of `desktop/resources/backend-runtime/python/python.exe` before running
the same npm test command.

## Build a release

Build on the target platform with Python 3.12, uv, Node.js 24 and the platform
tools listed in the [desktop distribution guide](../docs/active/desktop-app.md).

```sh
npm --prefix desktop ci
python3 scripts/build_desktop.py --profile release --verify
```

Use `python` on Windows. The script prepares and verifies
`desktop/resources/backend-runtime`, builds in a temporary directory, and
archives the verified outputs under `desktop/dist/artifacts/`. On macOS,
`--verify` runs the backend directly from `Reroll.app` and checks the signed
copy in the DMG. On Windows, it runs the backend in the packaged payload. The
[CI workflow](../.github/workflows/desktop-release.yml) uses the [installer verification script](../scripts/verify_desktop_windows.ps1)
to install the NSIS package silently and administratively extract the MSI on its Windows runner.
It starts the bundled backend in both locations and verifies the runtime status
before uploading the installers.

`--bundles` selects `app` and `dmg` on macOS or `nsis` and `msi` on
Windows. `--profile debug` uses uncompressed packaging and
`desktop/dist/debug/`. `--skip-backend` reuses a prepared runtime from the
same source and dependency lock. For an existing runtime, run
`python3 scripts/build_desktop_backend.py --output <runtime-path> --verify-only --smoke-test`.
For a generated runtime that can be rebuilt, `--clean` removes its directory.

Installers and `Reroll.app.tar.gz` use SHA-256 over the file bytes. The
`.app` size sums regular-file bytes and the byte lengths of symlink targets.
Its SHA-256 covers the UTF-8 JSON Lines in `Reroll.app.sha256.jsonl`. The
inventory lists sorted relative paths, kinds, permission bits, file sizes and
file SHA-256 values or symlink targets. It does not traverse symlinks. Recompute
the inventory from an app bundle from the repository root.

```sh
PYTHONPATH=scripts python3 -c 'from build_desktop import app_inventory; from pathlib import Path; import sys; sys.stdout.buffer.write(app_inventory(Path(sys.argv[1]))[1])' "<release-dir>/Reroll.app" | shasum -a 256
```

See [third-party notices](../THIRD_PARTY_NOTICES.md) for bundled licenses.
