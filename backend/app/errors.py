"""Shared error types and helpers for turning failures into safe JSON errors."""
from __future__ import annotations

import subprocess
import threading
import time
from pathlib import Path
from typing import Iterable, Optional


class ToolUnavailable(Exception):
    """An external tool or service required by a request is missing or not running."""

    def __init__(self, detail: str, code: str = "tool_missing", status_code: int = 503):
        super().__init__(detail)
        self.detail = detail
        self.code = code
        self.status_code = status_code


DOCKER_MODULES = {"preprocessing", "reconstruction", "lesionInpainting"}

_docker_cache: tuple[float, Optional[str]] = (0.0, None)
_DOCKER_TTL = 5.0
_docker_lock = threading.Lock()  # concurrent callers share one `docker info`


def docker_problem() -> Optional[str]:
    """Return an actionable message if Docker is missing or its daemon is unreachable, else None."""
    with _docker_lock:
        return _docker_problem_locked()


def _docker_problem_locked() -> Optional[str]:
    global _docker_cache
    now = time.monotonic()
    if _docker_cache[0] and now - _docker_cache[0] < _DOCKER_TTL:
        return _docker_cache[1]
    from .services.dependency_install import docker_cli
    problem: Optional[str] = None
    docker_bin = docker_cli()
    if not docker_bin:
        problem = "Docker is not installed. Install Docker Desktop (https://docs.docker.com/get-docker/) and restart Meridian."
    else:
        try:
            r = subprocess.run([docker_bin, "info", "--format", "{{.ServerVersion}}"],
                               capture_output=True, text=True, timeout=8)
            if r.returncode != 0:
                problem = "The Docker daemon is not running. Start Docker Desktop, wait until it reports 'running', then retry."
        except subprocess.TimeoutExpired:
            problem = "Docker did not respond in time. Make sure Docker Desktop is running and healthy, then retry."
        except OSError:
            problem = "Docker could not be executed. Reinstall Docker Desktop and restart Meridian."
    _docker_cache = (now, problem)
    return problem


def ensure_docker_for_modules(modules: Iterable[str]) -> None:
    if not any(m in DOCKER_MODULES for m in modules):
        return
    problem = docker_problem()
    if problem:
        raise ToolUnavailable(problem, code="docker_unavailable")


def scrub_paths(text: object) -> str:
    """Replace the user's home directory in a message with '~' so it never leaves the machine."""
    s = str(text)
    home = str(Path.home())
    if home and home not in ("/", "\\"):
        s = s.replace(home, "~")
    return s
