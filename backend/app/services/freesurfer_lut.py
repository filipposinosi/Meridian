"""FreeSurfer/SynthSeg colour lookup table loading.

Extracted verbatim from ``app/routes/main.py``. Shared by the segmentation
route (main.py) and the longitudinal-analysis route, which previously
imported it from main.py directly — a routes-importing-routes edge that this
module removes.
"""
from __future__ import annotations

from typing import Dict, Optional

from ..core import CONFIG_DIR

_FS_COLOR_LUT_CACHE: Optional[Dict[int, str]] = None


def _load_freesurfer_lut() -> Dict[int, str]:
    """Map FreeSurfer/SynthSeg integer label IDs to structure names, cached after first load."""
    global _FS_COLOR_LUT_CACHE
    if _FS_COLOR_LUT_CACHE is not None:
        return _FS_COLOR_LUT_CACHE
    lut: Dict[int, str] = {}
    lut_path = CONFIG_DIR / 'FreeSurferColorLUT.txt'
    if lut_path.exists():
        for line in lut_path.read_text().splitlines():
            line = line.strip()
            if not line or line.startswith('#'):
                continue
            parts = line.split()
            if len(parts) < 2:
                continue
            try:
                label_id = int(parts[0])
            except ValueError:
                continue
            lut[label_id] = parts[1]
    _FS_COLOR_LUT_CACHE = lut
    return lut
