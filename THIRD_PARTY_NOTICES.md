# Third-party notices

This repository is a non-commercial derivative of
[`hero8152/Infinite-Canvas`](https://github.com/hero8152/Infinite-Canvas).
The repository-level [`LICENSE`](LICENSE) applies to this derivative source;
third-party components remain under the licenses named below.

## Bundled runtime components

| Component | Bundled path | Version / identity | License | Source |
| --- | --- | --- | --- | --- |
| Tailwind CSS Play CDN | `static/vendor/js/tailwindcss-cdn.js` | 3.4.17, SHA-256 `176e894661aa9cdc9a5cba6c720044cbbf7b8bd80d1c9a142a7c24b1b6c50d15` | MIT | [`cdn.tailwindcss.com/3.4.17`](https://cdn.tailwindcss.com/3.4.17) |
| Lucide | `static/vendor/js/lucide.js` | 1.16.0, SHA-256 `187a756625c5ce7499c207d1b0d1cf4e1ab95e3f666c7e0cd0fafc3e6842d040` | ISC; listed Feather-derived icons retain MIT | [`lucide@1.16.0`](https://unpkg.com/lucide@1.16.0/dist/umd/lucide.min.js) |
| three.js | `static/vendor/js/three-0.160.0.module.js` | r160 / 0.160.0 (esbuild-minified ESM), SHA-256 `a182d38cb700d7997f664af8a9a7b1a104c5d13eb2356058ad5320f4bdbef07f` | MIT | [`three@0.160.0`](https://unpkg.com/three@0.160.0/build/three.module.js) |
| Web Awesome | `static/vendor/webawesome/3.10.0/` | 3.10.0; archive and extracted-tree integrity recorded in its `release.json` | MIT | [`@awesome.me/webawesome`](https://www.npmjs.com/package/@awesome.me/webawesome/v/3.10.0) |

Full license texts are bundled under `static/vendor/licenses/`; Web Awesome
also retains the license shipped in its original package.

## Bundled fonts

| Font | Bundled path | License | Upstream |
| --- | --- | --- | --- |
| Inter | `static/vendor/fonts/inter-*.ttf` | SIL Open Font License 1.1 | [`rsms/inter`](https://github.com/rsms/inter) |
| JetBrains Mono | `static/vendor/fonts/jetbrains-mono-*.ttf` | SIL Open Font License 1.1 | [`JetBrains/JetBrainsMono`](https://github.com/JetBrains/JetBrainsMono) |
| Space Grotesk | `static/vendor/fonts/space-grotesk-*.ttf` | SIL Open Font License 1.1 | [`floriankarsten/space-grotesk`](https://github.com/floriankarsten/space-grotesk) |

The corresponding OFL texts are bundled under `static/vendor/licenses/`.

## Icons, provider marks, and service names

- The desktop app and transparent tray icons in `desktop/icons/` are derived
  from the project-owned `static/images/brand/logo.svg` under the repository's
  [license](LICENSE).
- Lobe Icons assets retain the MIT notice in
  `static/images/providers/LICENSE.lobe-icons.txt`.
- Names and logos for providers and services—including ChatGPT, Gemini,
  Midjourney, ModelScope, RunningHub, Volcengine, Jimeng, Doubao, Flux, Grok,
  and their respective marks—belong to their owners. They are included only
  to identify compatible services and are not licensed under this project's
  repository-level license. No endorsement or affiliation is implied.

If a bundled asset is missing from this notice, treat that as a release bug:
do not redistribute it until its source and license have been recorded or the
asset has been replaced with a project-owned fixture.

The media under `static/images/test/` and the placeholders under
`static/runninghub/thumbnails/` are project-owned synthetic fixtures; their
local README files record how they were created.

## Desktop application and build dependencies

Desktop runtime and build dependencies are pinned in
[`desktop/package-lock.json`](desktop/package-lock.json). The bundled desktop wordmarks
in `desktop/ui/` are copies of the project-owned light and dark brand assets
in `static/images/brand/`.

| Component | License | Source |
| --- | --- | --- |
| Electron | MIT | [Electron license](https://github.com/electron/electron/blob/main/LICENSE) |
| Chromium, Node.js, and other Electron runtime components | Various, as listed in the binary distribution | [Electron binary releases](https://github.com/electron/electron/releases) |
| `dns-packet` and `@leichtgewicht/ip-codec` | MIT | [dns-packet](https://www.npmjs.com/package/dns-packet), [ip-codec](https://www.npmjs.com/package/@leichtgewicht/ip-codec) |
| electron-builder | MIT | [electron-builder](https://github.com/electron-userland/electron-builder/blob/master/LICENSE) |

Release packages carry Electron's `LICENSE` and `LICENSES.chromium.html`
under `licenses/electron/` in the app resources. The DNS libraries keep their
MIT license texts under `licenses/dns-packet/` and `licenses/ip-codec/`.
On macOS these paths start at `Reroll.app/Contents/Resources/`. On Windows
they start at `resources/` next to `Reroll.exe` in either installer. Keep these
notices with the packages when redistributing them. The Python license and
attribution files listed below are in the same resources directory.

## Self-contained desktop backend

The desktop runtime includes CPython 3.12.16 from Astral's pinned
[`20261211` python-build-standalone release](https://github.com/astral-sh/python-build-standalone/releases/tag/20261211).
CPython is covered by the Python Software Foundation license and accompanying
historical notices. The standalone build project is MPL-2.0. The app retains
the interpreter's own `LICENSE.txt` and the upstream license collection for
native components such as OpenSSL, libffi, SQLite, Expat, Tcl/Tk and the
compression libraries under `backend-runtime/licenses/python-build-standalone/`.
The archive and source license collection are verified against the hashes
in [the backend build script](scripts/build_desktop_backend.py).

Python wheels are selected from [PyPI](https://pypi.org/) using
[`requirements.lock.txt`](requirements.lock.txt) and its hashes. Their
upstream license and notice files remain alongside the packages, including
NumPy, SciPy, Numba/LLVM, Pillow, cryptography and ONNX Runtime. FlatBuffers
omits its license from the wheel. The pinned [Apache-2.0 license from its source
tag](https://github.com/google/flatbuffers/blob/v25.12.19/LICENSE) is included
under `backend-runtime/licenses/flatbuffers-25.12.19/`. On macOS, the build
removes obsolete absolute library search paths from the wheels and ad-hoc
signs the affected binaries. Windows also carries
the redistributable Microsoft Visual C++ and OpenMP DLLs required by ONNX
Runtime and Numba alongside the interpreter. Their platform and file hashes
are recorded under `backend-runtime/licenses/microsoft-vc/`. See the
[Microsoft redistribution terms and REDIST list](https://learn.microsoft.com/en-us/cpp/windows/redistributing-visual-cpp-files).

The npm CLI, electron-builder, and uv are build tools.
