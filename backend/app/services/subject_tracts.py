"""Subject tractogram / scalar-map discovery shared by several routes."""
from __future__ import annotations

from pathlib import Path
from typing import Optional

from ..core import SubjectPaths


def list_tract_files(subject_id: str, root: Path) -> list[dict[str, str]]:
    """``.tck``/``.trk`` files under ``processed/tracts`` (a ``.tck`` wins over a same-named ``.trk``)."""
    tracts_dir = SubjectPaths(subject_id).tracts
    if not tracts_dir.is_dir():
        return []
    by_base: dict[str, dict[str, str]] = {}
    for path in sorted(list(tracts_dir.rglob('*.tck')) + list(tracts_dir.rglob('*.trk')), key=lambda p: p.name.lower()):
        try:
            rel = str(path.relative_to(root))
        except ValueError:
            continue
        base = path.name.rsplit('.', 1)[0]
        existing = by_base.get(base)
        if existing is None or path.suffix.lower() == '.tck':
            by_base[base] = {'name': path.name, 'path': rel}
    return sorted(by_base.values(), key=lambda item: item['name'].lower())


def find_scalar_map(sp: SubjectPaths, metric: str) -> Optional[Path]:
    """Locate ``scalar_<metric>.nii.gz`` under processed/ (ADC is MD's MRtrix name).

    Several reconstructions may each write one; the choice is deterministic
    (shortest path, then lexicographic)."""
    scalar_metric = 'adc' if metric == 'md' else metric
    candidates = sorted(sp.processed.rglob(f'scalar_{scalar_metric}.nii.gz'), key=lambda p: (len(str(p)), str(p)))
    return candidates[0] if candidates else None
