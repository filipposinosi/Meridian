"""tck-matrix / connectivity-matrix engine.

Extracted verbatim from ``app/routes/main.py``. This module is shared by the
future resection-plans and connectivity route modules, so it lives here
rather than in either sibling route module to avoid a circular import
between them.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile as _tempfile
from tempfile import mkstemp
from pathlib import Path
from typing import Any, Literal, Optional, overload

import numpy as np
from fastapi import HTTPException

from ..core import SubjectPaths
from ..utils import safe_join
from .tool_paths import TOOL_PATHS

# ── TCK connectivity infrastructure ─────────────────────────────────────────
# Five canonical methods derived from the whole-brain tractogram on demand.
# tck2connectome always uses -symmetric -zero_diagonal -assignment_radial_search 2.

TCK_METHODS: tuple[str, ...] = ('count', 'sift_count', 'sift_invnodevol', 'meanlength', 'microstructure')

MICROSTRUCTURE_SCALARS: tuple[str, ...] = ('fa', 'ad', 'rd', 'adc')


_ATLAS_ID_RE = re.compile(r'^[A-Za-z0-9_-]+$')


def validate_atlas_id(atlas: str) -> str:
    """Allowlist an atlas identifier before it reaches a glob or a cache path (HTTP 400)."""
    if not isinstance(atlas, str) or not _ATLAS_ID_RE.fullmatch(atlas):
        raise HTTPException(status_code=400, detail='Invalid atlas id')
    return atlas


def discover_atlas_ids(sp: SubjectPaths) -> list[str]:
    """Atlas ids inferred from ``seg-<atlas>_dseg`` parcellation files under the subject."""
    names: set[str] = set()
    for root in (sp.processed, sp.main_folder):
        for pat in ('*_dseg.nii.gz', '*_dseg.mif'):
            for dseg in root.rglob(pat):
                m = re.search(r'seg-([^_/\\]+)_dseg', dseg.name)
                if m and _ATLAS_ID_RE.fullmatch(m.group(1)):
                    names.add(m.group(1))
    return sorted(names)


def _find_tractogram(sp: SubjectPaths) -> Path:
    for pat in ('tracks.tck', '*ifod2_streamlines.tck', '*ifod2*.tck',
                '*whole_brain*.tck', '*streamlines.tck'):
        cands = list(sp.main_folder.rglob(pat)) or list(sp.processed.rglob(pat))
        if cands:
            return cands[0]
    raise HTTPException(status_code=404, detail='Whole-brain tractogram not found (tried: tracks.tck, ifod2_streamlines.tck, …)')


def _find_nodes_mif(sp: SubjectPaths, atlas: str) -> Path:
    validate_atlas_id(atlas)
    for pat in (f'*{atlas}*nodes.mif', f'nodes_{atlas}.mif',
                f'*seg-{atlas}*nodes.mif', f'*seg-{atlas}*parc*.mif'):
        cands = list(sp.main_folder.rglob(pat)) or list(sp.processed.rglob(pat))
        if cands:
            return cands[0]
    for pat in (f'*seg-{atlas}_dseg.nii.gz', f'*seg-{atlas}_dseg.mif'):
        cands = list(sp.processed.rglob(pat)) or list(sp.main_folder.rglob(pat))
        if cands:
            return cands[0]
    raise HTTPException(status_code=404, detail=f'Parcellation not found for atlas {atlas}')


def _find_sift_weights(sp: SubjectPaths) -> Optional[Path]:
    for pat in ('*streamlineweights.csv', '*sift2*.csv'):
        cands = list(sp.main_folder.rglob(pat)) or list(sp.processed.rglob(pat))
        if cands:
            return cands[0]
    return None


def _canonical_scalar_dir(sp: SubjectPaths) -> Path:
    return sp.processed / 'derivatives' / 'dwi'


def _canonical_scalar_path(sp: SubjectPaths, scalar: str) -> Path:
    return _canonical_scalar_dir(sp) / f'scalar_{scalar}.nii.gz'


def _canonical_tensor_path(sp: SubjectPaths) -> Path:
    return _canonical_scalar_dir(sp) / f'sub-{sp.subject_id}_desc-tensor_scalar.mif.gz'


def _find_scalar_mif(sp: SubjectPaths, scalar: str) -> Optional[Path]:
    """Find a DWI-derived scalar map. Canonical path first, then broad search."""
    canonical = _canonical_scalar_path(sp, scalar)
    if canonical.exists():
        return canonical
    uc = scalar.upper()
    for pat in (f'scalar_{scalar}.nii.gz', f'*_{uc}.mif', f'*_{scalar}.mif', f'*_{uc}.nii.gz'):
        cands = list(sp.main_folder.rglob(pat)) or list(sp.processed.rglob(pat))
        if cands:
            return cands[0]
    return None


def _available_tck_methods(sp: SubjectPaths, atlas: str) -> list[str]:
    try:
        _find_tractogram(sp)
        _find_nodes_mif(sp, atlas)
    except HTTPException:
        return []
    methods: list[str] = ['count', 'meanlength']
    if _find_sift_weights(sp) is not None:
        methods = ['sift_count', 'sift_invnodevol'] + methods
    if shutil.which('tcksample'):
        has_scalar = any(_find_scalar_mif(sp, s) for s in MICROSTRUCTURE_SCALARS)
        can_compute = bool(
            shutil.which('dwi2tensor') and shutil.which('tensor2metric')
            and sp.preproc_dwi is not None and sp.preproc_dwi.exists()
        )
        if has_scalar or can_compute:
            methods.append('microstructure')
    return methods


def _load_atlas_labels_v2(sp: SubjectPaths, atlas: str, matrix_size: Optional[int] = None) -> list[str]:
    """Load parcel labels (index 0 = parcel ID 1). Prefer TSV, fall back to JSON/ids.txt."""
    import csv as _csv_v2
    validate_atlas_id(atlas)
    tsv_cands = (list(sp.processed.rglob(f'atlas-{atlas}_dseg.tsv')) or
                 list(sp.main_folder.rglob(f'atlas-{atlas}_dseg.tsv')))
    if tsv_cands:
        try:
            labels_map: dict[int, str] = {}
            with open(tsv_cands[0], newline='') as fh:
                for row in _csv_v2.DictReader(fh, delimiter='\t'):
                    idx_str = row.get('index') or row.get('Index') or ''
                    name = (row.get('name') or row.get('label') or
                            row.get('Name') or row.get('Label') or '').strip()
                    if idx_str:
                        try:
                            labels_map[int(float(idx_str))] = name
                        except (ValueError, TypeError):
                            pass
            if labels_map:
                max_id = max(labels_map)
                size = matrix_size if matrix_size is not None else max_id
                return [labels_map.get(i + 1, str(i + 1)) for i in range(size)]
        except Exception:
            pass
    return _load_atlas_labels(sp, atlas, matrix_size)


@overload
def _compute_tck_matrix(sp: SubjectPaths, atlas: str, method: str,
                         tck_override: Optional[Path] = ...,
                         scalar: str = ...,
                         weights_override: Optional[Path] = ...,
                         cached_only: Literal[False] = ...) -> Path: ...
@overload
def _compute_tck_matrix(sp: SubjectPaths, atlas: str, method: str,
                         tck_override: Optional[Path] = ...,
                         scalar: str = ...,
                         weights_override: Optional[Path] = ...,
                         *, cached_only: bool) -> Optional[Path]: ...
def _compute_tck_matrix(sp: SubjectPaths, atlas: str, method: str,
                         tck_override: Optional[Path] = None,
                         scalar: str = 'fa',
                         weights_override: Optional[Path] = None,
                         cached_only: bool = False) -> Optional[Path]:
    """Run tck2connectome with flags for method, return path to cached CSV.

    tck_override: use this tractogram instead of the whole-brain one (post-resection).
    scalar: used only when method='microstructure'; selects the DWI-derived metric map.
    weights_override: SIFT2 weights matching ``tck_override`` (filtered tractogram); used instead of
        the subject's own weights file for the sift_* methods.
    cached_only: never run MRtrix; return the valid cached CSV, or None when it is not cached.
    Output: (N×N) comma-delimited CSV, N = max parcellation label ID.
    """
    validate_atlas_id(atlas)
    if not cached_only and not shutil.which('tck2connectome'):
        raise HTTPException(status_code=500, detail='MRtrix3 (tck2connectome) not available')
    if method not in TCK_METHODS:
        raise HTTPException(status_code=400, detail=f'Unknown method: {method}. Valid: {", ".join(TCK_METHODS)}')
    if method == 'microstructure' and scalar not in MICROSTRUCTURE_SCALARS:
        raise HTTPException(status_code=400, detail=f'Unknown scalar: {scalar}. Valid: {", ".join(MICROSTRUCTURE_SCALARS)}')

    tck_path = tck_override if tck_override is not None else _find_tractogram(sp)
    nodes_path = _find_nodes_mif(sp, atlas)
    sift_path: Optional[Path] = None
    if method in ('sift_count', 'sift_invnodevol'):
        sift_path = weights_override if weights_override is not None else _find_sift_weights(sp)
    scalar_path = _find_scalar_mif(sp, scalar) if method == 'microstructure' else None

    if method in ('sift_count', 'sift_invnodevol') and sift_path is None:
        raise HTTPException(status_code=400, detail=f'sift_weights.txt not found — {method} unavailable')
    if method == 'microstructure' and scalar_path is None:
        raise HTTPException(
            status_code=400,
            detail=f'Scalar map {scalar.upper()} not found. Use POST .../connectivity/microstructure-scalars/create to compute it.')
    if method == 'microstructure' and not cached_only and not shutil.which('tcksample'):
        raise HTTPException(status_code=500, detail='MRtrix3 (tcksample) not available')

    cache_dir = safe_join(sp.processed, f'cache/tck_connectivity/{atlas}')
    if not cached_only:
        cache_dir.mkdir(parents=True, exist_ok=True)
    key_parts = [method, str(os.path.getmtime(tck_path)), str(os.path.getmtime(nodes_path))]
    if sift_path:
        key_parts.append(str(os.path.getmtime(sift_path)))
        if weights_override is not None:
            key_parts.append(f'weights:{weights_override}')
    if scalar_path:
        key_parts.append(f'{scalar}:{os.path.getmtime(scalar_path)}')
    cache_key = hashlib.md5(':'.join(key_parts).encode()).hexdigest()[:16]
    scalar_suffix = f'_{scalar}' if method == 'microstructure' else ''
    cached_csv = cache_dir / f'{method}{scalar_suffix}_{cache_key}.csv'

    if cached_csv.exists():
        try:
            np.loadtxt(str(cached_csv), delimiter=',', ndmin=2)
            return cached_csv
        except ValueError:
            cached_csv.unlink(missing_ok=True)  # truncated by an interrupted write: recompute
    if cached_only:
        return None

    with _tempfile.TemporaryDirectory() as tmp:
        tmp_path = Path(tmp)
        out_csv = tmp_path / 'matrix.csv'
        base = ['-symmetric', '-zero_diagonal', '-assignment_radial_search', '2']

        if method == 'count':
            cmd = ['tck2connectome'] + base + [
                str(tck_path), str(nodes_path), str(out_csv), '-force']

        elif method == 'sift_count':
            cmd = ['tck2connectome'] + base + [
                '-tck_weights_in', str(sift_path),
                str(tck_path), str(nodes_path), str(out_csv), '-force']

        elif method == 'sift_invnodevol':
            cmd = ['tck2connectome'] + base + [
                '-tck_weights_in', str(sift_path), '-scale_invnodevol',
                str(tck_path), str(nodes_path), str(out_csv), '-force']

        elif method == 'meanlength':
            cmd = ['tck2connectome'] + base + [
                '-scale_length', '-stat_edge', 'mean',
                str(tck_path), str(nodes_path), str(out_csv), '-force']

        elif method == 'microstructure':
            per_sl = tmp_path / f'mean_{scalar}_per_streamline.txt'
            res = subprocess.run(
                ['tcksample', str(tck_path), str(scalar_path), str(per_sl),
                 '-stat_tck', 'mean', '-force'],
                capture_output=True, text=True,
            )
            if res.returncode != 0:
                raise HTTPException(status_code=500, detail=f'tcksample failed: {res.stderr[-500:]}')
            cmd = ['tck2connectome'] + base + [
                '-scale_file', str(per_sl), '-stat_edge', 'mean',
                str(tck_path), str(nodes_path), str(out_csv), '-force']

        result = subprocess.run(cmd, capture_output=True, text=True)
        if result.returncode != 0:
            raise HTTPException(status_code=500,
                                detail=f'tck2connectome [{method}] failed: {result.stderr[-500:]}')

        mat = np.loadtxt(str(out_csv), delimiter=',', ndmin=2)
        np.fill_diagonal(mat, 0)
        # Atomic: a parallel request must never read a half-written cache file.
        cache_dir.mkdir(parents=True, exist_ok=True)
        fd, partial = mkstemp(dir=cache_dir, prefix=f'.{cached_csv.name}.', suffix='.part')
        try:
            with os.fdopen(fd, 'w') as fh:
                np.savetxt(fh, mat, delimiter=',')
            os.replace(partial, cached_csv)
        finally:
            Path(partial).unlink(missing_ok=True)

    return cached_csv


def _load_tck_matrix_scoped(sp: SubjectPaths, cached_csv: Path,
                             atlas: str, method: str,
                             network_type: Optional[str], network_name: Optional[str],
                             hemisphere: Optional[str]) -> dict[str, Any]:
    mat = np.loadtxt(str(cached_csv), delimiter=',', ndmin=2)
    labels = _load_atlas_labels_v2(sp, atlas, mat.shape[0])
    indices = _scoped_matrix_indices(sp, atlas, mat.shape[0], network_type, network_name, hemisphere)
    if indices is not None:
        mat = mat[np.ix_(indices, indices)]
        labels = [labels[i] if i < len(labels) else str(i + 1) for i in indices]
    return {
        'atlas': atlas,
        'method': method,
        'network_type': network_type,
        'network_name': network_name,
        'hemisphere': _normalise_hemisphere(hemisphere),
        'scope_indices': [i + 1 for i in indices] if indices is not None else None,
        'shape': list(mat.shape),
        'labels': labels,
        'matrix': mat.tolist(),
    }


# ───────────────────────── Connectivity (scilpy) ─────────────────────────

def _scilpy_python() -> Optional[Path]:
    environment = TOOL_PATHS.installed_environment('scilpy')
    p = environment / 'bin' / 'python' if environment else None
    return p if p is not None and p.exists() else None


def _connectivity_root(sp: SubjectPaths) -> Path:
    return sp.processed / 'connectivity'


def _normalise_hemisphere(hemisphere: Optional[str]) -> Optional[str]:
    if not hemisphere:
        return None
    h = hemisphere.strip().lower()
    if h in ('both', 'all', 'none'):
        return None
    if h in ('left', 'lh', 'l'):
        return 'left'
    if h in ('right', 'rh', 'r'):
        return 'right'
    raise HTTPException(status_code=400, detail='hemisphere must be left or right')


def _infer_label_hemisphere(label: str) -> Optional[str]:
    value = (label or '').strip()
    upper = value.upper()
    if not upper:
        return None
    if upper.startswith(('LH_', 'LH-', 'LH.', 'LEFT_', 'LEFT-', 'L_', 'CTX-LH', 'CTX_LH')) or upper.endswith(('_L', '-L', '.L', '_LEFT', '-LEFT')):
        return 'left'
    if upper.startswith(('RH_', 'RH-', 'RH.', 'RIGHT_', 'RIGHT-', 'R_', 'CTX-RH', 'CTX_RH')) or upper.endswith(('_R', '-R', '.R', '_RIGHT', '-RIGHT')):
        return 'right'
    if 'HEMI-L' in upper or 'HEMI_LEFT' in upper or 'HEMI_L' in upper:
        return 'left'
    if 'HEMI-R' in upper or 'HEMI_RIGHT' in upper or 'HEMI_R' in upper:
        return 'right'
    return None


def _load_atlas_labels(sp: SubjectPaths, atlas: str, matrix_size: Optional[int] = None) -> list[str]:
    validate_atlas_id(atlas)
    conn_dir = _connectivity_root(sp)
    labels_file = conn_dir / f'atlas_{atlas}_region_associations.json'
    ids_file = conn_dir / f'atlas_{atlas}_ids.txt'
    full_labels: dict[str, str] = {}
    if labels_file.exists():
        try:
            full_labels = json.loads(labels_file.read_text())
        except Exception:
            full_labels = {}

    labels: list[str] = []
    if ids_file.exists():
        try:
            ids = [line.strip() for line in ids_file.read_text().splitlines() if line.strip()]
            labels = [full_labels.get(str(int(float(i))), str(i)) for i in ids]
        except Exception:
            labels = []

    if not labels and full_labels:
        try:
            ordered = sorted(full_labels.items(), key=lambda kv: int(kv[0]))
            labels = [v for _, v in ordered]
        except Exception:
            labels = [v for _, v in sorted(full_labels.items())]

    if matrix_size is not None:
        labels = labels[:matrix_size] + [''] * max(0, matrix_size - len(labels))
    return labels


def _atlas_tsv_rows(sp: SubjectPaths, atlas: str) -> list[dict[str, str]]:
    validate_atlas_id(atlas)
    tsv_candidates = (list(sp.processed.rglob(f'atlas-{atlas}_dseg.tsv')) or
                      list(sp.main_folder.rglob(f'atlas-{atlas}_dseg.tsv')))
    if not tsv_candidates:
        return []
    try:
        import csv as _csv
        with open(tsv_candidates[0], newline='') as fh:
            return list(_csv.DictReader(fh, delimiter='\t'))
    except Exception:
        return []


def _scoped_matrix_indices(sp: SubjectPaths, atlas: str, matrix_size: int,
                           network_type: Optional[str] = None,
                           network_name: Optional[str] = None,
                           hemisphere: Optional[str] = None) -> Optional[list[int]]:
    hemi = _normalise_hemisphere(hemisphere)
    if not network_type and not network_name and not hemi:
        return None

    if network_type and network_type not in ('7networks', '17networks'):
        raise HTTPException(status_code=400, detail='network_type must be 7networks or 17networks')
    if network_type and not network_name:
        raise HTTPException(status_code=400, detail='network_name is required when network_type is provided')

    rows = _atlas_tsv_rows(sp, atlas)
    labels = _load_atlas_labels(sp, atlas, matrix_size)
    indices: list[int] = []

    if rows:
        label_col = 'network_label' if network_type == '7networks' else 'network_label_17network'
        for row in rows:
            if network_type and (row.get(label_col) or '').strip() != network_name:
                continue
            try:
                idx = int(float(row.get('index', ''))) - 1
            except (ValueError, TypeError):
                continue
            if idx < 0 or idx >= matrix_size:
                continue
            if hemi:
                row_label = (
                    row.get('label') or
                    row.get('label_7network') or
                    row.get('label_17network') or
                    (labels[idx] if idx < len(labels) else '')
                )
                if _infer_label_hemisphere(row_label) != hemi:
                    continue
            indices.append(idx)
    elif hemi and not network_type:
        indices = [
            i for i, label in enumerate(labels[:matrix_size])
            if _infer_label_hemisphere(label) == hemi
        ]
    elif network_type:
        raise HTTPException(status_code=404, detail=f'TSV file not found for atlas {atlas}')

    unique = sorted(set(indices))
    if not unique:
        scope = []
        if network_type and network_name:
            scope.append(f'{network_type}/{network_name}')
        if hemi:
            scope.append(hemi)
        raise HTTPException(status_code=404, detail=f'No parcels found for scope: {" + ".join(scope) or "selected filters"}')
    return unique


def _connectivity_descriptive(count_mat: np.ndarray) -> dict[str, float | int]:
    m = np.array(count_mat, dtype=float, copy=True)
    if m.ndim == 1:
        m = m.reshape(1, -1)
    np.fill_diagonal(m, 0)
    n = m.shape[0]
    nz_mask = m > 0
    edge_count = int(nz_mask.sum() // 2)
    possible = n * (n - 1) // 2 if n > 1 else 0
    density = float(edge_count / possible) if possible > 0 else 0.0
    node_strength = m.sum(axis=1)
    return {
        'nodes': int(n),
        'edges': edge_count,
        'density': density,
        'mean_strength': float(np.mean(node_strength)) if n else 0.0,
        'max_strength': float(np.max(node_strength)) if n else 0.0,
        'min_strength': float(np.min(node_strength)) if n else 0.0,
        'total_streamlines': float(np.sum(m) / 2.0),
    }


def _run_scilpy_structural_measures(count_mat: np.ndarray,
                                    length_mat: Optional[np.ndarray] = None,
                                    avg_node_wise: bool = True,
                                    sp: Optional[SubjectPaths] = None) -> dict[str, Any]:
    if count_mat.shape[0] < 3:
        raise HTTPException(status_code=400, detail='At least 3 parcels are required for graph measures')

    import hashlib
    cache_dir = sp.cache / 'connectivity'  # type: ignore[union-attr]
    cache_dir.mkdir(parents=True, exist_ok=True)

    # Generate cache key from matrix data and parameters
    hasher = hashlib.md5()
    hasher.update(count_mat.tobytes())
    if length_mat is not None:
        hasher.update(length_mat.tobytes())
    hasher.update(str(avg_node_wise).encode())
    cache_key = hasher.hexdigest()
    cache_file = cache_dir / f'{cache_key}.json'

    # Check cache
    if cache_file.exists():
        try:
            return json.loads(cache_file.read_text())
        except Exception:
            pass  # Cache invalid, recompute

    import tempfile
    work = Path(tempfile.mkdtemp(prefix='conn_measures_'))
    try:
        count_npy = work / 'count.npy'
        np.save(str(count_npy), count_mat)

        length_npy: Optional[Path] = None
        if length_mat is not None:
            length_npy = work / 'length.npy'
            np.save(str(length_npy), length_mat)

        out_json = work / 'measures.json'
        scilpy_py = _scilpy_python()
        if scilpy_py is not None:
            cmd = [str(scilpy_py), '-m', 'scilpy.cli.scil_connectivity_structural_graph_measures',
                   str(count_npy), str(out_json), '-f']
        else:
            if not shutil.which('scil_connectivity_structural_graph_measures'):
                raise HTTPException(status_code=500, detail='scilpy is not installed')
            cmd = ['scil_connectivity_structural_graph_measures',
                   str(count_npy), str(out_json), '-f']
        if length_npy is not None:
            cmd.extend(['--length_matrix', str(length_npy)])
        if avg_node_wise:
            cmd.append('--avg_node_wise')

        env = os.environ.copy()
        env.setdefault('MPLCONFIGDIR', str(work / 'mplconfig'))
        try:
            proc = subprocess.run(cmd, capture_output=True, text=True, env=env, timeout=600)
        except subprocess.TimeoutExpired:
            raise HTTPException(status_code=504, detail='scilpy graph measures timed out')
        if proc.returncode != 0:
            raise HTTPException(status_code=500,
                                detail=f'scilpy measures failed: {proc.stderr or proc.stdout}')

        try:
            result = json.loads(out_json.read_text())
            # Save to cache
            cache_file.write_text(json.dumps(result))
            return result
        except Exception as e:
            raise HTTPException(status_code=500, detail=f'Could not parse measures JSON: {e}')
    finally:
        try:
            shutil.rmtree(work)
        except Exception:
            pass
