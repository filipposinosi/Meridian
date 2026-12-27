"""Execution utilities for module command streaming.

Provides a unified helper to run external commands with:
  - Real-time stdout/stderr line streaming to a provided log callback
  - Process group creation (POSIX) for clean termination
  - Cancellation awareness via core.is_run_cancelled
  - Registration of subprocess with core.register_process for later mass-termination
  - Critical / non-critical error handling

This consolidates duplicated logic previously present in preprocessing, reconstruction,
autotracking, and segmentBrainStructures modules.
"""
from __future__ import annotations
import os
import subprocess
import sys
from pathlib import Path
from typing import Callable, Dict, List, Optional, Sequence, Union, Any

from ..core import register_process, register_container, is_run_cancelled, RUN_MODULE_SKIP, RUN_LOCK
from ..services.tool_paths import TOOL_PATHS

Command = Sequence[Union[str, Path]]

class CommandCancelled(RuntimeError):
    pass

def is_cancelled_error(exc: BaseException) -> bool:
    """True if *exc* is the cancellation signal raised by run_cmd/stream_command.

    run_cmd translates CommandCancelled into ``RuntimeError('Cancelled')``; broad
    ``except Exception`` handlers must re-raise this instead of swallowing it.
    """
    return isinstance(exc, CommandCancelled) or (isinstance(exc, RuntimeError) and str(exc) == 'Cancelled')


def _module_skipped(ctx: Optional[Dict[str, Any]]) -> bool:
    """True when the user skipped the module this command belongs to (siblings keep running)."""
    if not ctx or 'run_id' not in ctx or not ctx.get('module'):
        return False
    with RUN_LOCK:
        return ctx['module'] in RUN_MODULE_SKIP.get(ctx['run_id'], ())


def default_logger(module_name: str, subject_id: str) -> Callable[[str], None]:
    """Create a default logger function for a module.
    
    Args:
        module_name: Name of the module (e.g., 'preprocessing')
        subject_id: Subject identifier
        
    Returns:
        A logging function that prints messages with module and subject context
    """
    return lambda msg: print(f"[{module_name} {subject_id}] {msg}")

def update_progress(ctx: Optional[Dict[str, Any]], value: int) -> None:
    """Update progress if progress callback is available in context.
    
    Args:
        ctx: Optional context dictionary that may contain 'set_progress' callback
        value: Progress value (typically 0-100)
    """
    if ctx and 'set_progress' in ctx:
        ctx['set_progress'](value)

def ensure_uv_venv(
    venv_name: str,
    python_version: Optional[str] = None,
    packages: Optional[List[str]] = None,
    log: Optional[Callable[[str], None]] = None,
    env_vars: Optional[Dict[str, str]] = None,
    ctx: Optional[Dict[str, Any]] = None
) -> Path:
    """Ensure a uv virtual environment exists with specified packages installed.
    
    Args:
        venv_name: Name of the virtualenv (will be created at TOOL_PATHS.environment_destination)
        python_version: Optional Python version (e.g., '3.10')
        packages: List of packages to install
        log: Optional logging callback
        env_vars: Optional environment variables for installation
        ctx: Optional context for run_cmd
        
    Returns:
        Path to the venv directory
    """
    existing = TOOL_PATHS.installed_environment(venv_name)
    if existing is not None and (existing / 'bin' / 'python').exists():
        if log:
            log(f'{venv_name} environment already exists')
        return existing

    # A managed venv without the completion marker (and failing its import probe) is half-installed
    if TOOL_PATHS.reset_incomplete_environment(venv_name) and log:
        log(f'{venv_name} environment was incomplete – removed, reinstalling from scratch')
    venv_dir = TOOL_PATHS.environment_destination(venv_name)
    venv_dir.parent.mkdir(parents=True, exist_ok=True)

    if not venv_dir.exists():
        TOOL_PATHS.begin_environment_install(venv_name)  # in-process flag; sentinel follows venv creation
        try:
            if log:
                log(f'Creating uv virtual environment for {venv_name}' + (f' (Python {python_version})' if python_version else ''))

            used_uv = False
            # Use uv to create venv
            try:
                uv_cmd = ['uv', 'venv', str(venv_dir)]
                if python_version:
                    uv_cmd.extend(['--python', python_version])
                subprocess.run(uv_cmd, check=True, capture_output=True)
                used_uv = True
            except (subprocess.CalledProcessError, FileNotFoundError):
                # Fallback to standard venv if uv not available
                if log:
                    log('uv not available, falling back to standard venv')
                subprocess.run([sys.executable, '-m', 'venv', str(venv_dir)], check=True)

            TOOL_PATHS.begin_environment_install(venv_name)  # venv dir exists now: write the sentinel
            # Install packages if specified
            if packages:
                env = dict(os.environ)
                if env_vars:
                    env.update(env_vars)

                if used_uv:
                    # uv venv doesn't include pip; use 'uv pip install' targeting the venv's interpreter
                    python_exe = venv_dir / 'bin' / 'python'
                    if log:
                        log(f'Installing packages via uv pip: {", ".join(packages)}')
                    subprocess.run(['uv', 'pip', 'install', '--python', str(python_exe)] + packages, check=True, env=env)
                else:
                    # Standard venv has pip
                    pip_exe = venv_dir / 'bin' / 'pip'
                    if log:
                        log(f'Installing packages via pip: {", ".join(packages)}')
                    subprocess.run([str(pip_exe), 'install', '--upgrade', 'pip'], check=True, env=env)
                    subprocess.run([str(pip_exe), 'install'] + packages, check=True, env=env)

            TOOL_PATHS.mark_environment_complete(venv_name)
            if log:
                log(f'{venv_name} environment created and configured')
        finally:
            TOOL_PATHS.end_environment_install(venv_name)
    else:
        if log:
            log(f'{venv_name} environment already exists')

    return venv_dir

def resolve_python_environment(
    venv_name: str,
    package_name: str,
    log: Optional[Callable[[str], None]] = None,
    timeout: int = 60
) -> Optional[Path]:
    """Resolve Python interpreter for a specific package/venv.

    Checks in order:
    1. TOOL_PATHS.installed_environment(venv_name)/bin/python
    2. Current Python (sys.executable)
    3. PATH (python3, python)

    Args:
        venv_name: Name of the virtualenv
        package_name: Python package to check for import
        log: Optional logging callback
        timeout: Timeout for import check in seconds

    Returns:
        Path to Python interpreter if found, None otherwise
    """
    if log:
        log(f"Searching for {package_name} Python environment...")

    # Check virtualenvs directory
    installed_env = TOOL_PATHS.installed_environment(venv_name)
    tools_python = installed_env / "bin" / "python" if installed_env is not None else None
    if tools_python is not None and tools_python.exists():
        if log:
            log(f"Found tools venv at {tools_python}")
        if _python_can_import(tools_python, package_name, log, timeout=timeout):
            if log:
                log(f"{package_name} found in tools venv: {tools_python}")
            return tools_python
        else:
            if log:
                log("Import check timed out or failed, but using tools venv as fallback")
            return tools_python

    # Check current Python
    current = Path(sys.executable)
    if log:
        log(f"Checking current Python: {current}")
    if _python_can_import(current, package_name, log, timeout=timeout):
        if log:
            log(f"{package_name} found in current Python: {current}")
        return current
    else:
        if log:
            log(f"{package_name} not importable in current Python")

    # Check PATH
    for name in ("python3", "python"):
        found = _which_python(name)
        if found:
            if log:
                log(f"Checking {name} from PATH: {found}")
            if _python_can_import(found, package_name, log, timeout=timeout):
                if log:
                    log(f"{package_name} found in {name}: {found}")
                return found

    if log:
        log(f"{package_name} not found in any Python environment")
    return None

def _which_python(name: str) -> Optional[Path]:
    """Find Python executable in PATH."""
    from shutil import which
    w = which(name)
    return Path(w) if w else None

def _python_can_import(
    python_exe: Path,
    package_name: str,
    log: Optional[Callable[[str], None]] = None,
    timeout: int = 15
) -> bool:
    """Check if a Python interpreter can import a specific package."""
    try:
        result = subprocess.run(
            [str(python_exe), "-c", f"import {package_name}"],
            capture_output=True,
            text=True,
            timeout=timeout,
        )
        if result.returncode != 0 and log:
            log(f"Import check failed for {python_exe}: {result.stderr.strip()}")
        return result.returncode == 0
    except subprocess.TimeoutExpired:
        if log:
            log(f"Import check timed out for {python_exe} after {timeout}s")
        return False
    except Exception as e:
        if log:
            log(f"Import check error for {python_exe}: {e}")
        return False

def _spawn_stream(cmd: Command, cwd: Optional[Union[str, Path]], env: Optional[Dict[str, str]]) -> "subprocess.Popen[str]":
    return subprocess.Popen(
        [str(c) for c in cmd],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        errors='replace',
        bufsize=1,
        cwd=str(cwd) if cwd else None,
        env=env,
        start_new_session=(os.name == 'posix'),
    )


def _signal_group(proc: "subprocess.Popen[str]", kill: bool = False) -> None:
    """Terminate (or kill) the child's process group; fall back to the child alone."""
    try:
        if os.name == 'posix':
            import signal
            os.killpg(os.getpgid(proc.pid), signal.SIGKILL if kill else signal.SIGTERM)
        elif kill:
            proc.kill()
        else:
            proc.terminate()
    except Exception:
        pass

def stream_command(
    cmd: Command,
    log: Callable[[str], None],
    ctx: Optional[Dict[str, Any]] = None,
    *,
    critical: bool = True,
    cwd: Optional[Union[str, Path]] = None,
    env: Optional[Dict[str, str]] = None,
    trim: int = 800,
    cancel_message: str = '[INFO] Cancellation detected – terminating command',
) -> int:
    """Run an external command streaming its combined stdout/stderr.

    Raises:
        CommandCancelled: if cancellation flag detected (always raised)
        RuntimeError: if command exits non-zero and critical=True
    Returns exit code (even if non-zero when critical=False).
    """
    display_cmd = ' '.join(str(c) for c in cmd)
    # Never spawn once the run is cancelled (loops of many short commands would
    # otherwise keep launching every remaining command).
    if ctx and 'run_id' in ctx and (is_run_cancelled(ctx['run_id']) or _module_skipped(ctx)):
        log(cancel_message)
        raise CommandCancelled('Cancelled')
    log(f"$ {display_cmd}")
    try:
        proc = _spawn_stream(cmd, cwd, env)
    except FileNotFoundError:
        raise RuntimeError(
            f"Required tool '{cmd[0]}' was not found. Install it from Settings > Dependencies or set its path in Settings."
        )
    if ctx and 'run_id' in ctx:
        register_process(ctx['run_id'], proc)
    assert proc.stdout is not None
    try:
        for line in proc.stdout:
            if not line:
                continue
            log(line.rstrip()[:trim])
            if ctx and 'run_id' in ctx and (is_run_cancelled(ctx['run_id']) or _module_skipped(ctx)):
                log(cancel_message)
                _signal_group(proc)
                try:
                    proc.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    _signal_group(proc, kill=True)
                raise CommandCancelled('Cancelled')
    except BaseException:
        # Any failure while reading must not leave the child blocked on a full
        # pipe (proc.wait() below would hang the worker forever).
        if proc.poll() is None:
            _signal_group(proc)
            try:
                proc.wait(timeout=2)
            except subprocess.TimeoutExpired:
                _signal_group(proc, kill=True)
        raise
    finally:
        proc.wait()
    rc = proc.returncode or 0
    if rc != 0 and critical:
        raise RuntimeError(f"Command failed ({rc}): {display_cmd}")
    return rc

def run_cmd(
    cmd: Command,
    log: Callable[[str], None],
    ctx: Optional[Dict[str, Any]] = None,
    *,
    critical: bool = True,
    cwd: Optional[Union[str, Path]] = None,
    env: Optional[Dict[str, str]] = None,
    cancel_message: Optional[str] = None,
    trim: int = 800,
) -> int:
    """Unified public wrapper around stream_command with standardized signature.

    Parameters mirror those historically used in per-module helpers so all modules
    can import and call run_cmd identically. Raises RuntimeError('Cancelled') if
    cancellation detected.
    """
    try:
        return stream_command(
            cmd,
            log,
            ctx,
            critical=critical,
            cwd=cwd,
            env=env,
            trim=trim,
            cancel_message=cancel_message or '[INFO] Cancellation detected – terminating command'
        )
    except CommandCancelled:
        raise RuntimeError('Cancelled')

def gunzip_atomic(gz: Path, ctx: Optional[Dict[str, Any]] = None) -> Path:
    """Decompress ``x.ext.gz`` to ``x.ext`` via a temporary sibling, then rename.

    A crash or cancellation mid-write never leaves a truncated ``x.ext`` behind; the
    source ``.gz`` is removed only after the rename. Raises RuntimeError('Cancelled')
    if the run is cancelled while decompressing.
    """
    import gzip
    gz = Path(gz)
    out = gz.with_suffix('')
    tmp = out.with_name(out.name + '.part')
    try:
        with gzip.open(gz, 'rb') as src, open(tmp, 'wb') as dst:
            while True:
                chunk = src.read(1 << 20)
                if not chunk:
                    break
                if ctx and 'run_id' in ctx and is_run_cancelled(ctx['run_id']):
                    raise RuntimeError('Cancelled')
                dst.write(chunk)
        os.replace(tmp, out)
    except BaseException:
        try:
            tmp.unlink()
        except OSError:
            pass
        raise
    gz.unlink()
    return out


def docker_mount(*paths: Path) -> str:
    """Compute deepest common ancestor of paths for a Docker -v bind mount."""
    import os as _os
    try:
        return str(Path(_os.path.commonpath([str(p.resolve()) for p in paths])))
    except ValueError:
        return '/'


__all__ = [
    'stream_command', 'CommandCancelled', 'run_cmd', 'is_cancelled_error', 'gunzip_atomic',
    'resolve_python_environment', 'update_progress', 'ensure_uv_venv',
    'docker_mount',
]
