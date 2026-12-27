"""Remove what Meridian itself installed for an optional dependency.

Only managed locations are touched: ``<state>/tools/<name>``, ``<state>/.virtualenvs/<name>``,
Docker images Meridian pulled, and the config.json keys the installer set. Host installs
(Docker Desktop, FreeSurfer, DSI Studio, ...) are never removed; they get a manual hint.
"""
from __future__ import annotations

import shlex
import shutil
import subprocess
from pathlib import Path
from typing import Any, cast

from .dependency_install import DEP_INSTALL_LOCK, DEP_INSTALL_STATUS, docker_cli
from .persistence import write_json_atomic
from .tool_paths import TOOL_PATHS

ML_ENV_KEYS = {"synthseg", "synthsr"}  # share the "ml" environment
# Canonical set of non-terminal run states (shared with routes/runs.py).
ACTIVE_RUN_STATES = {"starting", "queued", "running", "cancelling", "waiting"}

MANUAL_HINTS = {
    "docker": "Meridian did not install Docker as a managed tool. Remove Docker Desktop yourself (macOS: quit it and drag Docker.app to the Trash; Linux: uninstall docker-ce with your package manager).",
    "freesurfer": "FreeSurfer is a system install. Remove it yourself (macOS: delete /Applications/freesurfer; Linux: sudo apt-get remove freesurfer).",
    "dsi_studio": "DSI Studio is a separate application. Delete dsi_studio.app from /Applications (or remove it from your PATH on Linux).",
}


class UninstallError(Exception):
    """Refusal or failure with a user-facing message."""


def _dep(dep_key: str) -> dict[str, Any]:
    from ..core import OPTIONAL_DEPENDENCIES
    if dep_key not in OPTIONAL_DEPENDENCIES:
        raise KeyError(dep_key)
    return cast("dict[str, Any]", OPTIONAL_DEPENDENCIES[dep_key])


def _repo_name(dep: dict[str, Any]) -> str | None:
    url = dep.get("git_url")
    return url.rstrip("/").split("/")[-1].removesuffix(".git") if url else None


def _other_ml_installed(dep_key: str) -> bool:
    from ..core import OPTIONAL_DEPENDENCIES
    for other in ML_ENV_KEYS - {dep_key}:
        name = _repo_name(cast("dict[str, Any]", OPTIONAL_DEPENDENCIES[other]))
        if name and TOOL_PATHS.installed_tool(name):
            return True
    return False


def _where(found: Path | None, managed: Path) -> Path:
    """Where the install actually lives: managed state dir, else the source-checkout fallback (dev)."""
    return found or managed


def uninstall_plan(dep_key: str) -> dict[str, Any]:
    """What would be removed: existing managed paths, images, config keys. Empty when unmanaged."""
    dep = _dep(dep_key)
    kind = dep.get("install_type", "pip")
    if kind == "installer" or dep_key in MANUAL_HINTS or not dep.get("installable"):
        return {"paths": [], "images": [], "config_keys": []}
    candidates: list[Path] = []
    images: list[str] = list(dep.get("uninstall_images") or [])
    if kind == "docker_image":
        images.append(shlex.split(dep["install_command"])[-1])
    else:
        if kind == "git":
            repo = _repo_name(dep)
            if repo:
                candidates.append(_where(TOOL_PATHS.installed_tool(repo), TOOL_PATHS.tool_destination(repo)))
            env = "ml" if dep_key in ML_ENV_KEYS else dep_key
            if not (dep_key in ML_ENV_KEYS and _other_ml_installed(dep_key)):
                candidates.append(_where(TOOL_PATHS.installed_environment(env), TOOL_PATHS.environment_destination(env)))
        else:
            candidates.append(_where(TOOL_PATHS.installed_environment(dep_key), TOOL_PATHS.environment_destination(dep_key)))
    paths = [p for p in candidates if p.is_symlink() or p.exists()]
    config_keys = [dep["config_key"]] if dep.get("config_key") and paths else []
    return {"paths": paths, "images": images if (paths or kind == "docker_image") else [], "config_keys": config_keys}


def is_uninstallable(dep_key: str, installed: bool) -> bool:
    plan = uninstall_plan(dep_key)
    if _dep(dep_key).get("install_type") == "docker_image":
        return installed
    return bool(plan["paths"])


def _remove_path(path: Path) -> None:
    roots = [r for r in (TOOL_PATHS.managed_tools_root, TOOL_PATHS.managed_environments_root,
                         TOOL_PATHS.legacy_tools_root, TOOL_PATHS.legacy_environments_root) if r is not None]
    # Resolve the parent only: a symlinked entry is unlinked, never followed.
    target = path.parent.resolve() / path.name
    for root in roots:
        resolved_root = root.resolve()
        if target != resolved_root and target.is_relative_to(resolved_root):
            break
    else:
        raise UninstallError(f"Refusing to remove {path}: outside Meridian's managed directories")
    if target.is_symlink():
        target.unlink()
    elif target.exists():
        shutil.rmtree(target)


def _remove_image(image: str, *, required: bool) -> None:
    docker = docker_cli()
    if not docker:
        if required:
            raise UninstallError("Docker is required to remove this image. Start Docker and retry.")
        return
    result = subprocess.run([docker, "image", "rm", image], capture_output=True, text=True, timeout=300, shell=False)
    if result.returncode and "no such image" not in (result.stderr or "").lower():
        if required:
            detail = (result.stderr or "").strip().splitlines()
            raise UninstallError(f"Failed to remove image {image}: {detail[-1] if detail else result.returncode}")


def _drop_config_keys(keys: list[str]) -> None:
    config = TOOL_PATHS.read_tool_config()
    if any(k in config for k in keys):
        for k in keys:
            config.pop(k, None)
        write_json_atomic(TOOL_PATHS.user_tool_config_path, config)


def uninstall_dependency(dep_key: str) -> dict[str, Any]:
    """Validate, then remove. Raises KeyError (unknown) or UninstallError (refused/failed)."""
    from ..core import RUNS
    dep = _dep(dep_key)
    if dep_key in MANUAL_HINTS or dep.get("install_type") == "installer":
        raise UninstallError(MANUAL_HINTS.get(dep_key, f"{dep['name']} is not managed by Meridian; remove it yourself."))
    sharing = ML_ENV_KEYS if dep_key in ML_ENV_KEYS else {dep_key}
    with DEP_INSTALL_LOCK:
        if any(DEP_INSTALL_STATUS.get(k, {}).get("status") == "installing" for k in sharing):
            raise UninstallError(f"{dep['name']} is currently being installed")
    if any(run.get("status") in ACTIVE_RUN_STATES for run in list(RUNS.values())):
        raise UninstallError("A pipeline run is active. Wait for it to finish before uninstalling.")
    plan = uninstall_plan(dep_key)
    if not plan["paths"] and not (dep.get("install_type") == "docker_image"):
        raise UninstallError(f"{dep['name']} was not installed by Meridian"
                             + ("; remove it yourself (for example with Homebrew, conda or your package manager)." if dep.get("install_type") != "git" else "."))
    for image in plan["images"]:
        _remove_image(image, required=dep.get("install_type") == "docker_image")
    removed = []
    for path in plan["paths"]:
        _remove_path(path)
        removed.append(str(path))
    if plan["config_keys"]:
        _drop_config_keys(plan["config_keys"])
    return {"status": "uninstalled", "dep_key": dep_key, "removed": removed, "images": plan["images"]}
