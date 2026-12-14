"""Run the side-effect-free shell with supervised restart semantics."""

from __future__ import annotations

import asyncio
import ctypes
import errno
import os
import socket
from collections.abc import Awaitable, Callable
from ctypes import wintypes
from functools import cache
from pathlib import Path

import uvicorn

from .bootstrap import configured_server_port, create_default_application


RESTART_EXIT_CODE = 75
SUPERVISOR_FD_ENV = "INFINITE_CANVAS_SUPERVISOR_FD"
SUPERVISOR_PID_ENV = "INFINITE_CANVAS_SUPERVISOR_PID"
DESKTOP_CONTROL_DIR_ENV = "INFINITE_CANVAS_DESKTOP_CONTROL_DIR"
_MAX_PROCESS_ID = 0xFFFFFFFF if os.name == "nt" else 0x7FFFFFFF
_SYNCHRONIZE = 0x00100000
_ERROR_ACCESS_DENIED = 5
_WAIT_TIMEOUT = 0x00000102
_WAIT_FAILED = 0xFFFFFFFF


def _server_host() -> str:
    return str(os.getenv("INFINITE_CANVAS_HOST") or "0.0.0.0").strip()


def _server_port() -> int:
    return configured_server_port() or 3000


async def _wait_for_restart(restart_signal) -> None:
    while not restart_signal.is_set():
        await asyncio.sleep(0.1)


def _supervisor_fd() -> int | None:
    raw_fd = str(os.getenv(SUPERVISOR_FD_ENV) or "").strip()
    if not raw_fd:
        return None
    try:
        fd = int(raw_fd)
    except ValueError:
        return None
    return fd if fd >= 0 else None


async def _wait_for_supervisor(fd: int) -> None:
    loop = asyncio.get_running_loop()
    disconnected = loop.create_future()

    def supervisor_ready() -> None:
        try:
            payload = os.read(fd, 1)
        except OSError:
            payload = b""
        if not payload and not disconnected.done():
            disconnected.set_result(None)

    loop.add_reader(fd, supervisor_ready)
    try:
        await disconnected
    finally:
        loop.remove_reader(fd)
        try:
            os.close(fd)
        except OSError:
            pass


def _supervisor_pid() -> int | None:
    raw_pid = str(os.getenv(SUPERVISOR_PID_ENV) or "").strip()
    if not raw_pid:
        return None
    try:
        pid = int(raw_pid)
    except ValueError:
        return None
    return pid if 0 < pid <= _MAX_PROCESS_ID and pid != os.getpid() else None


@cache
def _windows_process_api():
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.OpenProcess.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
    kernel.OpenProcess.restype = wintypes.HANDLE
    kernel.WaitForSingleObject.argtypes = (wintypes.HANDLE, wintypes.DWORD)
    kernel.WaitForSingleObject.restype = wintypes.DWORD
    kernel.CloseHandle.argtypes = (wintypes.HANDLE,)
    kernel.CloseHandle.restype = wintypes.BOOL
    return kernel


def _windows_process_alive(pid: int) -> bool:
    kernel = _windows_process_api()
    handle = kernel.OpenProcess(_SYNCHRONIZE, False, pid)
    if not handle:
        return ctypes.get_last_error() == _ERROR_ACCESS_DENIED
    try:
        result = kernel.WaitForSingleObject(handle, 0)
        return result == _WAIT_TIMEOUT or (
            result == _WAIT_FAILED and ctypes.get_last_error() == _ERROR_ACCESS_DENIED
        )
    finally:
        kernel.CloseHandle(handle)


def _process_alive(pid: int) -> bool:
    if not 0 < pid <= _MAX_PROCESS_ID:
        return False
    if os.name == "nt":
        return _windows_process_alive(pid)
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False


async def _wait_for_supervisor_process(pid: int) -> None:
    while _process_alive(pid):
        await asyncio.sleep(0.25)


def _desktop_listener(host: str, port: int, control: Path) -> socket.socket:
    """Bind in the supervised process and distinguish a bind race from a crash."""
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        if os.name == "nt":
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        else:
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        listener.bind((host, port))
    except OSError as error:
        listener.close()
        # An exclusive Windows bind can report WSAEACCES for a competing socket.
        if error.errno == errno.EADDRINUSE or getattr(error, "winerror", None) in {10013, 10048}:
            (control / "port-in-use").touch()
        raise
    return listener


async def _serve_desktop(
    server: uvicorn.Server,
    listener: socket.socket,
    control: Path,
    request_restart: Callable[[], Awaitable[object]],
) -> None:
    async def watch():
        # Only the actual child can publish listening after Uvicorn is accepting.
        ready_reported = False
        restart = control / "restart"
        while not (control / "stop").exists():
            if server.started and not ready_reported:
                (control / "listening").touch()
                ready_reported = True
            if ready_reported and restart.exists():
                restart.unlink()
                try:
                    await request_restart()
                except Exception:
                    # Return failure over the private control directory, without logging workspace data.
                    (control / "restart-rejected").touch()
            await asyncio.sleep(0.05)
        server.should_exit = True

    watcher = asyncio.create_task(watch())
    serving = asyncio.create_task(server.serve(sockets=[listener]))
    with listener:
        try:
            done, _ = await asyncio.wait(
                {serving, watcher}, return_when=asyncio.FIRST_COMPLETED
            )
            if watcher in done:
                server.should_exit = True
                await serving
                watcher.result()
            else:
                serving.result()
        finally:
            watcher.cancel()
            await asyncio.gather(watcher, return_exceptions=True)


async def serve() -> int:
    host, port = _server_host(), _server_port()
    local_host = {'0.0.0.0': '127.0.0.1', '::': '::1'}.get(host, host)
    authority = f'[{local_host}]' if ':' in local_host else local_host
    application, runtime, restart_signal = create_default_application(
        cli_service_url=f"http://{authority}:{port}",
        lan_port=port,
    )
    desktop_control = os.getenv(DESKTOP_CONTROL_DIR_ENV)
    config = uvicorn.Config(
        application,
        host=host,
        port=port,
        ws_ping_interval=None,
        ws_ping_timeout=None,
        log_level="info",
        access_log=not desktop_control,
        proxy_headers=not desktop_control,
    )
    server = uvicorn.Server(config)
    if desktop_control:
        control = Path(desktop_control)
        listener = _desktop_listener(host, port, control)
        server_task = asyncio.create_task(
            _serve_desktop(server, listener, control, runtime.request_restart)
        )
    else:
        server_task = asyncio.create_task(server.serve())
    restart_task = asyncio.create_task(_wait_for_restart(restart_signal))
    supervisor_fd = _supervisor_fd()
    supervisor_pid = _supervisor_pid()
    supervisor_task = (
        asyncio.create_task(_wait_for_supervisor(supervisor_fd))
        if supervisor_fd is not None
        else (
            asyncio.create_task(
                _wait_for_supervisor_process(supervisor_pid)
            )
            if supervisor_pid is not None
            else None
        )
    )
    watched_tasks = {server_task, restart_task}
    if supervisor_task is not None:
        watched_tasks.add(supervisor_task)
    done, _pending = await asyncio.wait(
        watched_tasks,
        return_when=asyncio.FIRST_COMPLETED,
    )
    restart_requested = restart_task in done and restart_signal.is_set()
    supervisor_disconnected = (
        supervisor_task is not None and supervisor_task in done
    )
    if restart_requested or supervisor_disconnected:
        server.should_exit = True
    try:
        await server_task
    finally:
        pending_watchers = [restart_task]
        if supervisor_task is not None:
            pending_watchers.append(supervisor_task)
        for task in pending_watchers:
            if not task.done():
                task.cancel()
        await asyncio.gather(*pending_watchers, return_exceptions=True)
    return RESTART_EXIT_CODE if restart_signal.is_set() else 0


def main() -> int:
    try:
        return asyncio.run(serve())
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    raise SystemExit(main())
