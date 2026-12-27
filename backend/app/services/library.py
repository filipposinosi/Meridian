"""One active library per backend lifetime; changes are staged for next startup."""
import os
from pathlib import Path
import tempfile
from threading import Lock

from ..paths import APP_PATHS, AppPaths, absolute_path
from .persistence import StateFileError, read_json_object, write_json_atomic


class LibraryUnavailable(RuntimeError):
    pass


def require_library_root(root: Path) -> Path:
    if not root.is_dir():
        raise LibraryUnavailable("The subjects library is unavailable. Reconnect its drive or choose another folder in Settings.")
    return root


class LibraryService:
    def __init__(self, paths: AppPaths):
        self.paths = paths
        self.lock = Lock()
        # A corrupt library.json must not stop the backend from starting: fall back to the
        # default root and surface the problem through status(). The file is never touched here.
        self.config_error: str | None = None
        configured, self.config_error = self._configured_root_or_error()
        self.active_root = paths.library_override or configured or paths.default_library
        # First launch of a packaged app: ~/Documents/Meridian does not exist yet and nothing else
        # creates it, so the very first import would fail with LibraryUnavailable.
        if (paths.packaged and configured is None and paths.library_override is None
                and self.active_root == paths.default_library and not self.active_root.exists()):
            try:
                self.active_root.mkdir(parents=True, exist_ok=True)
            except OSError:
                pass  # still reported through status()["available"]

    def _configured_root_or_error(self) -> tuple[Path | None, str | None]:
        try:
            return self._configured_root(), None
        except StateFileError as exc:
            return None, str(exc)

    def _configured_root(self) -> Path | None:
        if not self.paths.library_file.exists():
            return None
        value = read_json_object(self.paths.library_file)
        if value.get("schema_version") != 1 or not isinstance(value.get("root"), str):
            raise StateFileError("Invalid library configuration")
        return absolute_path(value["root"])

    def status(self) -> dict:
        configured, config_error = self._configured_root_or_error()
        next_root = self.paths.library_override or configured or self.paths.default_library
        return {
            "active_path": str(self.active_root),
            "next_path": str(next_root),
            "restart_required": next_root != self.active_root,
            "available": self.active_root.is_dir(),
            "environment_override": self.paths.library_override is not None,
            "settings_path": str(self.paths.settings_file),
            "logs_path": str(self.paths.logs),
            "config_error": config_error,
        }

    def stage(self, value: str) -> dict:
        if self.paths.library_override is not None:
            raise ValueError("MERIDIAN_DATA_ROOT controls this session. Remove the terminal override to change the library in Settings.")
        if not value.strip():
            raise ValueError("Choose an existing subjects folder")
        root = absolute_path(value)
        if root == Path(root.anchor):
            raise ValueError("Choose a subjects folder, not the filesystem root")
        for reserved in (self.paths.resources, self.paths.state):
            if root == reserved or reserved in root.parents:
                raise ValueError("The subjects library must be outside Meridian's application and settings folders")
        if not root.is_dir():
            raise ValueError("The selected folder does not exist or is unavailable")
        try:
            # Probe effective access; os.access alone is not sufficient for ACLs or mounts.
            with os.scandir(root) as entries:
                next(entries, None)
            with tempfile.TemporaryFile(dir=root):
                pass
        except OSError as exc:
            raise ValueError("Meridian needs read and write access to the selected folder") from exc
        with self.lock:
            write_json_atomic(self.paths.library_file, {"schema_version": 1, "root": str(root)})
            return self.status()


library_service = LibraryService(APP_PATHS)
