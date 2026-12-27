"""TCK connectivity routes (scilpy/MRtrix).

Extracted verbatim from ``app/routes/main.py``: DWI microstructure-scalar
discovery/computation, connectivity atlas discovery, on-demand
tck2connectome matrices, graph-theory measures, and cross-subject
connectivity options/measures.

The TCK engine lives in ``app/services/tck_matrix.py``; only the names
used by this cluster are imported here. Imports come only from ``..core``
and ``..services.*`` so that no route module ever imports from another
route module (routes must never import from other routes).
"""
import re
import shutil
import subprocess
from typing import Any, List, Optional, cast

from fastapi import APIRouter, HTTPException
import numpy as np
from pydantic import BaseModel

from ..core import InvalidSubjectId, SubjectPaths, list_subjects
from ..services.tck_matrix import (
    MICROSTRUCTURE_SCALARS,
    TCK_METHODS,
    _available_tck_methods,
    _canonical_scalar_dir,
    _canonical_scalar_path,
    _canonical_tensor_path,
    _compute_tck_matrix,
    _connectivity_descriptive,
    _find_scalar_mif,
    _find_sift_weights,
    _load_tck_matrix_scoped,
    _normalise_hemisphere,
    _run_scilpy_structural_measures,
)

router = APIRouter()


# ── TCK connectivity infrastructure ─────────────────────────────────────────

_SCALAR_LABELS: dict[str, str] = {'fa': 'FA', 'ad': 'AD', 'rd': 'RD', 'adc': 'ADC'}


# ───────────────────────── Connectivity (scilpy) ─────────────────────────

@router.get('/subjects/{subject_id}/connectivity/microstructure-scalars')
def get_microstructure_scalars(subject_id: str):
    """Return availability of each DWI-derived scalar map and whether they can be computed."""
    sp = SubjectPaths(subject_id)
    if not sp.main_folder.exists():
        raise HTTPException(status_code=404, detail='Subject not found')

    scalars = []
    for s in MICROSTRUCTURE_SCALARS:
        path = _find_scalar_mif(sp, s)
        scalars.append({'name': s, 'label': _SCALAR_LABELS[s], 'exists': path is not None})

    dwi_path = sp.preproc_dwi
    dwi_exists = dwi_path is not None and dwi_path.exists()
    grad_exists = False
    if dwi_exists and dwi_path is not None:
        grad_exists = sp.dwi_gradient(dwi_path) is not None

    can_compute = bool(
        shutil.which('dwi2tensor') and shutil.which('tensor2metric')
        and shutil.which('tcksample') and dwi_exists and grad_exists
    )
    return {
        'scalars': scalars,
        'tensor_exists': _canonical_tensor_path(sp).exists(),
        'can_compute': can_compute,
    }


@router.post('/subjects/{subject_id}/connectivity/microstructure-scalars/create')
def create_microstructure_scalars(subject_id: str):
    """Compute all DWI tensor-derived scalar maps (FA, AD, RD, ADC) via dwi2tensor + tensor2metric.

    Saves to: processed/derivatives/dwi/scalar_{metric}.nii.gz
    Tensor saved to: processed/derivatives/dwi/sub-{id}_desc-tensor_scalar.mif.gz
    """
    sp = SubjectPaths(subject_id)
    if not sp.main_folder.exists():
        raise HTTPException(status_code=404, detail='Subject not found')

    for tool in ('dwi2tensor', 'tensor2metric'):
        if not shutil.which(tool):
            raise HTTPException(status_code=500, detail=f'MRtrix3 ({tool}) not available')

    dwi_path = sp.preproc_dwi
    if dwi_path is None or not dwi_path.exists():
        raise HTTPException(status_code=404, detail='Preprocessed DWI not found')

    grad_path = sp.dwi_gradient(dwi_path)
    if grad_path is None:
        raise HTTPException(status_code=404, detail='Gradient file (*dwi.b) not found — cannot compute tensor')

    scalar_dir = _canonical_scalar_dir(sp)
    scalar_dir.mkdir(parents=True, exist_ok=True)
    tensor_path = _canonical_tensor_path(sp)

    if not tensor_path.exists():
        result = subprocess.run(
            ['dwi2tensor', '-grad', str(grad_path), str(dwi_path), str(tensor_path), '-force'],
            capture_output=True, text=True,
        )
        if result.returncode != 0:
            raise HTTPException(status_code=500, detail=f'dwi2tensor failed: {result.stderr[-500:]}')

    inlier_mask = None
    for p in sp.main_folder.rglob('*inliermask*.gz'):
        inlier_mask = p
        break

    created = []
    errors = []
    for scalar in MICROSTRUCTURE_SCALARS:
        out_path = _canonical_scalar_path(sp, scalar)
        if out_path.exists():
            created.append({'name': scalar, 'label': _SCALAR_LABELS[scalar], 'status': 'existed'})
            continue
        cmd = ['tensor2metric', str(tensor_path), f'-{scalar}', str(out_path), '-force']
        if inlier_mask:
            cmd[1:1] = ['-mask', str(inlier_mask)]
        result = subprocess.run(cmd, capture_output=True, text=True)
        if result.returncode != 0:
            errors.append({'name': scalar, 'error': result.stderr[-200:]})
        else:
            created.append({'name': scalar, 'label': _SCALAR_LABELS[scalar], 'status': 'created'})

    if not created and errors:
        raise HTTPException(status_code=500, detail=f'All tensor metrics failed: {errors}')

    return {'created': created, 'errors': errors}


@router.get('/subjects/{subject_id}/connectivity/atlases')
def connectivity_atlases(subject_id: str):
    """List atlases discoverable from parcellation files, with tck-method availability."""
    import csv as _csv_atl
    sp = SubjectPaths(subject_id)
    if not sp.main_folder.exists():
        raise HTTPException(status_code=404, detail='Subject not found')

    atlas_names: set[str] = set()
    for dseg in (list(sp.processed.rglob('*_dseg.nii.gz')) +
                 list(sp.processed.rglob('*_dseg.mif')) +
                 list(sp.main_folder.rglob('*_dseg.nii.gz')) +
                 list(sp.main_folder.rglob('*_dseg.mif'))):
        m = re.search(r'seg-([^_/\\]+)_dseg', dseg.name)
        if m:
            atlas_names.add(m.group(1))

    atlases: list[dict] = []
    for atlas_id in sorted(atlas_names):
        available_methods = _available_tck_methods(sp, atlas_id)
        if not available_methods:
            continue

        nets7_set: set[str] = set()
        nets17_set: set[str] = set()
        tsv_cands = (list(sp.processed.rglob(f'atlas-{atlas_id}_dseg.tsv')) or
                     list(sp.main_folder.rglob(f'atlas-{atlas_id}_dseg.tsv')))
        if tsv_cands:
            try:
                with open(tsv_cands[0], newline='') as fh:
                    for row in _csv_atl.DictReader(fh, delimiter='\t'):
                        n7 = (row.get('network_label') or '').strip()
                        n17 = (row.get('network_label_17network') or '').strip()
                        if n7:
                            nets7_set.add(n7)
                        if n17:
                            nets17_set.add(n17)
            except Exception:
                pass
        nets7 = sorted(nets7_set)
        nets17 = sorted(nets17_set)

        atlases.append({
            'atlas_id': atlas_id,
            'methods': [{'name': m, 'networks_7': nets7, 'networks_17': nets17}
                        for m in available_methods],
            'labels': {},
        })
    return {'atlases': atlases}


def _measure_scalar(value: Any) -> Optional[float]:
    if isinstance(value, (int, float)) and np.isfinite(value):
        return float(value)
    if isinstance(value, list):
        flat: list[float] = []
        for item in value:
            scalar = _measure_scalar(item)
            if scalar is not None:
                flat.append(scalar)
        if flat:
            return float(np.mean(flat))
    return None


@router.get('/subjects/{subject_id}/connectivity/matrix')
def connectivity_matrix(subject_id: str, atlas: str, method: str,
                        network_type: Optional[str] = None,
                        network_name: Optional[str] = None,
                        hemisphere: Optional[str] = None,
                        scalar: str = 'fa'):
    """Return a connectivity matrix, computed on demand via tck2connectome."""
    sp = SubjectPaths(subject_id)
    if not sp.main_folder.exists():
        raise HTTPException(status_code=404, detail='Subject not found')
    cached_csv = _compute_tck_matrix(sp, atlas, method, scalar=scalar)
    return _load_tck_matrix_scoped(sp, cached_csv, atlas, method, network_type, network_name, hemisphere)


@router.get('/subjects/{subject_id}/connectivity/measures')
def connectivity_measures(subject_id: str, atlas: str,
                          network_type: Optional[str] = None,
                          network_name: Optional[str] = None,
                          hemisphere: Optional[str] = None,
                          method: Optional[str] = None,
                          scalar: str = 'fa',
                          avg_node_wise: bool = True):
    """Compute graph-theory measures. Uses sift_count (or count fallback) + meanlength."""
    sp = SubjectPaths(subject_id)
    if not sp.main_folder.exists():
        raise HTTPException(status_code=404, detail='Subject not found')

    count_method = method or ('sift_count' if _find_sift_weights(sp) is not None else 'count')
    if count_method not in TCK_METHODS:
        raise HTTPException(status_code=400, detail=f'Unknown method: {count_method}')

    count_csv = _compute_tck_matrix(sp, atlas, count_method, scalar=scalar)
    res_count = _load_tck_matrix_scoped(sp, count_csv, atlas, count_method, network_type, network_name, hemisphere)
    count_mat = np.array(res_count['matrix'], dtype=float)
    labels = res_count['labels']
    indices_list = res_count.get('scope_indices')

    meanlen_mat: Optional[np.ndarray] = None
    length_method: Optional[str] = None
    try:
        len_csv = _compute_tck_matrix(sp, atlas, 'meanlength')
        res_len = _load_tck_matrix_scoped(sp, len_csv, atlas, 'meanlength', network_type, network_name, hemisphere)
        meanlen_mat = np.array(res_len['matrix'], dtype=float)
        length_method = 'meanlength'
    except HTTPException:
        pass

    measures = _run_scilpy_structural_measures(count_mat, meanlen_mat, avg_node_wise, sp)
    return {
        'atlas': atlas,
        'method': count_method,
        'length_method': length_method,
        'network_type': network_type,
        'network_name': network_name,
        'hemisphere': _normalise_hemisphere(hemisphere),
        'scope_indices': indices_list,
        'labels': labels,
        'descriptive': _connectivity_descriptive(count_mat),
        'measures': measures,
    }


def _parse_subject_filter(subjects_csv: Optional[str]) -> list[str]:
    if not subjects_csv:
        try:
            return [s['id'] if isinstance(s, dict) else s for s in list_subjects()]
        except Exception:
            return []
    return [s.strip() for s in subjects_csv.split(',') if s.strip()]


@router.get('/connectivity/cross-subject/options')
def cross_subject_connectivity_options(subjects: Optional[str] = None):
    """List connectivity atlases/networks available across selected subjects (file-based discovery)."""
    import csv as _csv_xsopt
    subject_ids = _parse_subject_filter(subjects)
    atlas_map: dict[str, dict[str, Any]] = {}
    skipped: list[dict[str, Any]] = []

    for sid in subject_ids:
        sp = SubjectPaths(sid)
        if not sp.main_folder.exists():
            skipped.append({'subject_id': sid, 'reason': 'Subject not found', 'status': 404})
            continue

        for dseg in (list(sp.processed.rglob('*_dseg.nii.gz')) +
                     list(sp.processed.rglob('*_dseg.mif')) +
                     list(sp.main_folder.rglob('*_dseg.nii.gz'))):
            m = re.search(r'seg-([^_/\\]+)_dseg', dseg.name)
            if not m:
                continue
            atlas_id = m.group(1)
            available = _available_tck_methods(sp, atlas_id)
            if not available:
                continue
            entry = atlas_map.setdefault(atlas_id, {
                'atlas_id': atlas_id, 'subjects': set(), 'methods': set(),
                'networks_7': set(), 'networks_17': set(),
            })
            entry['subjects'].add(sid)
            entry['methods'].update(available)

            tsv_cands = (list(sp.processed.rglob(f'atlas-{atlas_id}_dseg.tsv')) or
                         list(sp.main_folder.rglob(f'atlas-{atlas_id}_dseg.tsv')))
            if tsv_cands:
                try:
                    with open(tsv_cands[0], newline='') as fh:
                        for row in _csv_xsopt.DictReader(fh, delimiter='\t'):
                            n7 = (row.get('network_label') or '').strip()
                            n17 = (row.get('network_label_17network') or '').strip()
                            if n7:
                                entry['networks_7'].add(n7)
                            if n17:
                                entry['networks_17'].add(n17)
                except Exception:
                    pass

    atlases = []
    for atlas_id, entry in atlas_map.items():
        atlas_subjects = sorted(entry['subjects'])
        atlases.append({
            'atlas_id': atlas_id,
            'subjects': atlas_subjects,
            'subject_count': len(atlas_subjects),
            'methods': sorted(entry['methods']),
            'networks_7': sorted(entry['networks_7']),
            'networks_17': sorted(entry['networks_17']),
        })
    atlases.sort(key=lambda a: (-cast(float, a['subject_count']), a['atlas_id']))
    return {
        'subjects_requested': subject_ids,
        'atlases': atlases,
        'skipped': skipped,
    }


class CrossSubjectConnectivityRequest(BaseModel):
    subjects: Optional[List[str]] = None
    atlas: str
    method: Optional[str] = None
    scalar: str = 'fa'
    network_type: Optional[str] = None
    network_name: Optional[str] = None
    hemisphere: Optional[str] = None
    avg_node_wise: bool = True


@router.post('/connectivity/cross-subject/measures')
def cross_subject_connectivity_measures(req: CrossSubjectConnectivityRequest):
    """Aggregate connectivity matrices and graph measures across subjects."""
    subject_ids = req.subjects
    if subject_ids is None:
        subject_ids = _parse_subject_filter(None)
    subject_ids = [s.strip() for s in subject_ids if s and s.strip()]
    if not subject_ids:
        raise HTTPException(status_code=400, detail='No subjects to process')

    atlas = (req.atlas or '').strip()
    if not atlas:
        raise HTTPException(status_code=400, detail='atlas is required')

    hemi = _normalise_hemisphere(req.hemisphere)
    per_subject: list[dict[str, Any]] = []
    skipped: list[dict[str, Any]] = []
    count_stack: list[np.ndarray] = []
    labels: list[str] = []
    expected_shape: Optional[tuple[int, int]] = None
    count_method: Optional[str] = None
    length_method: Optional[str] = None

    # Resolve subjects first: a bad id is skipped like any other per-subject failure.
    resolved: list[tuple[str, SubjectPaths]] = []
    for sid in subject_ids:
        try:
            sp = SubjectPaths(sid)
        except InvalidSubjectId:
            skipped.append({'subject_id': sid, 'reason': 'Invalid subject id', 'status': 400})
            continue
        if not sp.main_folder.exists():
            skipped.append({'subject_id': sid, 'reason': 'Subject not found', 'status': 404})
            continue
        resolved.append((sid, sp))

    # One counting method for the whole group so means never mix SIFT2-weighted and raw counts:
    # SIFT2 only if every included subject has weights, otherwise raw count for everyone.
    group_method = req.method or (
        'sift_count' if resolved and all(_find_sift_weights(sp) is not None for _, sp in resolved) else 'count'
    )

    for sid, sp in resolved:
        try:
            this_count_method = group_method
            if this_count_method not in TCK_METHODS:
                raise HTTPException(status_code=400, detail=f'Unknown method: {this_count_method}')

            count_csv = _compute_tck_matrix(sp, atlas, this_count_method, scalar=req.scalar)
            res_c = _load_tck_matrix_scoped(sp, count_csv, atlas, this_count_method,
                                            req.network_type, req.network_name, hemi)
            count_mat = np.array(res_c['matrix'], dtype=float)
            subject_labels = res_c['labels']
            indices = res_c.get('scope_indices')

            meanlen_mat: Optional[np.ndarray] = None
            this_length_method: Optional[str] = None
            try:
                len_csv = _compute_tck_matrix(sp, atlas, 'meanlength')
                res_l = _load_tck_matrix_scoped(sp, len_csv, atlas, 'meanlength',
                                                req.network_type, req.network_name, hemi)
                meanlen_mat = np.array(res_l['matrix'], dtype=float)
                this_length_method = 'meanlength'
            except HTTPException:
                pass

            if expected_shape is None:
                expected_shape = count_mat.shape
                labels = subject_labels
                count_method = this_count_method
                length_method = this_length_method
            elif count_mat.shape != expected_shape:
                skipped.append({
                    'subject_id': sid,
                    'reason': f'Matrix shape {list(count_mat.shape)} does not match expected {list(expected_shape)}',
                    'status': 400,
                })
                continue

            measures = _run_scilpy_structural_measures(count_mat, meanlen_mat, req.avg_node_wise, sp)
            descriptive = _connectivity_descriptive(count_mat)
            count_stack.append(count_mat)
            per_subject.append({
                'subject_id': sid,
                'descriptive': descriptive,
                'measures': measures,
                'scope_indices': indices,
            })
        except HTTPException as e:
            skipped.append({'subject_id': sid, 'reason': e.detail, 'status': e.status_code})
        except Exception as e:
            skipped.append({'subject_id': sid, 'reason': str(e), 'status': 500})

    descriptive_summary: dict[str, dict[str, float | int]] = {}
    if per_subject:
        for key in per_subject[0]['descriptive'].keys():
            vals = [float(s['descriptive'][key]) for s in per_subject if key in s['descriptive']]
            descriptive_summary[key] = {
                'mean': float(np.mean(vals)) if vals else 0.0,
                'std': float(np.std(vals, ddof=1)) if len(vals) > 1 else 0.0,
                'min': float(np.min(vals)) if vals else 0.0,
                'max': float(np.max(vals)) if vals else 0.0,
                'n': len(vals),
            }

    measure_values: dict[str, list[float]] = {}
    for subject_result in per_subject:
        for key, value in subject_result['measures'].items():
            scalar = _measure_scalar(value)
            if scalar is not None:
                measure_values.setdefault(key, []).append(scalar)

    measures_summary = {
        key: {
            'mean': float(np.mean(vals)),
            'std': float(np.std(vals, ddof=1)) if len(vals) > 1 else 0.0,
            'min': float(np.min(vals)),
            'max': float(np.max(vals)),
            'n': len(vals),
        }
        for key, vals in sorted(measure_values.items())
        if vals
    }

    if count_stack:
        stack = np.stack(count_stack, axis=0)
        matrix_summary = {
            'shape': list(stack.shape[1:]),
            'mean': np.mean(stack, axis=0).tolist(),
            'std': np.std(stack, axis=0, ddof=1).tolist() if stack.shape[0] > 1 else np.zeros(stack.shape[1:]).tolist(),
            'labels': labels,
        }
    else:
        matrix_summary = {
            'shape': [0, 0],
            'mean': [],
            'std': [],
            'labels': [],
        }

    per_subject.sort(key=lambda s: s['subject_id'])
    return {
        'atlas': atlas,
        'method': count_method,
        'length_method': length_method,
        'network_type': req.network_type,
        'network_name': req.network_name,
        'hemisphere': hemi,
        'subjects_requested': subject_ids,
        'n_subjects': len(per_subject),
        'subjects': per_subject,
        'skipped': skipped,
        'matrix': matrix_summary,
        'descriptive_summary': descriptive_summary,
        'measures_summary': measures_summary,
    }
