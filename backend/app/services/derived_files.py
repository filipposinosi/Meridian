"""Helpers shared by routes that must ignore derived/cache copies of subject files."""
from __future__ import annotations

import re
from pathlib import Path

# Cache / scratch locations and derived-copy markers that must never be mistaken
# for a subject's primary segmentation or lesion mask.
_DERIVED_DIRS = {"cache", "session_temps", "tmp", "temp"}
_SPACE_RE = re.compile(r"_space-([a-z0-9]+)")
_NATIVE_SPACES = {"qsiprep", "native"}


def is_derived_copy(path: Path, base: Path) -> bool:
    """True for cache copies (``_no24``), session temps and warped (``_space-mni`` ...) copies."""
    try:
        parts = [x.lower() for x in path.relative_to(base).parts]
    except ValueError:
        parts = [x.lower() for x in path.parts]
    if any(x in _DERIVED_DIRS for x in parts[:-1]):
        return True
    name = path.name.lower()
    if "_no24" in name:
        return True
    return any(m not in _NATIVE_SPACES for m in _SPACE_RE.findall(name))
