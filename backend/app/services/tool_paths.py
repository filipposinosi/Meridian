"""Read-only resolution and explicit persistence for managed scientific tools.

Tool and virtual-environment installs belong to the mutable application state,
never the bundled resource directory.  Source checkouts can discover their
pre-existing ``tools`` and ``.virtualenvs`` directories during migration;
packaged applications intentionally cannot.  Resolution only inspects paths.
"""
from __future__ import annotations

from collections.abc import Mapping
from copy import deepcopy
from dataclasses import dataclass
import logging
from pathlib import Path
import re
import shutil
import subprocess
from typing import Any

from ..paths import APP_PATHS, AppPaths
from .persistence import read_json_object, write_json_atomic


logger = logging.getLogger(__name__)

# Written inside a managed venv only after its whole install sequence succeeded.
ENV_COMPLETE_MARKER = ".meridian-install-complete"

# Written while a managed venv's install sequence runs; removed when the marker is written. A venv
# that still has it was interrupted and is never adopted.
ENV_IN_PROGRESS_MARKER = ".meridian-install-in-progress"

# Import statement that proves an environment is usable (per venv name). Used only to adopt
# environments installed before the marker existed, so a wrong name would wipe a working install:
# list a name only when it is verified (install definition's own check_command, or a real venv).
# Everything else (tractseg, gliomoda, hd-bet, ml, ants, mrtrix3) only needs a working interpreter;
# "ml" in particular is shared by SynthSeg/SynthSR and real venvs exist without tensorflow.
ENV_PROBES: dict[str, str] = {
    "scilpy": "import scilpy",
}
_PROBE_TIMEOUT = 60

_PROBE_CACHE: dict[tuple[str, int], bool] = {}
_INSTALLING: set[str] = set()

_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]*\Z")


class InvalidToolName(ValueError):
    """Raised when a tool or environment identifier could escape its root."""


def _validated_name(name: str) -> str:
    if not isinstance(name, str) or not _NAME.fullmatch(name) or name in {".", ".."}:
        raise InvalidToolName("Tool and environment names must be a single safe path component")
    return name


def _merge_config(existing: dict[str, Any], updates: Mapping[str, Any]) -> dict[str, Any]:
    """Merge mappings recursively so an update cannot discard unrelated keys."""
    result = deepcopy(existing)
    for key, value in updates.items():
        if isinstance(value, Mapping) and isinstance(result.get(key), dict):
            result[key] = _merge_config(result[key], value)
        else:
            result[key] = deepcopy(value)
    return result


@dataclass(frozen=True)
class ToolPaths:
    """Locations for managed scientific tool repos, environments, and config.

    ``installed_*`` returns an existing managed location first.  During source
    development only, it then falls back to an existing checkout location.
    ``*_destination`` always returns the managed state location and never
    creates it.  Virtual environments are discovered in place; they are never
    copied or moved because their interpreters may contain absolute links.
    """

    app_paths: AppPaths

    @property
    def managed_tools_root(self) -> Path:
        return self.app_paths.state / "tools"

    @property
    def managed_environments_root(self) -> Path:
        return self.app_paths.state / ".virtualenvs"

    @property
    def legacy_tools_root(self) -> Path | None:
        return None if self.app_paths.packaged else self.app_paths.resources / "tools"

    @property
    def legacy_environments_root(self) -> Path | None:
        return None if self.app_paths.packaged else self.app_paths.resources / ".virtualenvs"

    @property
    def resource_config_path(self) -> Path:
        """Immutable bundled/source configuration, retained only as a read fallback."""
        return self.app_paths.resources / "config" / "config.json"

    @property
    def user_tool_config_path(self) -> Path:
        """Mutable per-user scientific-tool configuration."""
        return self.app_paths.state / "config.json"

    def tool_destination(self, name: str) -> Path:
        return self.managed_tools_root / _validated_name(name)

    def environment_destination(self, name: str) -> Path:
        return self.managed_environments_root / _validated_name(name)

    def installed_tool(self, name: str) -> Path | None:
        return self._installed(self.tool_destination(name), self.legacy_tools_root, name)

    def environment_complete(self, name: str) -> bool:
        """True when the managed venv carries the completion marker.

        A marker-less venv (installed by an earlier version, or interrupted) is probed: if it passes,
        the marker is written and the venv is kept. A venv whose install is in progress (sentinel on
        disk, or an install running in this process) is never adopted. Failing probes are cached per
        (path, directory mtime) so status polling does not respawn the interpreter.
        """
        env = self.environment_destination(name)
        if (env / ENV_COMPLETE_MARKER).is_file():
            return True
        if name in _INSTALLING or (env / ENV_IN_PROGRESS_MARKER).exists():
            return False
        try:
            key = (str(env), env.stat().st_mtime_ns)
        except OSError:
            return False
        cached = _PROBE_CACHE.get(key)
        if cached is None:
            cached = self._probe_environment(env, name)
            _PROBE_CACHE[key] = cached
        if not cached:
            return False
        self.mark_environment_complete(name)
        return True

    def _probe_environment(self, env: Path, name: str) -> bool:
        python = env / "bin" / "python"
        if not python.is_file():
            return False
        try:
            result = subprocess.run([str(python), "-c", ENV_PROBES.get(name, "pass")],
                                    capture_output=True, timeout=_PROBE_TIMEOUT)
        except (OSError, subprocess.SubprocessError):
            return False
        return result.returncode == 0

    @staticmethod
    def _forget_probes(env: Path) -> None:
        for key in [k for k in _PROBE_CACHE if k[0] == str(env)]:
            del _PROBE_CACHE[key]

    def begin_environment_install(self, name: str) -> None:
        """Flag ``name`` as being installed. Call at the start of the sequence and again once the
        venv directory exists; the sentinel is removed only by mark_environment_complete."""
        env = self.environment_destination(name)
        _INSTALLING.add(name)
        self._forget_probes(env)
        if env.is_dir():
            try:
                (env / ENV_IN_PROGRESS_MARKER).write_text("installing\n")
            except OSError as exc:
                logger.warning("Could not write in-progress marker in %s: %s", env, exc)

    def end_environment_install(self, name: str) -> None:
        """Drop the in-process flag (success or failure); a leftover sentinel keeps the venv incomplete."""
        _INSTALLING.discard(name)

    def mark_environment_complete(self, name: str) -> None:
        env = self.environment_destination(name)
        if env.is_dir():
            try:
                (env / ENV_COMPLETE_MARKER).write_text("ok\n")
                (env / ENV_IN_PROGRESS_MARKER).unlink(missing_ok=True)
            except OSError as exc:
                logger.warning("Could not write install marker in %s: %s", env, exc)
        self._forget_probes(env)

    def discard_environment(self, env: Path) -> None:
        """Delete a managed venv directory; refuses anything outside the managed environments root."""
        root = self.managed_environments_root.resolve()
        target = Path(env).resolve()
        if target == root or root not in target.parents:
            raise ValueError(f"Refusing to delete {env}: not inside the managed environments root")
        shutil.rmtree(target)
        self._forget_probes(root / target.name)
        self._forget_probes(target)

    def reset_incomplete_environment(self, name: str) -> bool:
        """Delete the managed venv for ``name`` when it exists but is not complete. True if deleted."""
        env = self.environment_destination(name)
        if not (env.exists() or env.is_symlink()) or self.environment_complete(name):
            return False
        self.discard_environment(env)
        return True

    def installed_environment(self, name: str) -> Path | None:
        name = _validated_name(name)
        managed = self.environment_destination(name)
        # An incomplete managed venv is not installed; a source checkout may still have a legacy one.
        complete = managed.is_dir() and self.environment_complete(name)
        installed = self._installed(managed if complete else None, self.legacy_environments_root, name)
        if installed is not None or self.app_paths.packaged:
            return installed
        # HD-BET is a legacy exception: its environment lives beside the
        # source checkout rather than under ``.virtualenvs``.  It remains a
        # discovery-only fallback; new environments use environment_destination.
        legacy_tools_root = self.legacy_tools_root
        if legacy_tools_root is None:
            return None
        nested_legacy = legacy_tools_root / name / ".venv"
        return nested_legacy if nested_legacy.is_dir() else None

    @staticmethod
    def _installed(managed: Path | None, legacy_root: Path | None, name: str) -> Path | None:
        if managed is not None and managed.is_dir():
            return managed
        legacy = legacy_root / _validated_name(name) if legacy_root is not None else None
        if legacy is not None and legacy.is_dir():
            return legacy
        return None

    def tool_config_source(self) -> Path | None:
        """Return the current config source without creating or migrating it."""
        if self.user_tool_config_path.is_file():
            return self.user_tool_config_path
        if not self.app_paths.packaged and self.resource_config_path.is_file():
            return self.resource_config_path
        return None

    def read_tool_config(self) -> dict[str, Any]:
        source = self.tool_config_source()
        return read_json_object(source) if source is not None else {}

    def save_tool_config(self, updates: Mapping[str, Any]) -> dict[str, Any]:
        """Atomically merge updates into user state, preserving all current keys."""
        if not isinstance(updates, Mapping):
            raise TypeError("Tool configuration updates must be a mapping")
        merged = _merge_config(self.read_tool_config(), updates)
        write_json_atomic(self.user_tool_config_path, merged)
        return merged


TOOL_PATHS = ToolPaths(APP_PATHS)


__all__ = ["InvalidToolName", "TOOL_PATHS", "ToolPaths"]
