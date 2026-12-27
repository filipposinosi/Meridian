"""Merge, clamp, validate and persist module parameters."""
import hashlib
import json
import logging
import math
import os
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, NamedTuple, Optional

logger = logging.getLogger(__name__)


class ResolvedParams(NamedTuple):
    values: Dict[str, Any]
    non_defaults: Dict[str, Any]
    hash: str
    framework: Optional[str]


def _specs(module: str):
    from . import get_param_specs
    return get_param_specs(module)


def _is_num(v: Any) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def _is_finite_num(v: Any) -> bool:
    return _is_num(v) and math.isfinite(v)


def _canon(spec, value: Any) -> Any:
    """Canonical form so JSON (1) and Python (1.0) values hash identically."""
    if value is None:
        return None
    if spec.type == "number" and _is_finite_num(value):
        return float(value)
    if spec.type == "integer" and _is_finite_num(value):
        return int(round(value))
    if spec.type == "multiselect" and isinstance(value, (list, tuple)) and spec.options:
        order = {o: i for i, o in enumerate(spec.options)}
        return sorted(value, key=lambda x: order.get(x, len(order)))
    return value


def _coerce(spec, value: Any, module: str) -> Any:
    return _canon(spec, _coerce_raw(spec, value, module))


def _coerce_raw(spec, value: Any, module: str) -> Any:
    """Return a sanitized value, or spec.default when invalid."""
    if value is None:
        return None if spec.nullable else spec.default
    t = spec.type
    if t in ("number", "integer"):
        if not _is_finite_num(value):
            logger.warning("param %s.%s: non-numeric %r, using default", module, spec.name, value)
            return spec.default
        if spec.min is not None and value < spec.min:
            value = spec.min
        if spec.max is not None and value > spec.max:
            value = spec.max
        if t == "integer":
            value = round(value)  # half-even; integral floats become int
        return value
    if t == "boolean":
        if not isinstance(value, bool):
            logger.warning("param %s.%s: non-boolean %r, using default", module, spec.name, value)
            return spec.default
        return value
    if t == "select":
        if value not in (spec.options or []):
            logger.warning("param %s.%s: %r not in options, using default", module, spec.name, value)
            return spec.default
        return value
    if t == "multiselect":
        if not isinstance(value, (list, tuple)):
            logger.warning("param %s.%s: non-list %r, using default", module, spec.name, value)
            return spec.default
        allowed = spec.options or []
        out: List[Any] = []
        for v in value:
            if v in allowed and v not in out:
                out.append(v)
        if spec.min is not None and len(out) < spec.min:
            logger.warning("param %s.%s: fewer than %s items, using default", module, spec.name, spec.min)
            return spec.default
        return out
    return value


def _visible(rule: Any, framework: Optional[str], values: Dict[str, Any]) -> bool:
    """Evaluate a visible_when rule ({field,equals} | {field,in} | {all:[...]}) like the frontend."""
    if not rule:
        return True
    if "all" in rule:
        return all(_visible(r, framework, values) for r in rule["all"])
    field = rule.get("field")
    cur = framework if field == "choice" else values.get(field)
    if "equals" in rule:
        return cur == rule["equals"]
    if "in" in rule:
        return cur in rule["in"]
    return True


def resolve_params(module: str, opts: Optional[Dict[str, Any]], module_defaults: Optional[Dict[str, Any]] = None) -> ResolvedParams:
    opts = opts or {}
    framework = opts.get("choice")
    active = [s for s in _specs(module) if s.framework is None or s.framework == framework]
    known = {s.name for s in active}
    all_names = {s.name for s in _specs(module)}
    merged: Dict[str, Any] = {s.name: s.default for s in active}
    for source in (module_defaults or {}, opts.get("params") or {}):
        for key, val in source.items():
            if key not in known:
                if key in all_names:
                    logger.debug("param %s.%s: belongs to an inactive framework, dropped", module, key)
                else:
                    logger.warning("param %s.%s: unknown key dropped", module, key)
                continue
            merged[key] = val
    values: Dict[str, Any] = {}
    for s in active:
        values[s.name] = _coerce(s, merged[s.name], module)
    # Params hidden by visible_when cannot influence the outputs: keep them out of the hash and diff.
    shown = [s for s in active if _visible(s.visible_when, framework, values)]
    non_defaults = {s.name: values[s.name] for s in shown if values[s.name] != _canon(s, s.default)}
    hashed = {s.name: values[s.name] for s in shown if s.affects_output}
    digest = hashlib.sha256(
        json.dumps({"framework": framework, "values": hashed}, sort_keys=True, default=str).encode()
    ).hexdigest()[:12]
    return ResolvedParams(values, non_defaults, digest, framework)


def load_module_defaults(module: str) -> Dict[str, Any]:
    """Stored global param defaults for a module (settings.modules[module]); {} on any problem.

    The saved framework (``choice``) only preselects one in the UI: runs always name theirs."""
    try:
        from ...services.settings import settings_store
        val = (settings_store.load().get("modules") or {}).get(module)
        return {k: v for k, v in val.items() if k != "choice"} if isinstance(val, dict) else {}
    except Exception:
        return {}


def _check_value(module: str, key: str, val: Any, s) -> None:
    """Raise ValueError when ``val`` has the wrong type/options for spec ``s``."""
    if val is None:
        if not s.nullable:
            raise ValueError(f"{module}.{key}: null not allowed")
        return
    if s.type in ("number", "integer") and not _is_finite_num(val):
        raise ValueError(f"{module}.{key}: expected a finite number, got {val!r}")
    if s.type == "boolean" and not isinstance(val, bool):
        raise ValueError(f"{module}.{key}: expected a boolean, got {type(val).__name__}")
    if s.type == "select" and val not in (s.options or []):
        raise ValueError(f"{module}.{key}: {val!r} is not one of {list(s.options or [])}")
    if s.type == "multiselect" and not isinstance(val, list):
        raise ValueError(f"{module}.{key}: expected a list, got {type(val).__name__}")
    if s.type == "multiselect":
        bad = [v for v in val if v not in (s.options or [])]
        if bad:
            raise ValueError(f"{module}.{key}: {bad!r} not in {list(s.options or [])}")
        if s.min is not None and len(val) < s.min:
            raise ValueError(f"{module}.{key}: select at least {int(s.min)} item(s)")


def validate_module_params(module: str, params: Any, framework: Optional[str] = None) -> None:
    """Raise ValueError on wrong value TYPES. Range violations are clamped later.

    Several frameworks may declare a param with the same name but different options (e.g. ``device``).
    With ``framework`` the spec of that framework is used; without one (module defaults) a value is
    accepted when it is valid for any same-named spec.
    """
    if params is None:
        return
    if not isinstance(params, dict):
        raise ValueError(f"{module}: params must be an object")
    specs = _specs(module)
    fw = str(framework).lower() if framework else None
    for key, val in params.items():
        cands = [s for s in specs if s.name == key]
        if not cands:
            continue  # unknown keys are dropped (and logged) by resolve
        if fw:
            preferred = [s for s in cands if s.framework is None or str(s.framework).lower() == fw]
            cands = preferred or cands
        first_err: Optional[ValueError] = None
        for s in cands:
            try:
                _check_value(module, key, val, s)
                break
            except ValueError as e:
                first_err = first_err or e
        else:
            assert first_err is not None
            raise first_err


# Pre-existing flat entries of settings.modules that are not parameterised modules.
LEGACY_MODULE_SETTING_KEYS = frozenset({"filterTractograms", "lesionDistanceThresholdMm"})


def _clamp_default(specs, key: str, val: Any) -> Any:
    """Clamp a numeric default to the widest range declared for ``key`` and canonicalise int/float.

    Several frameworks may share a name with different ranges, so the union of their ranges is used."""
    cands = [sp for sp in specs if sp.name == key and sp.type in ("number", "integer")]
    if not cands or not _is_finite_num(val):
        return val
    lows = [sp.min for sp in cands]
    highs = [sp.max for sp in cands]
    if all(m is not None for m in lows):
        val = max(val, min(lows))
    if all(m is not None for m in highs):
        val = min(val, max(highs))
    if all(sp.type == "integer" for sp in cands):
        return int(round(val))
    return val


def _validate_legacy_module_setting(key: str, value: Any) -> None:
    if key == "filterTractograms" and not isinstance(value, dict):
        raise ValueError("modules.filterTractograms must be an object")
    if key == "lesionDistanceThresholdMm" and not (_is_finite_num(value) and value > 0):
        raise ValueError("modules.lesionDistanceThresholdMm must be a number greater than 0")


def sanitize_module_defaults(module: str, params: Any) -> Dict[str, Any]:
    """Validate and minimise a stored per-module defaults map ({param: value}).

    Raises ValueError for a module without param specs or wrong value types.
    Unknown keys are dropped, and so are values equal to the factory default
    (kept only when the name's default differs between frameworks).
    The reserved key ``choice`` holds the framework preselected for new workflows.
    """
    specs = _specs(module)
    if not specs:
        raise ValueError(f"Unknown module '{module}'")
    if not isinstance(params, dict):
        raise ValueError(f"{module}: defaults must be an object")
    validate_module_params(module, params)
    known = {s.name for s in specs}
    out: Dict[str, Any] = {}
    if params.get("choice") is not None:
        from ...core import get_module_options  # lazy: core imports the modules
        if params["choice"] not in [c["value"] for c in get_module_options(module).get("choices", [])]:
            raise ValueError(f"{module}: unknown framework {str(params['choice'])[:80]!r}")
        out["choice"] = params["choice"]
    for key, val in params.items():
        if key not in known:
            continue
        val = _clamp_default(specs, key, val)
        if all(_canon(sp, sp.default) == _canon(sp, val) for sp in specs if sp.name == key):
            continue
        out[key] = val
    return out


def sanitize_settings_updates(updates: Any) -> Any:
    """Return `updates` with the `modules` category validated and minimised."""
    if not isinstance(updates, dict) or not isinstance(updates.get("modules"), dict):
        return updates
    cleaned = {}
    for key, value in updates["modules"].items():
        if key in LEGACY_MODULE_SETTING_KEYS:
            _validate_legacy_module_setting(key, value)
            cleaned[key] = value
        else:
            cleaned[key] = sanitize_module_defaults(key, value)
    return {**updates, "modules": cleaned}


# Choices that existed once and were removed; saved selections naming them are rejected, not run
# as a different framework.
REMOVED_CHOICES: Dict[str, frozenset] = {"autotracking": frozenset({"tractcloud", "fodseg", "3", "4"})}


def validate_module_options(module_options: Optional[Dict[str, Any]]) -> None:
    """Validate the choice and opts["params"] for every module in a module_options mapping."""
    for mod, opts in (module_options or {}).items():
        if not isinstance(opts, dict):
            continue
        choice = opts.get("choice") or opts.get("framework")
        if choice and str(choice).lower() in REMOVED_CHOICES.get(mod, ()):
            raise ValueError(f"{mod}: framework {choice!r} is no longer available")
        if mod == "reconstruction":
            from ..reconstruction import check_algorithm_name  # lazy: reconstruction imports core
            for key in ("choice", "algorithm"):
                if opts.get(key):
                    check_algorithm_name(opts[key])
        if "params" in opts:
            validate_module_params(mod, opts["params"], opts.get("choice") or opts.get("framework"))


def _atomic_write_json(path: Path, payload: Dict[str, Any]) -> None:
    """Write via a temp sibling + os.replace so a crash never leaves a truncated sidecar."""
    tmp = path.with_name(path.name + ".tmp")
    try:
        tmp.write_text(json.dumps(payload, indent=2, default=str))
        os.replace(tmp, path)
    except BaseException:
        try:
            tmp.unlink()
        except OSError:
            pass
        raise


def write_params_sidecar(out_dir, module: str, resolved: ResolvedParams, tool: str, image: Optional[str],
                         inputs: Optional[Dict[str, str]] = None) -> Path:
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    path = out / "params.json"
    history: List[Dict[str, Any]] = []
    prev = None
    if path.exists():
        try:
            prev = json.loads(path.read_text())
        except (OSError, ValueError):
            prev = None
    if isinstance(prev, dict):
        history = list(prev.get("history") or [])
        if prev.get("hash") is not None and prev.get("hash") != resolved.hash:
            history.append({k: v for k, v in prev.items() if k not in ("history", "status")})
    entry = {
        "module": module,
        "framework": resolved.framework,
        "tool": tool,
        "image": image,
        "values": resolved.values,
        "non_defaults": resolved.non_defaults,
        "hash": resolved.hash,
        "status": "complete",
        # Unique per successful run: downstream modules compare it to detect a regenerated input.
        "run_stamp": uuid.uuid4().hex,
        "inputs": dict(inputs or {}),
        "written_at": datetime.now(timezone.utc).isoformat(),
        "history": history,
    }
    _atomic_write_json(path, entry)
    return path


INCOMPLETE = "incomplete"  # sentinel that never equals a real hash


def read_params_hash(out_dir) -> Optional[str]:
    """Stored hash; INCOMPLETE if a run was started but not finished (or the sidecar is
    present but unreadable/corrupt); None if there is no sidecar."""
    path = Path(out_dir) / "params.json"
    if not path.exists():
        return None
    try:
        data = json.loads(path.read_text())
    except (OSError, ValueError):
        return INCOMPLETE
    if not isinstance(data, dict):
        return INCOMPLETE
    if data.get("status", "complete") != "complete":
        return INCOMPLETE
    return data.get("hash")


def mark_params_incomplete(out_dir) -> None:
    """Flag the sidecar as 'running' before (re)launching a tool; creates a stub if absent."""
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    path = out / "params.json"
    data: Dict[str, Any] = {}
    try:
        prev = json.loads(path.read_text())
        if isinstance(prev, dict):
            data = prev
    except (OSError, ValueError):
        pass
    data["status"] = "running"
    if data.get("run_stamp"):
        # The output is being regenerated: whatever was built on the old stamp is stale from now on.
        data["run_stamp"] = "pending-" + uuid.uuid4().hex
    _atomic_write_json(path, data)


# --- Upstream/downstream identity -------------------------------------------------------------
# module -> upstream modules whose outputs it consumes. The params hash says nothing about inputs,
# so each sidecar also records the upstream run_stamp(s) it was computed from.
UPSTREAM_MODULES: Dict[str, tuple] = {
    "reconstruction": ("preprocessing",),
    "autotracking": ("reconstruction", "preprocessing"),
    "trackBundles": ("reconstruction",),
    "lesionSegmentation": ("preprocessing",),
    "segmentBrainStructures": ("lesionInpainting",),
}


def _read_sidecar(out_dir) -> Dict[str, Any]:
    try:
        data = json.loads((Path(out_dir) / "params.json").read_text())
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def read_run_stamp(out_dir) -> Optional[str]:
    stamp = _read_sidecar(out_dir).get("run_stamp")
    return stamp if isinstance(stamp, str) and stamp else None


def _reconstruction_stamp(sp) -> Optional[str]:
    root = Path(sp.processed)
    fod = sp.fod_file
    if fod:
        try:
            top = root / Path(fod).resolve().relative_to(root.resolve()).parts[0]
            stamp = read_run_stamp(top)
            if stamp:
                return stamp
        except (ValueError, IndexError, OSError):
            pass
    stamps = []
    if root.is_dir():
        for d in sorted(root.iterdir()):
            if d.is_dir() and _read_sidecar(d).get("module") == "reconstruction":
                stamp = read_run_stamp(d)
                if stamp:
                    stamps.append(stamp)
    return "+".join(stamps) or None


def upstream_stamps(sp, module: str) -> Dict[str, str]:
    """Current run_stamp of every upstream module of ``module`` that has one (legacy outputs have none)."""
    out: Dict[str, str] = {}
    for up in UPSTREAM_MODULES.get(module, ()):
        if up == "preprocessing":
            stamp = read_run_stamp(Path(sp.processed) / "preprocessing")
        elif up == "reconstruction":
            stamp = _reconstruction_stamp(sp)
        elif up == "lesionInpainting":
            stamp = read_run_stamp(Path(sp.native_anat) / "LIT")
        else:
            stamp = None
        if stamp:
            out[up] = stamp
    return out


def stale_upstream(sp, module: str, out_dir) -> Optional[str]:
    """Name of an upstream module whose output changed since ``out_dir`` was computed, else None.

    Only positive evidence counts: the upstream has a stamp and the recorded one differs or is missing.
    """
    recorded = _read_sidecar(out_dir).get("inputs")
    recorded = recorded if isinstance(recorded, dict) else {}
    for name, current in upstream_stamps(sp, module).items():
        if recorded.get(name) != current:
            return name
    return None


def log_stale_upstream(log, name: str) -> None:
    log(f"{name} output changed since this was computed – recomputing")
