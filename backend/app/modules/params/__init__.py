"""Declarative per-module parameter specs (source of truth for the Options UI)."""
from dataclasses import dataclass
from typing import Any, Dict, List, Optional

_REGISTRY: Dict[str, List["ParamSpec"]] = {}


@dataclass
class ParamSpec:
    name: str
    type: str  # number | integer | boolean | select | multiselect
    default: Any = None
    tier: str = "basic"  # basic | advanced | expert
    framework: Optional[str] = None  # module `choice` value; None = all
    min: Optional[float] = None
    max: Optional[float] = None
    step: Optional[float] = None
    unit: Optional[str] = None
    options: Optional[List[Any]] = None
    option_labels: Optional[Dict[Any, str]] = None
    visible_when: Optional[Dict[str, Any]] = None
    group: Optional[str] = None
    label: Optional[str] = None
    help: Optional[str] = None
    nullable: bool = False
    cli: Optional[str] = None
    affects_output: bool = True  # False: excluded from the params hash (e.g. thread counts)


def register_params(module: str, specs: List[ParamSpec]) -> None:
    _REGISTRY[module] = list(specs)


def get_param_specs(module: str) -> List[ParamSpec]:
    return list(_REGISTRY.get(module, []))


from .resolve import (  # noqa: E402
    ResolvedParams, resolve_params, load_module_defaults, validate_module_params, validate_module_options,
    sanitize_module_defaults, sanitize_settings_updates,
    write_params_sidecar, read_params_hash, mark_params_incomplete,
    read_run_stamp, upstream_stamps, stale_upstream, log_stale_upstream,
)

__all__ = [
    "ParamSpec", "register_params", "get_param_specs", "ResolvedParams",
    "resolve_params", "load_module_defaults", "validate_module_params", "validate_module_options", "sanitize_module_defaults", "sanitize_settings_updates", "write_params_sidecar", "read_params_hash", "mark_params_incomplete",
]

from . import preprocessing as _preprocessing_specs  # noqa: E402,F401  (registers specs)

from . import reconstruction as _reconstruction_specs  # noqa: E402,F401  (registers specs)

from . import autotracking as _autotracking_specs  # noqa: E402,F401  (registers specs)

from . import segment_brain_structures as _sbs_specs  # noqa: E402,F401  (registers specs)

from . import lesion_segmentation as _lesionseg_specs  # noqa: E402,F401  (registers specs)

from . import lesion_inpainting as _lesioninp_specs  # noqa: E402,F401  (registers specs)

from . import synthstrip as _synthstrip_specs  # noqa: E402,F401  (registers specs)
