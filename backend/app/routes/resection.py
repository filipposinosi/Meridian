"""Resection planning and mask-impact routes.

Extracted verbatim from ``app/routes/main.py``: resection-plan CRUD
(save/list/delete/mask-ras/history), per-plan and arbitrary-mask
tract-impact, and TCK-connectivity matrices (from-tractogram,
post-resection, post-mask).

The TCK engine lives in ``app/services/tck_matrix.py``; only the names used
by this cluster are imported here. Shared helpers are not moved here; imports come only from ``..core``,
``..utils``, and ``..services.*`` so that no route module ever imports from
another route module (routes must never import from other routes).
"""
import hashlib
import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import Any, Optional, cast

from fastapi import APIRouter, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse, Response
import nibabel as nib
from nibabel.orientations import apply_orientation, axcodes2ornt, io_orientation, ornt_transform
import numpy as np

from ..core import SubjectPaths
from ..services.tck_matrix import (
    _compute_tck_matrix,
    _find_sift_weights,
    _find_tractogram,
    _load_tck_matrix_scoped,
    validate_atlas_id,
)
from ..utils import _safe_subject_root, safe_join, sanitize_name

router = APIRouter()

# ── Resection Plans ──────────────────────────────────────────────────────────

@router.get('/subjects/{subject_id}/resection-plans')
def list_resection_plans(subject_id: str):
    root = _safe_subject_root(subject_id)
    plans_dir = SubjectPaths(subject_id).resection_plans
    if not plans_dir.exists():
        return []
    result = []
    for mask_file in sorted(plans_dir.glob('*.nii.gz')):
        raw = mask_file.name  # e.g. "Plan_A.nii.gz"
        name = raw[:-7] if raw.endswith('.nii.gz') else raw  # strip .nii.gz
        history_file = plans_dir / f'{name}_history.json'
        if not history_file.exists():
            continue
        try:
            with open(history_file) as f:
                meta = json.load(f)
            volume_path = meta.get('volumePath', '')
        except Exception:
            volume_path = ''
        result.append({
            'name': name,
            'maskPath': f'processed/resection_plans/{mask_file.name}',
            'historyPath': f'processed/resection_plans/{history_file.name}',
            'volumePath': volume_path,
        })
    return result


@router.post('/subjects/{subject_id}/save-resection-plan')
async def save_resection_plan(
    subject_id: str,
    name: str = Form(...),
    mask: UploadFile = File(...),
    ref_volume: str = Form(...),
    draw_dims: str = Form(...),
    history: UploadFile = File(...),
):
    root = _safe_subject_root(subject_id)
    plans_dir = SubjectPaths(subject_id).resection_plans
    plans_dir.mkdir(parents=True, exist_ok=True)

    safe_name = sanitize_name(name)
    if not safe_name or safe_name in ('.', '..'):
        raise HTTPException(status_code=400, detail='Invalid plan name')
    mask_path = plans_dir / f'{safe_name}.nii.gz'
    history_path = plans_dir / f'{safe_name}_history.json'

    ref_path = safe_join(root, ref_volume)
    if not ref_path.exists():
        raise HTTPException(status_code=404, detail='Reference volume not found')

    data = await mask.read()
    try:
        parsed_dims = tuple(int(v) for v in json.loads(draw_dims))
        if len(parsed_dims) != 3:
            raise ValueError('need 3 dims')
    except Exception:
        raise HTTPException(status_code=400, detail='draw_dims must be a JSON array of 3 integers')

    ref_img: Any = nib.load(str(ref_path))
    ras_shape = parsed_dims
    bitmap = np.frombuffer(data, dtype=np.uint8)
    expected = int(np.prod(ras_shape))
    if bitmap.size != expected:
        raise HTTPException(status_code=400, detail=f'Mask size {bitmap.size} != expected {expected}')

    ras_data = bitmap.reshape(ras_shape, order='F')
    start_ornt = io_orientation(ref_img.affine)
    ras_ornt = axcodes2ornt(('R', 'A', 'S'))
    ras_to_native = ornt_transform(ras_ornt, start_ornt)
    native_data = apply_orientation(ras_data, ras_to_native)
    native_data = np.ascontiguousarray((native_data > 0).astype(np.uint8))
    if native_data.shape != ref_img.shape[:3]:
        raise HTTPException(status_code=400, detail=f'Converted mask shape {native_data.shape} does not match reference shape {ref_img.shape[:3]}')

    header = ref_img.header.copy()
    header.set_data_dtype(np.uint8)
    out_img = nib.Nifti1Image(native_data, ref_img.affine, header)
    sform, sform_code = ref_img.get_sform(coded=True)
    qform, qform_code = ref_img.get_qform(coded=True)
    if sform is not None:
        out_img.header.set_sform(sform, code=sform_code)
    if qform is not None:
        out_img.header.set_qform(qform, code=qform_code)
    nib.save(out_img, str(mask_path))

    try:
        history_data = json.loads((await history.read()).decode())
    except (json.JSONDecodeError, UnicodeDecodeError) as e:
        raise HTTPException(status_code=400, detail=f'Invalid history JSON: {e}')
    with open(history_path, 'w') as f:
        json.dump(history_data, f)

    return {
        'status': 'ok',
        'name': safe_name,
        'maskPath': f'processed/resection_plans/{safe_name}.nii.gz',
        'historyPath': f'processed/resection_plans/{safe_name}_history.json',
    }


@router.delete('/subjects/{subject_id}/resection-plans/{name}')
def delete_resection_plan(subject_id: str, name: str):
    root = _safe_subject_root(subject_id)
    plans_dir = SubjectPaths(subject_id).resection_plans
    safe_name = sanitize_name(name)
    if not safe_name or safe_name in ('.', '..'):
        raise HTTPException(status_code=400, detail='Invalid plan name')
    mask_path = plans_dir / f'{safe_name}.nii.gz'
    history_path = plans_dir / f'{safe_name}_history.json'
    if not mask_path.exists() and not history_path.exists():
        raise HTTPException(status_code=404, detail='Plan not found')
    if mask_path.exists():
        mask_path.unlink()
    if history_path.exists():
        history_path.unlink()
    return {'status': 'ok'}


@router.get('/subjects/{subject_id}/resection-plans/{name}/mask-ras')
def get_resection_plan_mask_ras(subject_id: str, name: str):
    """Return the binary mask as a flat uint8 RAS-ordered byte array."""
    root = _safe_subject_root(subject_id)
    plans_dir = SubjectPaths(subject_id).resection_plans
    safe_name = sanitize_name(name)
    if not safe_name or safe_name in ('.', '..'):
        raise HTTPException(status_code=400, detail='Invalid plan name')
    mask_path = plans_dir / f'{safe_name}.nii.gz'
    if not mask_path.exists():
        raise HTTPException(status_code=404, detail='Plan not found')
    img: Any = nib.load(str(mask_path))
    canonical = nib.as_closest_canonical(img)
    data = np.asarray(canonical.dataobj, dtype=np.uint8)
    flat = data.flatten(order='F')  # Fortran order = column-major = NiiVue RAS flat
    return Response(content=flat.tobytes(), media_type='application/octet-stream')


@router.get('/subjects/{subject_id}/resection-plans/{name}/history')
def get_resection_plan_history(subject_id: str, name: str):
    root = _safe_subject_root(subject_id)
    plans_dir = SubjectPaths(subject_id).resection_plans
    safe_name = sanitize_name(name)
    if not safe_name or safe_name in ('.', '..'):
        raise HTTPException(status_code=400, detail='Invalid plan name')
    history_path = plans_dir / f'{safe_name}_history.json'
    if not history_path.exists():
        raise HTTPException(status_code=404, detail='History not found')
    return FileResponse(str(history_path), media_type='application/json')

@router.get('/subjects/{subject_id}/resection-plans/{name}/tract-impact')
def resection_plan_tract_impact(subject_id: str, name: str):
    """Count streamlines removed per tract by the resection mask."""
    root = Path(_safe_subject_root(subject_id))
    plans_dir = SubjectPaths(subject_id).resection_plans
    safe_name = sanitize_name(name)
    if not safe_name or safe_name in ('.', '..'):
        raise HTTPException(status_code=400, detail='Invalid plan name')

    mask_path = plans_dir / f'{safe_name}.nii.gz'
    if not mask_path.exists():
        raise HTTPException(status_code=404, detail='Resection mask not found')

    mask_img: Any = nib.load(str(mask_path))
    mask_data = np.asarray(mask_img.dataobj) > 0.5
    if not mask_data.any():
        return {'tracts': []}

    mask_aff_inv = np.linalg.inv(mask_img.affine)
    mask_shape = mask_data.shape

    tracts_dir = SubjectPaths(subject_id).tracts
    if not tracts_dir.is_dir():
        return {'tracts': []}

    results = []
    for tract_path in sorted(tracts_dir.rglob('*.tck'), key=lambda p: p.name.lower()):
        try:
            tractogram = nib.streamlines.load(str(tract_path), lazy_load=False)
            streamlines = tractogram.streamlines
            total = len(streamlines)
            if total == 0:
                continue
            removed = 0
            for sl in streamlines:
                pts = np.asarray(sl)
                if pts.ndim != 2 or pts.shape[1] != 3:
                    continue
                ones = np.ones((len(pts), 1))
                vox = (mask_aff_inv @ np.c_[pts, ones].T).T[:, :3]
                ijk = np.round(vox).astype(int)
                valid = (
                    (ijk[:, 0] >= 0) & (ijk[:, 0] < mask_shape[0]) &
                    (ijk[:, 1] >= 0) & (ijk[:, 1] < mask_shape[1]) &
                    (ijk[:, 2] >= 0) & (ijk[:, 2] < mask_shape[2])
                )
                if valid.any():
                    vi = ijk[valid]
                    if mask_data[vi[:, 0], vi[:, 1], vi[:, 2]].any():
                        removed += 1
            pct = round(100.0 * removed / total, 2) if total > 0 else 0.0
            results.append({
                'name': tract_path.stem,
                'original_count': total,
                'resected_count': removed,
                'pct_removed': pct,
            })
        except Exception:
            continue

    results.sort(key=lambda x: cast(float, x['pct_removed']), reverse=True)
    return {'tracts': results}


# ── TCK connectivity from tractogram / mask impact ──────────────────────────
# Engine helpers (_find_tractogram, _compute_tck_matrix,
# _load_tck_matrix_scoped) are imported from app/services/tck_matrix.py.

@router.get('/subjects/{subject_id}/connectivity/matrix/from-tractogram')
def connectivity_matrix_from_tractogram(subject_id: str, atlas: str, method: str,
                                        network_type: Optional[str] = None,
                                        network_name: Optional[str] = None,
                                        hemisphere: Optional[str] = None,
                                        scalar: str = 'fa'):
    """SC matrix computed from tractogram via tck2connectome (bypasses QSIRecon CSVs)."""
    sp = SubjectPaths(subject_id)
    cached_csv = _compute_tck_matrix(sp, atlas, method, scalar=scalar)
    return _load_tck_matrix_scoped(sp, cached_csv, atlas, method, network_type, network_name, hemisphere)


_TCKEDIT_TIMEOUT = 1800


def _mtime(path: Optional[Path]) -> str:
    return str(os.path.getmtime(path)) if path is not None else ''


def _ensure_filtered_tck(tck_path: Path, mask_path: Path, filtered_tck: Path,
                        weights_in: Optional[Path] = None) -> Optional[Path]:
    """Create ``filtered_tck`` (tractogram minus mask) atomically.

    tckedit writes a unique ``.part.tck`` sibling that is swapped in with ``os.replace`` only on success,
    so a killed/timed-out run or a concurrent request can never leave a truncated tck at the cache path.

    When ``weights_in`` (SIFT2 weights) is given, tckedit filters them in lock-step
    (``-tck_weights_in`` / ``-tck_weights_out``) and the filtered weights path is returned;
    tck2connectome aborts when the weight count differs from the streamline count.
    """
    filtered_weights = filtered_tck.with_name(filtered_tck.stem + '.weights.txt') if weights_in is not None else None
    if filtered_tck.exists() and (filtered_weights is None or filtered_weights.exists()):
        return filtered_weights
    fd, part = tempfile.mkstemp(suffix='.part.tck', dir=str(filtered_tck.parent))
    os.close(fd)
    part_w = part + '.weights.txt'
    try:
        cmd = ['tckedit', str(tck_path), '-exclude', str(mask_path), part, '-force']
        if weights_in is not None:
            cmd += ['-tck_weights_in', str(weights_in), '-tck_weights_out', part_w]
        result = subprocess.run(cmd, capture_output=True, text=True, timeout=_TCKEDIT_TIMEOUT)
        if result.returncode != 0:
            raise HTTPException(status_code=500, detail=f'tckedit failed: {result.stderr[-500:]}')
        if filtered_weights is not None:
            os.replace(part_w, filtered_weights)
        os.replace(part, filtered_tck)
    except subprocess.TimeoutExpired:
        raise HTTPException(status_code=504, detail='tckedit timed out')
    finally:
        for leftover in (part, part_w):
            try:
                os.unlink(leftover)
            except OSError:
                pass
    return filtered_weights


@router.get('/subjects/{subject_id}/resection-plans/{name}/connectivity/matrix')
def resection_plan_connectivity_matrix(subject_id: str, name: str,
                                       atlas: str, method: str,
                                       network_type: Optional[str] = None,
                                       network_name: Optional[str] = None,
                                       hemisphere: Optional[str] = None,
                                       scalar: str = 'fa'):
    """Post-resection SC matrix: tckedit excludes resection mask, tck2connectome recomputes."""
    validate_atlas_id(atlas)
    if not shutil.which('tckedit'):
        raise HTTPException(status_code=500, detail='MRtrix3 (tckedit) not available')

    root = Path(_safe_subject_root(subject_id))
    sp = SubjectPaths(subject_id)
    safe_name = sanitize_name(name)
    if not safe_name or safe_name in ('.', '..'):
        raise HTTPException(status_code=400, detail='Invalid plan name')

    mask_path = SubjectPaths(subject_id).resection_plans / f'{safe_name}.nii.gz'
    if not mask_path.exists():
        raise HTTPException(status_code=404, detail='Resection mask not found')

    tck_path = _find_tractogram(sp)
    weights_in = _find_sift_weights(sp)
    filter_cache_dir = sp.cache / 'tck_connectivity' / '_filtered'
    filter_cache_dir.mkdir(parents=True, exist_ok=True)
    filter_key = hashlib.md5(
        f'{safe_name}:{os.path.getmtime(mask_path)}:{os.path.getmtime(tck_path)}:{_mtime(weights_in)}'.encode()
    ).hexdigest()[:16]
    filtered_tck = filter_cache_dir / f'{safe_name}_{filter_key}.tck'

    filtered_weights = _ensure_filtered_tck(tck_path, mask_path, filtered_tck, weights_in)

    cached_csv = _compute_tck_matrix(sp, atlas, method, tck_override=filtered_tck, scalar=scalar,
                                     weights_override=filtered_weights)
    return _load_tck_matrix_scoped(sp, cached_csv, atlas, method, network_type, network_name, hemisphere)


def _resolve_safe_mask(subject_id: str, mask_path: str) -> Path:
    """Resolve mask_path (relative to subject root) and validate it stays within the root."""
    root = Path(_safe_subject_root(subject_id))
    full = safe_join(root, mask_path).resolve()
    if not full.exists():
        raise HTTPException(status_code=404, detail='Mask file not found')
    return full


@router.get('/subjects/{subject_id}/mask-tract-impact')
def mask_tract_impact(subject_id: str, mask_path: str):
    """Tract impact for an arbitrary mask (relative path within subject folder)."""
    full_mask = _resolve_safe_mask(subject_id, mask_path)
    root = Path(_safe_subject_root(subject_id))

    mask_img: Any = nib.load(str(full_mask))
    mask_data = np.asarray(mask_img.dataobj) > 0.5
    if not mask_data.any():
        return {'tracts': []}

    mask_aff_inv = np.linalg.inv(mask_img.affine)
    mask_shape = mask_data.shape

    tracts_dir = SubjectPaths(subject_id).tracts
    if not tracts_dir.is_dir():
        return {'tracts': []}

    results = []
    for tract_path in sorted(tracts_dir.rglob('*.tck'), key=lambda p: p.name.lower()):
        try:
            tractogram = nib.streamlines.load(str(tract_path), lazy_load=False)
            streamlines = tractogram.streamlines
            total = len(streamlines)
            if total == 0:
                continue
            removed = 0
            for sl in streamlines:
                pts = np.asarray(sl)
                if pts.ndim != 2 or pts.shape[1] != 3:
                    continue
                ones = np.ones((len(pts), 1))
                vox = (mask_aff_inv @ np.c_[pts, ones].T).T[:, :3]
                ijk = np.round(vox).astype(int)
                valid = (
                    (ijk[:, 0] >= 0) & (ijk[:, 0] < mask_shape[0]) &
                    (ijk[:, 1] >= 0) & (ijk[:, 1] < mask_shape[1]) &
                    (ijk[:, 2] >= 0) & (ijk[:, 2] < mask_shape[2])
                )
                if valid.any():
                    vi = ijk[valid]
                    if mask_data[vi[:, 0], vi[:, 1], vi[:, 2]].any():
                        removed += 1
            pct = round(100.0 * removed / total, 2) if total > 0 else 0.0
            results.append({
                'name': tract_path.stem,
                'original_count': total,
                'resected_count': removed,
                'pct_removed': pct,
            })
        except Exception:
            continue

    results.sort(key=lambda x: cast(float, x['pct_removed']), reverse=True)
    return {'tracts': results}


@router.get('/subjects/{subject_id}/mask-connectivity/matrix')
def mask_connectivity_matrix(subject_id: str, mask_path: str,
                             atlas: str, method: str,
                             network_type: Optional[str] = None,
                             network_name: Optional[str] = None,
                             hemisphere: Optional[str] = None,
                             scalar: str = 'fa'):
    """Post-mask SC matrix: tckedit excludes the mask, tck2connectome recomputes."""
    validate_atlas_id(atlas)
    if not shutil.which('tckedit'):
        raise HTTPException(status_code=500, detail='MRtrix3 (tckedit) not available')

    full_mask = _resolve_safe_mask(subject_id, mask_path)
    sp = SubjectPaths(subject_id)
    tck_path = _find_tractogram(sp)
    weights_in = _find_sift_weights(sp)

    filter_cache_dir = sp.cache / 'tck_connectivity' / '_filtered_mask'
    filter_cache_dir.mkdir(parents=True, exist_ok=True)
    safe_label = hashlib.md5(mask_path.encode()).hexdigest()[:12]
    filter_key = hashlib.md5(
        f'{mask_path}:{os.path.getmtime(full_mask)}:{os.path.getmtime(tck_path)}:{_mtime(weights_in)}'.encode()
    ).hexdigest()[:16]
    filtered_tck = filter_cache_dir / f'mask_{safe_label}_{filter_key}.tck'

    filtered_weights = _ensure_filtered_tck(tck_path, full_mask, filtered_tck, weights_in)

    cached_csv = _compute_tck_matrix(sp, atlas, method, tck_override=filtered_tck, scalar=scalar,
                                     weights_override=filtered_weights)
    return _load_tck_matrix_scoped(sp, cached_csv, atlas, method, network_type, network_name, hemisphere)
