"""Application resources and writable state, independent of the active library.

Environment overrides support source development, tests, and the desktop launcher.
Resolving paths never creates directories or writes into the installation.
"""
from dataclasses import dataclass
import os
from pathlib import Path
import sys
from typing import Mapping


def absolute_path(value: str) -> Path:
    path = Path(value).expanduser()
    if not path.is_absolute():
        raise ValueError("Meridian paths must be absolute")
    return path.resolve()


@dataclass(frozen=True)
class AppPaths:
    resources: Path
    state: Path
    default_library: Path
    library_override: Path | None = None
    # Kept last so existing AppPaths(resources, state, library, override) callers
    # remain valid while services can distinguish a source checkout from a bundle.
    packaged: bool = False

    @property
    def settings_file(self) -> Path:
        return self.state / "settings.json"

    @property
    def legacy_settings_file(self) -> Path:
        return self.resources / "config" / "settings.json"

    @property
    def library_file(self) -> Path:
        return self.state / "library.json"

    @property
    def logs(self) -> Path:
        return self.state / "logs"


def resolve_app_paths(
    env: Mapping[str, str] | None = None,
    *,
    home: Path | None = None,
    platform: str | None = None,
    resources: Path | None = None,
    packaged: bool | None = None,
) -> AppPaths:
    env = os.environ if env is None else env
    home = Path.home() if home is None else home
    platform = sys.platform if platform is None else platform
    packaged = (bool(getattr(sys, "frozen", False)) or env.get("MERIDIAN_PACKAGED") == "1") if packaged is None else packaged
    resources = resources or Path(__file__).resolve().parents[2]
    if env.get("MERIDIAN_RESOURCE_ROOT"):
        resources = absolute_path(env["MERIDIAN_RESOURCE_ROOT"])
    development = env.get("MERIDIAN_DEV") == "1" and not packaged
    if env.get("MERIDIAN_STATE_ROOT"):
        state = absolute_path(env["MERIDIAN_STATE_ROOT"])
    elif platform == "darwin":
        state = home / "Library" / "Application Support" / ("Meridian-dev" if development else "Meridian")
    else:
        xdg = Path(env.get("XDG_DATA_HOME", ""))
        base = xdg if xdg.is_absolute() else home / ".local" / "share"
        state = base / ("meridian-dev" if development else "meridian")
    # Existing source checkouts continue to discover the existing library.
    # Packaged apps must never treat the parent of their resources as subject data.
    default_library = home / "Documents" / "Meridian" if packaged else resources.parent
    override = absolute_path(env["MERIDIAN_DATA_ROOT"]) if env.get("MERIDIAN_DATA_ROOT") else None
    return AppPaths(resources.resolve(), state.resolve(), default_library.resolve(), override, packaged)


APP_PATHS = resolve_app_paths()
