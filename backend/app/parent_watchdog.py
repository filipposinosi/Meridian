"""Exit the backend when the Electron main process that spawned it is gone.

Electron sets MERIDIAN_PARENT_PID. If Electron is SIGKILLed or crashes, its
exit handler never runs and this process (plus tool children) would linger
holding the loopback port. Without the variable nothing starts.
"""
from __future__ import annotations

import logging
import os
import threading
from typing import Callable, Optional

logger = logging.getLogger("meridian")

POLL_SECONDS = 2.0
GONE_READINGS_REQUIRED = 2  # a false positive would kill a long pipeline


def parent_pid_from_env(environ=None) -> Optional[int]:
    raw = (environ if environ is not None else os.environ).get("MERIDIAN_PARENT_PID", "").strip()
    if not raw.isdigit():
        return None
    pid = int(raw)
    return pid if pid > 1 else None


def pid_alive(pid: int) -> bool:
    """True if `pid` exists. Errs towards True on any uncertainty."""
    if os.name == "nt":
        return _pid_alive_windows(pid)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return True
    return True


def _pid_alive_windows(pid: int) -> bool:
    try:
        import ctypes
        from ctypes import wintypes

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.OpenProcess.restype = wintypes.HANDLE
        kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        kernel32.WaitForSingleObject.restype = wintypes.DWORD
        kernel32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        SYNCHRONIZE = 0x00100000
        handle = kernel32.OpenProcess(SYNCHRONIZE, False, pid)
        if not handle:
            # 87 = ERROR_INVALID_PARAMETER: no such process. Anything else: assume alive.
            return ctypes.get_last_error() != 87
        try:
            return kernel32.WaitForSingleObject(handle, 0) == 0x102  # WAIT_TIMEOUT: still running
        finally:
            kernel32.CloseHandle(handle)
    except Exception:
        return True


def parent_gone(
    pid: int,
    direct_child: bool,
    alive: Callable[[int], bool] = pid_alive,
    getppid: Callable[[], int] = os.getppid,
) -> bool:
    """One liveness reading: True when the parent looks gone."""
    if not alive(pid):
        return True
    return direct_child and os.name != "nt" and getppid() != pid


def watch(
    pid: int,
    direct_child: bool,
    on_gone: Callable[[], None],
    gone_fn: Callable[[], bool],
    wait: Callable[[float], bool],
) -> bool:
    """Poll until `gone_fn` is true twice in a row, then call `on_gone`.

    `wait(seconds)` returns True to stop watching (never calls on_gone).
    Returns True if on_gone was called.
    """
    consecutive = 0
    while not wait(POLL_SECONDS):
        consecutive = consecutive + 1 if gone_fn() else 0
        if consecutive >= GONE_READINGS_REQUIRED:
            on_gone()
            return True
    return False


def _die() -> None:
    logger.warning("Parent process is gone; terminating tracked children and exiting.")
    try:
        from .core import shutdown_all_processes

        shutdown_all_processes()
    except Exception:
        logger.exception("Failed to terminate child processes")
    os._exit(0)


def start_parent_watchdog(environ=None) -> Optional[threading.Thread]:
    pid = parent_pid_from_env(environ)
    if pid is None or pid == os.getpid():
        return None
    direct_child = os.getppid() == pid
    stop = threading.Event()
    thread = threading.Thread(
        target=watch,
        args=(pid, direct_child, _die, lambda: parent_gone(pid, direct_child), stop.wait),
        name="meridian-parent-watchdog",
        daemon=True,
    )
    thread.start()
    return thread
