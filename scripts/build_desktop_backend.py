"""Build and verify the desktop app's portable Python runtime."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import re
import shutil
import socket
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.request
import uuid
from contextlib import contextmanager
from datetime import date
from pathlib import Path, PurePosixPath


ROOT = Path(__file__).resolve().parents[1]
RUNTIME_PATH = Path("desktop/resources/backend-runtime")
DEFAULT_OUTPUT = ROOT / RUNTIME_PATH
DOWNLOADS = ROOT / "desktop/dist/.downloads"
MANIFEST = ".reroll-backend-runtime.json"
PYTHON_VERSION = "3.12.16"
PBS_RELEASE = "20261211"
PBS_COMMIT = "8e4de408f39222dad5101bdc04cf8bab9e8e49b5"
PBS_RELEASE_URL = (
    "https://github.com/astral-sh/python-build-standalone/releases/download/" + PBS_RELEASE
)
# SHA-256 published for the two native build targets on the immutable release.
PYTHON_SHA256 = {
    "aarch64-apple-darwin": "3bd0bed8be496ce15ab7cd4e6d0426a43d72c238c3e101a618f078b8204ce937",
    "x86_64-pc-windows-msvc": "7e10570ab4d0c7b21560f86ddf8b2214f4192a9ec4428c57b8250adab68755cd",
}
SOURCE_SHA256 = "b8f4c41d7af038fff8ca05b7486b25e98c3360bc5586b0395e3660805bd6dd49"
FLATBUFFERS_LICENSE_SHA256 = "cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30"
PROJECT_FILES = ("VERSION", "LICENSE", "THIRD_PARTY_NOTICES.md", "requirements.lock.txt")
PROJECT_DIRS = ("backend", "static", "resources")
OPTIONAL_TOOLS = "tools/reroll-mcp"
EXCLUDED_NAMES = {
    ".aws", ".cache", ".codex", ".coverage", ".ds_store", ".env", ".git", ".git-credentials",
    ".hg", ".idea", ".lock", ".ssh",
    ".mypy_cache", ".netrc", ".npmrc", ".pypirc", ".pytest_cache", ".ruff_cache",
    ".scratch", ".svn", ".test-venv", ".venv", ".vscode", "__pycache__", "credentials",
    "assets", "data", "desktop.ini", "global_config.json", "history.json", "host-state",
    "id_ed25519", "id_rsa",
    "instance-state", "local-state", "logs", "node_modules", "openai-gpt-account-auth.json",
    "secrets", "thumbs.db", "venv",
}
EXCLUDED_SUFFIXES = {
    ".db", ".egg-info", ".icapi", ".jks", ".key", ".keystore", ".log",
    ".p12", ".pem", ".pfx", ".pyc", ".pyo", ".sqlite", ".sqlite3", ".swp",
}
TEST_PACKAGES = {"llvmlite", "numba", "numpy", "scipy"}
CACHE_NAMES = {"__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache"}
WINDOWS_CRT = ("msvcp140.dll", "msvcp140_1.dll", "vcruntime140.dll", "vcruntime140_1.dll")
WINDOWS_OPENMP = "vcomp140.dll"
MACHO_MAGIC = {bytes.fromhex(value) for value in (
    "feedface", "feedfacf", "cefaedfe", "cffaedfe", "cafebabe", "bebafeca", "cafebabf", "bfbafeca",
)}
MACHO_COMMAND = re.compile(
    r"^\s+cmd (LC_[A-Z_]+)\s+cmdsize [0-9]+\s+(?:name|path) (.+?) \(offset [0-9]+\)",
    re.M,
)


class BuildError(RuntimeError):
    """An input or build result did not meet the desktop runtime contract."""


def native_target(system=None, machine=None):
    system = system or platform.system()
    machine = (machine or platform.machine()).lower()
    if system == "Darwin" and machine in {"arm64", "aarch64"}:
        return "aarch64-apple-darwin"
    if system == "Windows" and machine in {"amd64", "x86_64"}:
        return "x86_64-pc-windows-msvc"
    raise BuildError(f"Unsupported native platform: {system} {machine}; use macOS arm64 or Windows x64")


def python_paths(root: Path, target: str) -> tuple[Path, Path]:
    home = root / "python"
    if target == "x86_64-pc-windows-msvc":
        return home / "python.exe", home / "Lib/site-packages"
    return home / "bin/python3", home / "lib/python3.12/site-packages"


def excluded(path: Path) -> bool:
    name = path.name.lower()
    return (
        name in EXCLUDED_NAMES
        or name.startswith((".coverage.", ".env.", "._", "_self_restart."))
        or path.suffix.lower() in EXCLUDED_SUFFIXES
        or name.endswith((".sqlite-wal", ".sqlite-shm", ".sqlite3-wal", ".sqlite3-shm", "~"))
    )


def python_cache(name: str) -> bool:
    return name in CACHE_NAMES or name.endswith((".pyc", ".pyo"))


def is_link(info: os.stat_result) -> bool:
    return stat.S_ISLNK(info.st_mode) or bool(
        getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
    )


def physical_path(path: Path) -> Path:
    path = path.expanduser().absolute()
    if ".." in path.parts:
        raise BuildError(f"Use a path without parent traversal: {path}")
    # macOS exposes these system directories through well-known aliases.
    if sys.platform == "darwin" and len(path.parts) > 1 and path.parts[1] in {"tmp", "var"}:
        alias = Path(path.anchor, path.parts[1])
        actual = Path("/private", alias.name)
        if alias.resolve(strict=True) == actual:
            path = actual.joinpath(*path.parts[2:])
    for entry in (*reversed(path.parents), path):
        try:
            info = entry.lstat()
        except FileNotFoundError:
            continue
        if is_link(info):
            raise BuildError(f"Linked paths are unsafe here: {entry}")
        if not stat.S_ISDIR(info.st_mode):
            raise BuildError(f"Expected a directory: {entry}")
    return path


def build_output(path: Path, project: Path = ROOT) -> Path:
    output = physical_path(path)
    default = project / RUNTIME_PATH
    artifact_parents = (
        project / "desktop/dist", project / ".scratch", project / "build", project / "dist",
    )
    if (
        output == Path.home().resolve()
        or output == project
        or output in project.parents
        or (output.is_relative_to(project) and output != default
            and not any(parent in output.parents for parent in artifact_parents))
    ):
        raise BuildError(f"Choose a dedicated runtime output directory: {output}")
    return output


@contextmanager
def runtime_lock(requested: Path):
    output = build_output(requested)
    output.parent.mkdir(parents=True, exist_ok=True)
    path = output.with_name(f".reroll-lock-{output.name}.lock")
    if os.path.lexists(path):
        info = path.lstat()
        if is_link(info) or not stat.S_ISREG(info.st_mode):
            raise BuildError(f"Unsafe runtime lock: {path}")
    flags = os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0)
    with os.fdopen(os.open(path, flags, 0o600), "r+b") as lock:
        try:
            if os.name == "nt":
                import msvcrt

                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl

                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as error:
            raise BuildError(f"Another process is using {output}: {error}") from error
        yield output


def scan_tree(root: Path, *, allow_relative_links: bool) -> None:
    """Check actual directory entries, including dangling links and Windows junctions."""
    root = physical_path(root)
    device = root.stat().st_dev
    pending = [root]
    links = []
    while pending:
        directory = pending.pop()
        for entry in directory.iterdir():
            info = entry.lstat()
            if is_link(info):
                if not allow_relative_links or not entry.is_symlink():
                    raise BuildError(f"Unsafe runtime link: {entry}")
                link = Path(os.readlink(entry))
                if link.anchor:
                    raise BuildError(f"Absolute runtime link: {entry}")
                depth = len(entry.parent.relative_to(root).parts)
                for part in link.parts:
                    depth += -1 if part == ".." else 1
                    if depth < 0 or excluded(Path(part)):
                        raise BuildError(f"Unsafe relative runtime link: {entry}")
                links.append(entry)
            elif stat.S_ISDIR(info.st_mode):
                if info.st_dev != device or os.path.ismount(entry):
                    raise BuildError(f"Mounted directory in runtime: {entry}")
                pending.append(entry)
            elif not stat.S_ISREG(info.st_mode):
                raise BuildError(f"Unexpected runtime entry: {entry}")
    for entry in links:
        try:
            destination = entry.resolve(strict=True)
        except (OSError, RuntimeError) as error:
            raise BuildError(f"Unresolvable runtime link: {entry}") from error
        if not destination.is_relative_to(root) or not destination.is_file():
            raise BuildError(f"Runtime link must target a file inside the runtime: {entry}")


def read_manifest(output: Path) -> dict:
    manifest = output / MANIFEST
    try:
        if not stat.S_ISREG(manifest.lstat().st_mode) or is_link(manifest.lstat()):
            raise ValueError("invalid file type")
        data = json.loads(manifest.read_text(encoding="utf-8"))
        if not isinstance(data, dict) or data.get("format") != 1:
            raise ValueError("invalid format")
        return data
    except (OSError, ValueError) as error:
        raise BuildError(f"Missing or invalid Reroll runtime manifest: {manifest}") from error


def check_owned(output: Path) -> None:
    output = physical_path(output)
    if os.path.ismount(output):
        raise BuildError(f"Refusing to remove a mounted runtime: {output}")
    read_manifest(output)
    allowed = {*PROJECT_FILES, *PROJECT_DIRS, "tools", "python", "licenses", MANIFEST}
    unexpected = {path.name for path in output.iterdir()} - allowed
    if unexpected:
        raise BuildError(f"Unexpected entries in {output}: {', '.join(sorted(unexpected))}")
    scan_tree(output, allow_relative_links=True)


def clean_output(output: Path) -> None:
    output = build_output(output)
    if output.exists():
        check_owned(output)
        # Detach only a validated directory, then remove it from a private staging area.
        with tempfile.TemporaryDirectory(prefix=".reroll-clean-", dir=output.parent) as staging:
            output.rename(Path(staging) / "runtime")
        print(f"Removed backend runtime at {output}", flush=True)
    else:
        print(f"No backend runtime at {output}", flush=True)


def copy_project(source: Path, output: Path) -> None:
    def copy(source_path: Path, target_path: Path) -> None:
        info = source_path.lstat()
        if is_link(info):
            raise BuildError(f"Linked project input: {source_path}")
        if stat.S_ISDIR(info.st_mode):
            target_path.mkdir()
            for entry in source_path.iterdir():
                if not excluded(entry) and entry.relative_to(source).as_posix() not in {
                    f"{OPTIONAL_TOOLS}/build", f"{OPTIONAL_TOOLS}/dist", f"{OPTIONAL_TOOLS}/tests",
                }:
                    copy(entry, target_path / entry.name)
        elif stat.S_ISREG(info.st_mode):
            shutil.copy2(source_path, target_path)
        else:
            raise BuildError(f"Unexpected project input: {source_path}")

    for name in (*PROJECT_FILES, *PROJECT_DIRS):
        copy(source / name, output / name)
    if (source / "tools").exists():
        tools = physical_path(source / "tools")
        if os.path.lexists(tools / "reroll-mcp"):
            (output / "tools").mkdir()
            copy(tools / "reroll-mcp", output / OPTIONAL_TOOLS)
    project_version(output)


def project_version(runtime: Path) -> str:
    version = (runtime / "VERSION").read_text(encoding="utf-8").strip()
    if re.fullmatch(r"[0-9]{4}\.[0-9]{2}\.[0-9]{2}\.[1-9][0-9]*", version):
        try:
            date(*[int(part) for part in version.split(".")[:3]])
            return version
        except ValueError:
            pass
    raise BuildError(f"Expected a four-part project version in {runtime / 'VERSION'}")


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def download(name: str, url: str, expected_sha256: str) -> Path:
    directory = physical_path(DOWNLOADS)
    directory.mkdir(parents=True, exist_ok=True)
    archive = directory / name
    if os.path.lexists(archive):
        info = archive.lstat()
        if is_link(info) or not stat.S_ISREG(info.st_mode):
            raise BuildError(f"Unsafe download cache entry: {archive}")
        if sha256_file(archive) == expected_sha256:
            return archive

    print(f"Downloading {url}", flush=True)
    with tempfile.TemporaryDirectory(prefix=".check-", dir=directory) as staging:
        partial = Path(staging) / name
        with urllib.request.urlopen(url, timeout=60) as source, partial.open("wb") as output:
            shutil.copyfileobj(source, output)
        actual = sha256_file(partial)
        if actual != expected_sha256:
            raise BuildError(f"SHA-256 mismatch for {name}: {actual}; expected {expected_sha256}")
        partial.replace(archive)
    return archive


def unpack_python(archive: Path, output: Path) -> None:
    links = []
    with tarfile.open(archive, "r:gz") as tar:
        for member in tar:
            path = PurePosixPath(member.name)
            if (
                not path.parts or path.parts[0] != "python" or ".." in path.parts
                or any(":" in part or "\\" in part for part in path.parts)
            ):
                raise BuildError(f"Unexpected archive path: {member.name}")
            if any(python_cache(part) for part in path.parts):
                continue
            destination = output.joinpath(*path.parts)
            if member.isdir():
                destination.mkdir(parents=True, exist_ok=True)
            elif member.isfile():
                destination.parent.mkdir(parents=True, exist_ok=True)
                with tar.extractfile(member) as source, destination.open("xb") as stream:
                    shutil.copyfileobj(source, stream)
                destination.chmod(0o644 | (member.mode & 0o111))
            elif member.issym():
                # Installers handle plain files consistently. Preserve the in-tree
                # Python aliases as copies, with the same mode and relative layout.
                link = PurePosixPath(member.linkname)
                if link.is_absolute() or any(":" in part or "\\" in part for part in link.parts):
                    raise BuildError(f"Unexpected archive link: {member.name}")
                links.append((destination, destination.parent.joinpath(*link.parts)))
            else:
                raise BuildError(f"Unsupported archive entry: {member.name}")
    for destination, link in links:
        target = link.resolve(strict=True)
        if not target.is_relative_to(output / "python") or not target.is_file() or destination.exists():
            raise BuildError(f"Unexpected archive link target: {destination}")
        shutil.copy2(target, destination)


def copy_python_licenses(output: Path) -> None:
    archive = download(
        "pbs-8e4de40-source.tar.gz",
        f"https://codeload.github.com/astral-sh/python-build-standalone/tar.gz/{PBS_COMMIT}",
        SOURCE_SHA256,
    )
    directory = output / "licenses/python-build-standalone"
    directory.mkdir(parents=True)
    with tarfile.open(archive, "r:gz") as tar:
        for member in tar:
            path = PurePosixPath(member.name)
            if member.isfile() and len(path.parts) == 2 and (
                path.name == "LICENSE" or path.name.startswith("LICENSE.") or path.name == "python-licenses.rst"
            ):
                with tar.extractfile(member) as source, (directory / path.name).open("xb") as stream:
                    shutil.copyfileobj(source, stream)
    wheel_license = download(
        "flatbuffers-25.12.19-LICENSE",
        "https://raw.githubusercontent.com/google/flatbuffers/v25.12.19/LICENSE",
        FLATBUFFERS_LICENSE_SHA256,
    )
    directory = output / "licenses/flatbuffers-25.12.19"
    directory.mkdir()
    shutil.copy2(wheel_license, directory / "LICENSE")


def install_wheels(output: Path, target: str, uv: str, work: Path) -> None:
    interpreter, site_packages = python_paths(output, target)
    # Do not let a developer environment select a different interpreter, index or link mode.
    # Preserve TLS/proxy settings so an ordinary company network can still download.
    environment = {
        name: value for name, value in os.environ.items()
        if not name.upper().startswith(("UV_", "PYTHON", "PIP_", "DYLD_", "LD_"))
        and name.upper() not in {"VIRTUAL_ENV", "CONDA_PREFIX", "__PYVENV_LAUNCHER__"}
    }
    subprocess.run(
        [
            uv, "--no-config", "pip", "install", "--no-python-downloads", "--require-hashes",
            "--only-binary", ":all:", "--link-mode", "copy", "--python", str(interpreter),
            "--target", str(site_packages), "--default-index", "https://pypi.org/simple",
            "-r", str(output / "requirements.lock.txt"),
        ],
        cwd=work, env=environment, check=True,
    )
    scan_tree(output / "python", allow_relative_links=False)
    # uv generates command wrappers with build-time paths. The app uses -m.
    for folder in (site_packages / "bin", site_packages / "Scripts", output / "python/Scripts"):
        if folder.is_dir():
            shutil.rmtree(folder)
    for directory, folders, files in os.walk(site_packages):
        location = Path(directory)
        relative = location.relative_to(site_packages)
        for name in folders[:]:
            if python_cache(name) or (
                name == "tests" and relative.parts and relative.parts[0] in TEST_PACKAGES
            ):
                folders.remove(name)
                shutil.rmtree(location / name)
        for name in files:
            if python_cache(name) or name == ".lock":
                (location / name).unlink()


def windows_dll_sources(redist: Path) -> dict[str, Path]:
    versions = sorted(
        redist.glob("*/x64/Microsoft.VC*.CRT"),
        key=lambda path: (path.parents[1].name[0].isdigit(), [
            int(part) for part in re.findall(r"[0-9]+", path.parents[1].name)
        ]),
        reverse=True,
    )
    for crt in versions:
        openmp = crt.with_name(crt.name.removesuffix(".CRT") + ".OpenMP")
        files = {name: crt / name for name in WINDOWS_CRT}
        files[WINDOWS_OPENMP] = openmp / WINDOWS_OPENMP
        if all(path.is_file() for path in files.values()):
            return files
    return {}


def include_windows_runtime(output: Path) -> None:
    program_files = Path(os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)"))
    vswhere = program_files / "Microsoft Visual Studio/Installer/vswhere.exe"
    if not vswhere.is_file():
        raise BuildError("Visual Studio Build Tools with the x64 C++ desktop workload are required")
    installations = subprocess.check_output(
        [str(vswhere), "-all", "-products", "*", "-requires",
         "Microsoft.VisualStudio.Component.VC.Tools.x86.x64", "-property", "installationPath", "-utf8"],
        encoding="utf-8",
    )
    for installation in installations.splitlines():
        files = windows_dll_sources(Path(installation) / "VC/Redist/MSVC")
        if files:
            break
    else:
        raise BuildError("No MSVC x64 CRT and OpenMP redist files in the Visual Studio C++ workload")

    directory = output / "licenses/microsoft-vc"
    directory.mkdir()
    notices = [
        "Microsoft Visual C++ Runtime and OpenMP app-local redistributables (x64)",
        "https://learn.microsoft.com/en-us/cpp/windows/redistributing-visual-cpp-files",
        "https://visualstudio.microsoft.com/license-terms/",
        "",
    ]
    for name, source in sorted(files.items()):
        shutil.copy2(source, output / "python" / name)
        notices.append(f"{name}  MSVC {source.parents[2].name}  sha256:{sha256_file(source)}")
    (directory / "REDIST.txt").write_text("\n".join(notices) + "\n", encoding="utf-8")


def audit_macos_libraries(python: Path, *, remove_build_paths: bool = False) -> None:
    binaries = []
    for file in python.rglob("*"):
        if file.is_file() and (file.suffix in {".dylib", ".so"} or file.parent == python / "bin"):
            with file.open("rb") as stream:
                if stream.read(4) in MACHO_MAGIC:
                    binaries.append(file.relative_to(python).as_posix())
    if not binaries:
        raise BuildError(f"No Mach-O libraries or interpreter found in {python}")
    listing = subprocess.check_output(["/usr/bin/otool", "-l", *binaries], cwd=python, text=True)
    commands = re.split(r"^([^\s].*?)(?: \(architecture [^)]+\))?:$", listing, flags=re.M)
    stale = {}
    for binary, content in zip(commands[1::2], commands[2::2]):
        for command, path in MACHO_COMMAND.findall(content):
            if not path.startswith("/") or path.rstrip("/") in {"/System/Library", "/usr/lib"} or (
                path.startswith(("/System/Library/", "/usr/lib/"))
            ):
                continue
            if command == "LC_RPATH" and remove_build_paths:
                stale.setdefault(binary, set()).add(path)
            elif command != "LC_ID_DYLIB":
                raise BuildError(f"Non-system absolute library path in {python / binary}: {path}")
    for binary, paths in sorted(stale.items()):
        for path in sorted(paths):
            subprocess.run(["/usr/bin/install_name_tool", "-delete_rpath", path, binary], cwd=python, check=True)
        subprocess.run(["/usr/bin/codesign", "--force", "--sign", "-", binary], cwd=python, check=True)
    if stale:
        print(f"Removed upstream build-time search paths from {len(stale)} Mach-O files", flush=True)


def provenance(output: Path, target: str) -> dict:
    return {
        "format": 1,
        "project_version": project_version(output),
        "python_version": PYTHON_VERSION,
        "python_target": target,
        "python_release": PBS_RELEASE,
        "python_sha256": PYTHON_SHA256[target],
        "lock_sha256": sha256_file(output / "requirements.lock.txt"),
    }


def isolated_environment(scratch: Path) -> dict:
    home = scratch / "home"
    cache = scratch / "cache"
    temporary = scratch / "tmp"
    legacy = scratch / "legacy-installations"
    for directory in (home, cache, temporary, legacy):
        directory.mkdir()
    environment = {
        "HOME": str(home), "CFFIXED_USER_HOME": str(home), "USERPROFILE": str(home), "APPDATA": str(home),
        "LOCALAPPDATA": str(home), "TMPDIR": str(temporary), "TEMP": str(temporary),
        "TMP": str(temporary), "XDG_CONFIG_HOME": str(home), "XDG_CACHE_HOME": str(cache),
        "XDG_DATA_HOME": str(home), "XDG_STATE_HOME": str(scratch / "state"),
        "INFINITE_CANVAS_LEGACY_INSTALLATIONS_ROOT": str(legacy),
        "NUMBA_CACHE_DIR": str(cache / "numba"),
    }
    if os.name == "nt":
        system = Path(os.environ["SystemRoot"])
        environment.update(SystemRoot=str(system), PATH=str(system / "System32"))
    else:
        environment["PATH"] = "/usr/bin:/bin"
    return environment


VERIFY_IMPORTS = r"""
import importlib
import importlib.metadata
import re
import site
import sys
import sysconfig
from pathlib import Path

root = Path(sys.argv[1]).resolve()
python = root / "python"
if sys.version.split()[0] != sys.argv[2]:
    raise SystemExit("Wrong CPython version: " + sys.version)
if not (
    sys.implementation.name == "cpython" and sys.flags.isolated and not site.ENABLE_USER_SITE
    and Path(sys.prefix).resolve() == Path(sys.base_prefix).resolve() == python
    and Path(sys.executable).resolve().is_relative_to(python)
    and Path(sysconfig.get_path("purelib")).resolve() == Path(sys.argv[3]).resolve()
    and all(path and Path(path).resolve().is_relative_to(python) for path in sys.path)
):
    raise SystemExit(f"Interpreter is using paths outside the bundled Python: {sys.path}")

from packaging.requirements import Requirement

lock = (root / "requirements.lock.txt").read_text(encoding="utf-8").replace("\\\n", " ")
checked = 0
for line in lock.splitlines():
    line = line.strip()
    if not line or line.startswith("#"):
        continue
    requirement = Requirement(re.split(r"\s+--hash=", line, maxsplit=1)[0])
    if requirement.marker is not None and not requirement.marker.evaluate():
        continue
    distribution = importlib.metadata.distribution(requirement.name)
    if distribution.version not in requirement.specifier or not (
        distribution.locate_file("").resolve().is_relative_to(python)
    ):
        raise SystemExit(f"Wrong or external distribution: {requirement.name} {distribution.version}")
    checked += 1

for name in (
    "fastapi", "uvicorn", "requests", "pydantic", "multipart", "httpx", "PIL.Image",
    "cryptography.hazmat.bindings._rust", "numpy", "scipy.linalg", "pymatting",
    "onnxruntime", "sqlite3", "ssl",
):
    module = importlib.import_module(name)
    if not Path(module.__file__).resolve().is_relative_to(python):
        raise SystemExit(f"External import: {name} from {module.__file__}")

import requests
import ssl
import numpy
import pymatting

ca_file = Path(requests.certs.where()).resolve()
if not ca_file.is_relative_to(python):
    raise SystemExit(f"External CA bundle: {ca_file}")
ssl.create_default_context(cafile=str(ca_file))

image = numpy.zeros((12, 12, 3))
image[:, 6:] = 1.0
trimap = numpy.zeros(image.shape[:2])
trimap[:, 4:8] = 0.5
trimap[:, 8:] = 1.0
alpha = pymatting.estimate_alpha_cf(image, trimap)
if alpha.shape != trimap.shape or not numpy.isfinite(alpha).all():
    raise SystemExit("Bundled PyMatting/Numba did not produce a valid alpha matte")

if sys.platform == "win32":
    import ctypes
    from ctypes import wintypes

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.GetModuleHandleW.argtypes = [wintypes.LPCWSTR]
    kernel.GetModuleHandleW.restype = wintypes.HMODULE
    kernel.GetModuleFileNameW.argtypes = [wintypes.HMODULE, wintypes.LPWSTR, wintypes.DWORD]
    kernel.GetModuleFileNameW.restype = wintypes.DWORD
    for name in ("msvcp140.dll", "msvcp140_1.dll", "vcruntime140.dll", "vcruntime140_1.dll", "vcomp140.dll"):
        path = python / name
        handle = kernel.GetModuleHandleW(name) or ctypes.WinDLL(str(path))._handle
        location = ctypes.create_unicode_buffer(32768)
        if not kernel.GetModuleFileNameW(handle, location, len(location)) or (
            Path(location.value).resolve() != path.resolve()
        ):
            raise SystemExit(f"Non-local Microsoft runtime DLL: {name} from {location.value}")

sys.path.insert(0, str(root / "backend"))
module = importlib.import_module("infinite_canvas.__main__")
if not Path(module.__file__).resolve().is_relative_to(root / "backend"):
    raise SystemExit(f"External Reroll backend: {module.__file__}")
print(f"Verified CPython {sys.version.split()[0]}, {checked} locked dependencies, native imports and PyMatting")
"""


def verify_runtime(output: Path, *, smoke_test: bool = False) -> None:
    output = physical_path(output)
    target = native_target()
    scan_tree(output, allow_relative_links=True)
    for name in (*PROJECT_FILES, "backend/infinite_canvas/__main__.py",
                 "static/frontend-assets.json", "licenses/python-build-standalone/LICENSE.cpython.txt",
                 "licenses/flatbuffers-25.12.19/LICENSE"):
        if not (output / name).is_file():
            raise BuildError(f"Runtime is missing {name}: {output}")
    for name in PROJECT_DIRS:
        if not (output / name).is_dir():
            raise BuildError(f"Runtime is missing {name}/: {output}")
    if read_manifest(output) != provenance(output, target):
        raise BuildError(f"Runtime provenance or version has changed: {output}")
    interpreter, site_packages = python_paths(output, target)
    if not interpreter.is_file() or not os.access(interpreter, os.X_OK):
        raise BuildError(f"Missing or non-executable interpreter: {interpreter}")
    if target.endswith("windows-msvc"):
        for name in (*WINDOWS_CRT, WINDOWS_OPENMP):
            if not (interpreter.parent / name).is_file():
                raise BuildError(f"Missing app-local Microsoft redistributable DLL: {name}")
    else:
        audit_macos_libraries(output / "python")
    with tempfile.TemporaryDirectory(prefix="reroll-verify-") as directory:
        scratch = Path(directory).resolve()
        environment = isolated_environment(scratch)
        subprocess.run(
            [str(interpreter), "-I", "-B", "-c", VERIFY_IMPORTS, str(output),
             PYTHON_VERSION, str(site_packages)],
            cwd=scratch, env=environment, check=True, timeout=120,
        )
        if smoke_test:
            smoke_test_runtime(output, interpreter, scratch, environment)
    print(f"Verified {output}", flush=True)


def smoke_test_runtime(output: Path, interpreter: Path, scratch: Path, environment: dict) -> None:
    control = scratch / "control"
    control.mkdir()
    team_id = str(uuid.uuid4())
    team_name = "Reroll 安装验收"
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    environment.update(
        PYTHONPATH=str(output / "backend"), PYTHONUTF8="1",
        INFINITE_CANVAS_PROJECT_DIR=str(output), INFINITE_CANVAS_HOST="127.0.0.1",
        INFINITE_CANVAS_PORT=str(port), INFINITE_CANVAS_STATE_DIR=str(scratch / "state"),
        INFINITE_CANVAS_CACHE_DIR=str(scratch / "cache"),
        INFINITE_CANVAS_INSTANCE_STATE_DIR=str(scratch / "instances"),
        INFINITE_CANVAS_TEAM_ID=team_id, INFINITE_CANVAS_TEAM_NAME=team_name,
        INFINITE_CANVAS_DESKTOP_CONTROL_DIR=str(control),
    )
    expected = {
        "team_id": team_id, "team_name": team_name, "lan_port": port,
        "app_version": project_version(output), "stage": "setup_required",
    }
    log = scratch / "host.log"
    with log.open("wb") as stream:
        child = subprocess.Popen(
            [str(interpreter), "-s", "-B", "-P", "-m", "infinite_canvas"],
            cwd=scratch, env=environment, stdin=subprocess.DEVNULL,
            stdout=stream, stderr=subprocess.STDOUT,
        )
        try:
            client = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            deadline = time.monotonic() + 60
            status = None
            while child.poll() is None and time.monotonic() < deadline:
                if (control / "listening").is_file():
                    try:
                        with client.open(f"http://127.0.0.1:{port}/api/runtime/status", timeout=2) as response:
                            status = json.load(response)
                        if isinstance(status, dict) and status.get("stage") != "starting":
                            break
                    except OSError:
                        pass
                time.sleep(0.15)
            if not isinstance(status, dict) or any(status.get(k) != v for k, v in expected.items()):
                raise BuildError(f"Installed runtime health check failed: {status}\n{log.read_text(errors='replace')}")
            verified_status = {key: status[key] for key in expected}
            print(f"Started {interpreter} (PID {child.pid}): {json.dumps(verified_status, ensure_ascii=False)}", flush=True)
        finally:
            (control / "stop").touch()
            try:
                child.wait(timeout=10)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()
        if child.returncode:
            raise BuildError(f"Installed runtime exited with {child.returncode}\n{log.read_text(errors='replace')}")
        with socket.socket() as probe:
            probe.settimeout(2)
            if probe.connect_ex(("127.0.0.1", port)) == 0:
                raise BuildError(f"Port {port} is still accepting connections after shutdown")
        print(f"Stopped PID {child.pid}; port {port} released", flush=True)


def build_runtime(output: Path, *, verify: bool = False, smoke_test: bool = False) -> Path:
    target = native_target()
    output = build_output(output)
    uv = shutil.which("uv")
    if not uv:
        raise BuildError("uv is required to install the locked Python wheels")
    output.parent.mkdir(parents=True, exist_ok=True)
    if output.exists() and any(output.iterdir()):
        check_owned(output)
    print(f"Building backend runtime for {target} at {output}", flush=True)
    with tempfile.TemporaryDirectory(prefix=".reroll-build-", dir=output.parent) as staging:
        work = Path(staging).resolve()
        runtime = work / "runtime"
        runtime.mkdir()
        copy_project(ROOT, runtime)
        name = f"cpython-{PYTHON_VERSION}+{PBS_RELEASE}-{target}-install_only_stripped.tar.gz"
        archive = download(name, f"{PBS_RELEASE_URL}/{name}", PYTHON_SHA256[target])
        unpack_python(archive, runtime)
        install_wheels(runtime, target, uv, work)
        copy_python_licenses(runtime)
        if target.endswith("windows-msvc"):
            include_windows_runtime(runtime)
        else:
            audit_macos_libraries(runtime / "python", remove_build_paths=True)
        (runtime / MANIFEST).write_text(
            json.dumps(provenance(runtime, target), indent=2) + "\n", encoding="utf-8"
        )
        if verify:
            verify_runtime(runtime, smoke_test=smoke_test)
        output = build_output(output)
        previous = work / "previous"
        if output.exists():
            if any(output.iterdir()):
                check_owned(output)
            output.rename(previous)
        try:
            runtime.rename(output)
        except OSError:
            if previous.exists() and not output.exists():
                previous.rename(output)
            raise
    print(f"Backend runtime: {output}", flush=True)
    return output


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT, help="Runtime directory")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--clean", action="store_true", help="Remove an existing generated runtime")
    mode.add_argument("--verify", action="store_true", help="Build and verify in an isolated Python process")
    mode.add_argument("--verify-only", action="store_true", help="Verify an existing or installed runtime")
    parser.add_argument("--smoke-test", action="store_true", help="Also start and stop the isolated HTTP backend")
    args = parser.parse_args()
    if args.smoke_test and not (args.verify or args.verify_only):
        parser.error("--smoke-test requires --verify or --verify-only")
    try:
        if args.verify_only:
            verify_runtime(args.output, smoke_test=args.smoke_test)
        else:
            output = build_output(args.output)
            if args.clean and not output.exists():
                print(f"No backend runtime at {output}", flush=True)
            else:
                with runtime_lock(output):
                    if args.clean:
                        clean_output(output)
                    else:
                        build_runtime(output, verify=args.verify, smoke_test=args.smoke_test)
    except (BuildError, OSError, subprocess.SubprocessError, tarfile.TarError) as error:
        print(f"Desktop backend: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
