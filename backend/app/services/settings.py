"""Settings and saved-pipeline persistence, shared by API and scientific modules."""
from contextlib import contextmanager
from copy import deepcopy
from datetime import datetime
from pathlib import Path
from threading import RLock
from typing import Any
from uuid import uuid4

from ..paths import APP_PATHS
from .persistence import StateFileError, read_json_object, write_json_atomic


VALID_REGISTRATION_LEVELS = (8, 4, 2, 1)

DEFAULT_SETTINGS: dict[str, dict[str, Any]] = {
    "general": {
        # None until the user saves a language, so the detected/migrated UI language is not clobbered.
        "language": None,
        "theme": "light",
        "startLayout": "hero",
        # Live (viewer) registration pyramid: shrink factors from coarsest down to finest.
        "registrationCoarsestLevel": 4,
        "registrationFinestLevel": 1,
        # User-supplied FreeSurfer license file. Never bundled with the app;
        # chosen in Settings and read from this absolute path at runtime.
        "freesurfer_license_path": None,
        # First-run installation wizard: set once the user finishes or skips it.
        "setupWizardCompleted": False,
        # First-launch acknowledgement that Meridian is research software, not a clinical
        # decision tool: {"version": int, "acceptedAt": ISO-8601 str, "appVersion": str}.
        "researchDisclaimer": None,
    },
    "user_preferences": {
        "saved_pipelines": [], "default_pipeline_id": None,
    },
    "modules": {},
}


SUPPORTED_LANGUAGES = ("en", "es", "it", "pt", "zh")


def _is_str_or_none(value: Any) -> bool:
    return value is None or isinstance(value, str)


def _is_disclaimer_record(value: Any) -> bool:
    if value is None:
        return True
    return (isinstance(value, dict) and set(value) <= {"version", "acceptedAt", "appVersion"}
            and isinstance(value.get("version"), int) and not isinstance(value.get("version"), bool)
            and value["version"] >= 1
            and isinstance(value.get("acceptedAt"), str) and 0 < len(value["acceptedAt"]) <= 64
            and isinstance(value.get("appVersion", ""), str) and len(value.get("appVersion", "")) <= 32)


def _is_level(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value in VALID_REGISTRATION_LEVELS


# category -> key -> predicate. Writes outside this whitelist are rejected (422).
SETTING_VALIDATORS: dict[str, dict[str, Any]] = {
    "general": {
        "language": lambda v: v is None or v in SUPPORTED_LANGUAGES,
        "theme": lambda v: v in ("light", "dark"),
        "startLayout": lambda v: v in ("hero", "grid"),
        "registrationCoarsestLevel": _is_level,
        "registrationFinestLevel": _is_level,
        "freesurfer_license_path": _is_str_or_none,
        "setupWizardCompleted": lambda v: isinstance(v, bool),
        "researchDisclaimer": _is_disclaimer_record,
    },
    "user_preferences": {
        "saved_pipelines": lambda v: isinstance(v, list) and all(isinstance(p, dict) for p in v),
        "default_pipeline_id": _is_str_or_none,
    },
}


def validate_settings_updates(updates: Any) -> None:
    """Raise ValueError for unknown categories/keys or wrong value types in a settings write."""
    if not isinstance(updates, dict):
        raise ValueError("Settings update must be an object")
    for category, values in updates.items():
        if category not in DEFAULT_SETTINGS:
            raise ValueError(f"Unknown settings category '{category}'")
        if not isinstance(values, dict):
            raise ValueError("Each settings category must contain an object")
        rules = SETTING_VALIDATORS.get(category)
        if rules is None:  # modules: validated per module by sanitize_settings_updates
            continue
        for key, value in values.items():
            if key not in rules:
                raise ValueError(f"Unknown setting '{category}.{key}'")
            if not rules[key](value):
                raise ValueError(f"Invalid value for '{category}.{key}'")


class PipelineNotFound(KeyError):
    pass


def _keep_registration_levels_ordered(general: dict, written: dict) -> None:
    """Never store coarsest < finest.

    Writing one bound past the other drags the other along (the Settings UI saves
    the two keys as separate requests). Writing both at once in the wrong order is
    rejected.
    """
    coarse_key, fine_key = "registrationCoarsestLevel", "registrationFinestLevel"
    coarsest, finest = general.get(coarse_key, 4), general.get(fine_key, 1)
    if not (_is_level(coarsest) and _is_level(finest)) or coarsest >= finest:
        return
    if coarse_key in written and fine_key in written:
        raise ValueError("registrationCoarsestLevel must be greater than or equal to registrationFinestLevel")
    if coarse_key in written:
        general[fine_key] = coarsest
    else:
        general[coarse_key] = finest


class SettingsStore:
    def __init__(self, path: Path, legacy_path: Path | None = None):
        self.path = path
        self.legacy_path = legacy_path
        self.lock = RLock()

    def load(self) -> dict:
        with self.lock:
            source = self.path if self.path.exists() else self.legacy_path
            raw = read_json_object(source) if source is not None and source.exists() else {}
            if raw.get("schema_version", 1) != 1:
                raise StateFileError("Unsupported settings schema version")
            settings = deepcopy(DEFAULT_SETTINGS)
            for key, value in raw.items():
                if key in DEFAULT_SETTINGS:
                    if not isinstance(value, dict):
                        raise StateFileError(f"Invalid settings category: {key}")
                    settings[key].update(value)
                else:
                    settings[key] = value
            # Retired setting (ANTs is the only registration method): drop it from older files.
            settings["general"].pop("registrationMethod", None)
            # Preserve the existing API shape; the schema stamp is a disk concern.
            settings.pop("schema_version", None)
            return settings

    @contextmanager
    def transaction(self):
        with self.lock:
            settings = self.load()
            yield settings
            write_json_atomic(self.path, {**settings, "schema_version": 1})

    def update(self, updates: dict) -> None:
        if any(not isinstance(value, dict) for value in updates.values()):
            raise ValueError("Each settings category must contain an object")
        if "schema_version" in updates:
            raise ValueError("The settings schema version is managed by Meridian")
        with self.transaction() as settings:
            for category, values in updates.items():
                if not isinstance(settings.get(category, {}), dict):
                    raise ValueError(f"Settings category '{category}' is not an object")
                settings.setdefault(category, {}).update(values)
            _keep_registration_levels_ordered(settings.get("general", {}), updates.get("general", {}))

    def registration_levels(self) -> tuple[int, ...]:
        """Live-registration shrink factors, coarsest -> finest (powers of two).

        Invalid values fall back to their defaults (4 / 1); an inverted pair
        (coarsest < finest) falls back to the defaults for both.
        """
        general = self.load()["general"]

        def pick(key: str, default: int) -> int:
            value = general.get(key, default)
            if isinstance(value, bool):
                return default
            try:
                value = int(value)
            except (TypeError, ValueError):
                return default
            return value if value in VALID_REGISTRATION_LEVELS else default

        coarsest = pick("registrationCoarsestLevel", 4)
        finest = pick("registrationFinestLevel", 1)
        if coarsest < finest:
            coarsest, finest = 4, 1
        return tuple(f for f in VALID_REGISTRATION_LEVELS if finest <= f <= coarsest)

    def pipelines(self) -> list[dict]:
        return self.load()["user_preferences"]["saved_pipelines"]

    def create_pipeline(self, name: str, modules: list[str], module_settings: dict) -> dict:
        pipeline = {
            "id": str(uuid4()), "name": name, "modules": modules,
            "module_settings": module_settings, "created_at": datetime.now().isoformat(),
        }
        with self.transaction() as settings:
            settings["user_preferences"]["saved_pipelines"].append(pipeline)
        return pipeline

    def change_pipeline(self, pipeline_id: str, *, replacement: dict | None = None, delete: bool = False) -> dict:
        with self.transaction() as settings:
            prefs = settings["user_preferences"]
            pipelines = prefs["saved_pipelines"]
            pipeline = next((item for item in pipelines if item["id"] == pipeline_id), None)
            if pipeline is None:
                raise PipelineNotFound(pipeline_id)
            if delete:
                pipelines.remove(pipeline)
                if prefs["default_pipeline_id"] == pipeline_id:
                    prefs["default_pipeline_id"] = None
            elif replacement is not None:
                pipeline.update(replacement)
            else:
                prefs["default_pipeline_id"] = pipeline_id
        return pipeline


settings_store = SettingsStore(APP_PATHS.settings_file, APP_PATHS.legacy_settings_file)
