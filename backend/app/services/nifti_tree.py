"""NIfTI subject-tree building and space inference.

Extracted verbatim from ``app/routes/main.py``. ``_friendly_volume_name``,
``_infer_space_nibabel``, ``_build_ref_keys`` and ``_nib_affine_key`` are
shared across cluster boundaries — used by the nifti-tree route as well as
the registration/warp-to-mni routes — so they live here as a service rather
than in either route module.
"""
from __future__ import annotations

import os
import re
from pathlib import Path
from typing import Any, Dict, Optional, Tuple

import nibabel as nib


def _friendly_volume_name(filename: str) -> str:
    """Minimal display name: strip extension, sub-*, space-*, desc-* and ACPC,
    then replace separators with spaces.

    Keeps the rest of the filename intact (e.g. acq, dseg, lesion, T1w, etc.)
    — only the common BIDS prefixes and the file extension are removed.
    Example:
      sub-001_space-ACPC_desc-preproc_T1w.nii.gz -> "T1w"
    """
    stem = filename
    for ext in ('.nii.gz', '.nii', '.mgz', '.mif'):
        if stem.lower().endswith(ext):
            stem = stem[:-len(ext)]
            break
    # Remove BIDS entities that are not informative for display
    stem = re.sub(r'sub-[^_\s]+', '', stem, flags=re.IGNORECASE)
    stem = re.sub(r'space-[^_\s]+', '', stem, flags=re.IGNORECASE)
    stem = re.sub(r'desc-[^_\s]+', '', stem, flags=re.IGNORECASE)
    # ACPC is a space value that survives the space-* strip when it appears
    # standalone (e.g. "..._ACPC_..." or "ACPC" ) — remove it explicitly
    stem = re.sub(r'\bACPC\b', '', stem, flags=re.IGNORECASE)
    # Replace common separators with spaces: underscore, hyphen, en dash, em dash
    stem = stem.replace('_', ' ').replace('-', ' ').replace('–', ' ').replace('—', ' ')
    # Scalar prefix (scalar_fa, scalar_dec, etc) should not appear in UI – only the metric remains
    stem = re.sub(r'\bscalar\b', '', stem, flags=re.IGNORECASE)
    # Collapse whitespace and trim
    stem = re.sub(r'\s+', ' ', stem).strip()
    if not stem:
        base = os.path.basename(filename)
        for ext in ('.nii.gz', '.nii', '.mgz', '.mif'):
            if base.lower().endswith(ext):
                base = base[:-len(ext)]
                break
        return base
    return stem


def _build_tree(base: str, rel: str = '', ref_keys: Optional[dict] = None) -> Dict[str, Any]:
    path = os.path.join(base, rel)
    entries = []
    try:
        with os.scandir(path) as it:
            for e in it:
                if e.name.startswith('.') or (rel == 'processed' and e.name == 'preprocessing_bk'):
                    continue
                sub_rel = os.path.join(rel, e.name) if rel else e.name
                if e.is_dir(follow_symlinks=False):
                    child = _build_tree(base, sub_rel, ref_keys)
                    if child['children']:
                        entries.append(child)
                elif e.is_file():
                    lower = e.name.lower()
                    is_volume = lower.endswith('.nii') or lower.endswith('.nii.gz') or lower.endswith('.mgz')
                    if is_volume or lower.endswith('.tck') or lower.endswith('.trk') or lower.endswith('.mif'):
                        node = {'name': e.name, 'path': sub_rel, 'type': 'file'}
                        if is_volume:
                            node['display'] = _friendly_volume_name(e.name)
                            node['space'] = _infer_space_nibabel(Path(path) / e.name, ref_keys or {})
                        entries.append(node)
    except Exception:
        pass
    display_name = os.path.basename(rel) if rel else ''
    return {'name': display_name, 'path': rel, 'type': 'dir', 'children': sorted(entries, key=lambda x: (x['type']!='dir', x['name'].lower()))}

# -------------------------------------------------------------
# Registration tree with space inference
# -------------------------------------------------------------
def _nib_affine_key(p: Path) -> Optional[Tuple[Tuple[float, ...], Tuple[int, ...]]]:
    """Return a hashable (affine_tuple, shape_tuple) for a NIfTI/MGZ file, or None on failure."""
    try:
        img: Any = nib.load(str(p))
        aff = img.affine
        shape = tuple(img.shape[:3])
        rounded = tuple(round(float(v), 2) for v in aff.flatten())
        return (rounded, shape)
    except Exception:
        return None


def _infer_space_nibabel(p: Path, ref_keys: dict) -> str:
    """Compare nibabel affine+shape against known reference keys."""
    key = _nib_affine_key(p)
    if key is None:
        return 'unknown'
    for space_name, ref_key in ref_keys.items():
        if ref_key and key == ref_key:
            return space_name
    return 'unknown'


def _build_ref_keys(sp: Any) -> dict:
    refs = {}
    qsiprep = sp.structural_preproc
    if qsiprep and qsiprep.exists():
        refs['mni'] = qsiprep
    native = sp.native_anat / f'sub-{sp.subject_id}_T1w.nii.gz'
    if native.exists():
        refs['native'] = native
    fs_orig = sp.freesurfer / f'sub-{sp.subject_id}' / 'mri' / 'orig.mgz'
    if fs_orig.exists():
        refs['freesurfer'] = fs_orig
    elif (sp.freesurfer / f'sub-{sp.subject_id}' / 'mri' / 'native.mgz').exists():
        refs['freesurfer'] = sp.freesurfer / f'sub-{sp.subject_id}' / 'mri' / 'native.mgz'
    return {k: _nib_affine_key(v) for k, v in refs.items()}
