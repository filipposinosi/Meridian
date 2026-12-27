"""Tractometry and tract-profile routes.

Extracted verbatim from ``app/routes/main.py``: per-subject tractometry
(tckresample/tcksample), tract-lesion distance, scilpy bundle-profile
tractometry, cross-subject aggregation, and available-tract discovery.
"""
import hashlib
import json
import math
import os
import shutil
import subprocess
import time
from pathlib import Path
from threading import Lock
from typing import Any, List, Optional, cast

from fastapi import APIRouter, HTTPException
import nibabel as nib
import numpy as np
from pydantic import BaseModel

from ..core import SubjectPaths, list_subjects
from ..utils import safe_join
from ..services.subject_tracts import find_scalar_map
from ..services.lesion_labels import refresh_outdated_split
from ..services.tck_matrix import _scilpy_python
from ..services.tract_orientation import is_reversed, orient_resampled_tck

router = APIRouter()

LESION_DISTANCE_CACHE_LOCK = Lock()

VALID_METRICS = ('fa', 'ad', 'rd', 'adc', 'md')


class _TractometryError(Exception):
    """Raised by the per-subject helper to signal a recoverable failure
    (the cross-subject endpoint catches this to keep going)."""

    def __init__(self, status: int, detail: str):
        super().__init__(detail)
        self.status = status
        self.detail = detail


def _validate_metric(metric: str) -> str:
    metric = (metric or 'fa').lower()
    if metric not in VALID_METRICS:
        raise _TractometryError(400, f'Unsupported metric: {metric}')
    return metric


def _validate_n_points(n_points: int) -> int:
    if n_points < 10 or n_points > 500:
        raise _TractometryError(400, 'n_points must be in [10, 500]')
    return n_points


_find_scalar_map = find_scalar_map


def _cache_key_name(tract_path: str, root: str) -> tuple[str, str]:
    """(basename, short hash of the subject-relative path) for cache file names."""
    rel = os.path.relpath(tract_path, root).replace(os.sep, '/')
    base = os.path.splitext(os.path.basename(tract_path))[0]
    return base, hashlib.sha1(rel.encode()).hexdigest()[:8]


def _mtime_or_none(path: Path) -> Optional[float]:
    try:
        return os.path.getmtime(path)
    except OSError:
        return None


def _compute_subject_tractometry(
    subject_id: str,
    tract: str,
    metric: str = 'fa',
    n_points: int = 100,
) -> dict:
    """Compute per-node tractometry profile for a single subject.

    Returns the cached/freshly-computed dict (matching the GET endpoint's response).
    Raises ``_TractometryError`` on any recoverable failure so the cross-subject
    aggregator can collect successful subjects and report skipped ones.
    """
    import tempfile

    metric = _validate_metric(metric)
    n_points = _validate_n_points(n_points)

    sp = SubjectPaths(subject_id)
    root = str(sp.main_folder)
    if not os.path.isdir(root):
        raise _TractometryError(404, 'Subject not found')

    try:
        tract_path = str(safe_join(root, tract))
    except HTTPException:
        raise _TractometryError(400, 'Invalid tract path')
    if not tract_path.endswith('.tck'):
        raise _TractometryError(400, 'Only .tck tracts are supported')
    if not os.path.isfile(tract_path):
        raise _TractometryError(404, 'Tract file not found')

    # Locate scalar map. ADC is alias of MD in MRtrix.
    scalar_path = _find_scalar_map(sp, metric)
    if scalar_path is None:
        raise _TractometryError(
            404,
            f'Scalar {metric.upper()} map not found. Run reconstruction first.'
        )

    # Cache check
    cache_dir = sp.processed / 'tractometry'
    cache_dir.mkdir(parents=True, exist_ok=True)
    tract_basename, tract_hash = _cache_key_name(tract_path, root)
    cache_file = cache_dir / f'{tract_basename}_{tract_hash}_{metric}_n{n_points}.json'
    tract_mtime = os.path.getmtime(tract_path)
    scalar_mtime = _mtime_or_none(scalar_path)
    if cache_file.exists():
        try:
            cached = json.loads(cache_file.read_text())
            # Entries without a centroid predate streamline orientation: their profile is meaningless.
            if 'centroid' in cached and cached.get('tract_mtime') == tract_mtime and cached.get('scalar_mtime') == scalar_mtime:
                return cached
        except Exception:
            pass

    if not shutil.which('tckresample') or not shutil.which('tcksample'):
        raise _TractometryError(500, 'MRtrix3 (tckresample/tcksample) not available')

    with tempfile.TemporaryDirectory() as tmp:
        resampled = os.path.join(tmp, 'resampled.tck')
        values_txt = os.path.join(tmp, 'values.txt')
        try:
            subprocess.run(
                ['tckresample', '-num_points', str(n_points), '-force', tract_path, resampled],
                check=True, capture_output=True, text=True
            )
            centroid = orient_resampled_tck(Path(resampled))
            subprocess.run(
                ['tcksample', '-force', resampled, str(scalar_path), values_txt],
                check=True, capture_output=True, text=True
            )
        except subprocess.CalledProcessError as e:
            raise _TractometryError(
                500,
                f'MRtrix command failed: {e.stderr or e.stdout or str(e)}'
            )

        # Parse: skip comment/header lines, each remaining line = one streamline with n_points values
        rows: list[list[float]] = []
        with open(values_txt) as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith('#'):
                    continue
                parts = line.split()
                try:
                    vals = [float(p) for p in parts]
                except ValueError:
                    continue
                if len(vals) == n_points:
                    rows.append(vals)

    if not rows:
        raise _TractometryError(500, 'tcksample produced no valid samples')

    # Per-node mean/std over the FINITE samples only: tcksample writes nan for points outside the
    # scalar volume, and NaN is not valid JSON (it would 500 the response and poison the cache).
    rows = [r for r in rows if any(math.isfinite(v) for v in r)]
    if not rows:
        raise _TractometryError(500, 'tcksample produced no finite samples')
    n = len(rows)
    means: list[float] = []
    stds: list[float] = []
    for i in range(n_points):
        col = [r[i] for r in rows if math.isfinite(r[i])]
        if not col:
            means.append(0.0)
            stds.append(0.0)
            continue
        m = sum(col) / len(col)
        means.append(m)
        stds.append((sum((v - m) ** 2 for v in col) / (len(col) - 1)) ** 0.5 if len(col) > 1 else 0.0)

    result = {
        'subject_id': subject_id,
        'tract': tract,
        'tract_basename': tract_basename,
        'metric': metric,
        'n_points': n_points,
        'n_streamlines': n,
        'scalar_path': os.path.relpath(str(scalar_path), root),
        'mean': means,
        'std': stds,
        'centroid': centroid,
        'tract_mtime': tract_mtime,
        'scalar_mtime': scalar_mtime,
    }
    try:
        cache_file.write_text(json.dumps(result))
    except Exception:
        pass
    return result


def _validate_n_labels(n_labels: int) -> int:
    if n_labels < 5 or n_labels > 50:
        raise _TractometryError(400, 'n_labels must be in [5, 50]')
    return n_labels


def _run_scilpy(scilpy_python: Path, module: str, args: list[str]) -> subprocess.CompletedProcess:
    try:
        return subprocess.run(
            [str(scilpy_python), '-m', f'scilpy.cli.{module}', *args],
            check=True, capture_output=True, text=True,
        )
    except subprocess.CalledProcessError as e:
        raise _TractometryError(500, f'{module} failed: {e.stderr or e.stdout or str(e)}')


def _first_value(d: dict) -> dict:
    """scilpy JSON outputs nest results under a filename-derived top-level key
    (e.g. the bundle or metric stem) whose exact spelling we don't control."""
    return next(iter(d.values())) if d else {}


def _compute_bundle_profile(
    subject_id: str,
    tract: str,
    metric: str = 'fa',
    n_labels: int = 20,
) -> dict:
    """Compute an along-tract profilometry profile for a single subject, following
    the scilpy bundle analysis pipeline (see apertureneuro.org/article/154022):

      scil_bundle_uniformize_endpoints -> scil_bundle_compute_centroid ->
      scil_bundle_label_map -> {scil_bundle_diameter, scil_bundle_volume_per_label,
      scil_bundle_mean_std --per_point, scil_volume_stats_in_labels}

    Each label is a cross-sectional slice of the bundle (perpendicular to its
    centroid), giving per-section volume, diameter, and scalar-metric statistics.
    Results are cached on disk per tract+metric+n_labels, keyed by tract mtime.
    """
    import tempfile

    metric = _validate_metric(metric)
    n_labels = _validate_n_labels(n_labels)

    scilpy_python = _scilpy_python()
    if not scilpy_python:
        raise _TractometryError(500, 'scilpy not available (missing .virtualenvs/scilpy)')

    sp = SubjectPaths(subject_id)
    root = str(sp.main_folder)
    if not os.path.isdir(root):
        raise _TractometryError(404, 'Subject not found')

    try:
        tract_path = str(safe_join(root, tract))
    except HTTPException:
        raise _TractometryError(400, 'Invalid tract path')
    if not tract_path.endswith('.tck'):
        raise _TractometryError(400, 'Only .tck tracts are supported')
    if not os.path.isfile(tract_path):
        raise _TractometryError(404, 'Tract file not found')

    scalar_path = _find_scalar_map(sp, metric)
    if scalar_path is None:
        raise _TractometryError(404, f'Scalar {metric.upper()} map not found. Run reconstruction first.')

    tract_basename, tract_hash = _cache_key_name(tract_path, root)
    cache_dir = sp.processed / 'tractometry'
    cache_dir.mkdir(parents=True, exist_ok=True)
    cache_file = cache_dir / f'{tract_basename}_{tract_hash}_{metric}_profile_n{n_labels}.json'
    tract_mtime = os.path.getmtime(tract_path)
    scalar_mtime = _mtime_or_none(scalar_path)
    if cache_file.exists():
        try:
            cached = json.loads(cache_file.read_text())
            if cached.get('tract_mtime') == tract_mtime and cached.get('scalar_mtime') == scalar_mtime:
                return cached
        except Exception:
            pass

    with tempfile.TemporaryDirectory() as tmp_str:
        tmp = Path(tmp_str)
        # Reference the scalar map (not the T1w structural): scil_bundle_label_map
        # rasterizes into this grid, and scil_bundle_mean_std later requires the
        # label map and scalar map to share the exact same affine/dimensions.
        ref_args = ['--reference', str(scalar_path)]

        uniform_bundle = tmp / 'uniform.tck'
        _run_scilpy(scilpy_python, 'scil_bundle_uniformize_endpoints', [
            str(tract_path), str(uniform_bundle), '--auto', *ref_args, '-f',
        ])

        centroid = tmp / 'centroid.trk'
        _run_scilpy(scilpy_python, 'scil_bundle_compute_centroid', [
            str(uniform_bundle), str(centroid), '--nb_points', str(n_labels), *ref_args, '-f',
        ])

        labelmap_dir = tmp / 'labelmap'
        _run_scilpy(scilpy_python, 'scil_bundle_label_map', [
            str(uniform_bundle), str(centroid), str(labelmap_dir), *ref_args, '-f',
        ])
        labels_map = labelmap_dir / 'labels_map.nii.gz'
        if not labels_map.exists():
            raise _TractometryError(500, 'scil_bundle_label_map produced no label map')

        diameter_proc = _run_scilpy(scilpy_python, 'scil_bundle_diameter', [
            str(uniform_bundle), str(labels_map), '--fitting_func', 'lin_up', *ref_args, '-f',
        ])
        volume_proc = _run_scilpy(scilpy_python, 'scil_bundle_volume_per_label', [
            str(labels_map), tract_basename, '-f',
        ])
        meanstd_proc = _run_scilpy(scilpy_python, 'scil_bundle_mean_std', [
            str(uniform_bundle), str(scalar_path), '--per_point', str(labels_map), *ref_args,
        ])

        lut = {str(i): f'L{i:03d}' for i in range(1, n_labels + 1)}
        lut_path = tmp / 'lut.json'
        lut_path.write_text(json.dumps(lut))
        stats_proc = _run_scilpy(scilpy_python, 'scil_volume_stats_in_labels', [
            str(labels_map), str(lut_path), '--metrics', str(scalar_path), '-f',
        ])

        n_streamlines = 0
        try:
            n_streamlines = int(nib.streamlines.load(str(uniform_bundle), lazy_load=True).header.get('count', 0))
        except Exception:
            pass

        try:
            diameter_by_label = {int(k): v for k, v in _first_value(json.loads(diameter_proc.stdout)).get('diameter', {}).items()}
        except Exception:
            diameter_by_label = {}
        try:
            volume_by_label = {int(k): v for k, v in _first_value(json.loads(volume_proc.stdout)).get('volume', {}).items()}
        except Exception:
            volume_by_label = {}
        try:
            meanstd_by_label = {int(k): v for k, v in _first_value(_first_value(json.loads(meanstd_proc.stdout))).items()}
        except Exception:
            meanstd_by_label = {}
        try:
            stats_by_label = {v['ROI-idx']: v for v in json.loads(stats_proc.stdout).values()}
        except Exception:
            stats_by_label = {}

    labels_out = []
    for i in range(1, n_labels + 1):
        ms = meanstd_by_label.get(i, {})
        st = stats_by_label.get(i, {})
        di = diameter_by_label.get(i, {})
        labels_out.append({
            'label': i,
            'mean': ms.get('mean'),
            'std': ms.get('std'),
            'n_voxels': st.get('nb-vx-roi'),
            'volume_mm3': volume_by_label.get(i),
            'diameter_mm': di.get('mean'),
            'diameter_fit_error': di.get('std'),
        })

    result = {
        'subject_id': subject_id,
        'tract': tract,
        'tract_basename': tract_basename,
        'metric': metric,
        'n_labels': n_labels,
        'n_streamlines': n_streamlines,
        'scalar_path': os.path.relpath(str(scalar_path), root),
        'tract_mtime': tract_mtime,
        'scalar_mtime': scalar_mtime,
        'labels': labels_out,
    }
    try:
        cache_file.write_text(json.dumps(result))
    except Exception:
        pass
    return result


def _rel_parts_lower(path: Path, base: Path) -> str:
    """Subject-relative path (lowercase) so a library under a 'cache' dir is not misjudged."""
    try:
        return str(path.relative_to(base)).lower()
    except ValueError:
        return str(path).lower()


def _find_lesion_mask(sp: SubjectPaths) -> Optional[Path]:
    """Find the best available lesion mask for distance calculations.
    Prioritizes tumorcore split mask, then any qsiprep lesion, then any lesion."""
    candidates = [
        p for p in sp.main_folder.rglob('*.nii*')
        if 'lesion' in p.name.lower() and 'cache' not in _rel_parts_lower(p, sp.main_folder)
    ]
    if not candidates:
        return None

    def score(path: Path) -> tuple[int, str]:
        text = str(path).lower()
        value = 0
        if 'processed' in text:
            value += 10
        if 'tumorcore' in text:
            value += 20
        if 'qsiprep' in text or 'desc-preproc' in text:
            value += 6
        if 'mask' in text:
            value += 3
        if 'native' in text:
            value -= 1
        return (-value, str(path))

    return sorted(candidates, key=score)[0]


def _compute_tract_lesion_distance(subject_id: str, tract: str) -> dict:
    """Compute shortest distance from lesion masks (tumorcore, edema, necrosis) to a tract in millimeters."""
    sp = SubjectPaths(subject_id)
    root = str(sp.main_folder)
    if not os.path.isdir(root):
        raise _TractometryError(404, 'Subject not found')

    try:
        tract_path = str(safe_join(root, tract))
    except HTTPException:
        raise _TractometryError(400, 'Invalid tract path')
    if not tract_path.endswith('.tck'):
        raise _TractometryError(400, 'Only .tck tracts are supported')
    if not os.path.isfile(tract_path):
        raise _TractometryError(404, 'Tract file not found')

    # Find all split lesion masks (enhancing tumour is part of tumorcore)
    refresh_outdated_split(sp.segmentations, sp.processed, subject_id)
    label_masks = {}
    for label in ('tumorcore', 'edema', 'necrosis'):
        candidates = [
            p for p in sp.main_folder.rglob('*.nii*')
            if label in p.name.lower() and 'cache' not in _rel_parts_lower(p, sp.main_folder)
        ]
        if candidates:
            label_masks[label] = sorted(candidates, key=lambda p: ('processed' in str(p).lower(), 'qsiprep' in str(p).lower()), reverse=True)[0]

    if not label_masks:
        generic_lesion = _find_lesion_mask(sp)
        if generic_lesion:
            label_masks['lesion'] = generic_lesion

    if not label_masks:
        raise _TractometryError(404, 'No lesion masks found for this subject')

    tract_basename = os.path.splitext(os.path.basename(tract_path))[0]
    tract_mtime = os.path.getmtime(tract_path)

    # Use combined mtime of all lesion masks for cache key
    lesion_mtimes = {label: os.path.getmtime(path) for label, path in label_masks.items()}
    lesion_key = hashlib.md5(''.join(f'{label}:{mt}' for label, mt in sorted(lesion_mtimes.items())).encode()).hexdigest()[:10]
    cache_dir = sp.processed / 'tractometry'
    cache_dir.mkdir(parents=True, exist_ok=True)
    cache_file = cache_dir / 'lesion_distances.json'
    tract_cache_key = os.path.relpath(tract_path, root)

    with LESION_DISTANCE_CACHE_LOCK:
        if cache_file.exists():
            try:
                cache_payload = json.loads(cache_file.read_text())
                cached = cache_payload.get('tracts', {}).get(tract_cache_key)
                if (
                    cached
                    and cached.get('tract_mtime') == tract_mtime
                    and cached.get('lesion_mtimes') == lesion_mtimes
                    and cached.get('lesion_key') == lesion_key
                ):
                    return cached
            except Exception:
                pass

    try:
        from scipy.spatial import cKDTree
        from nibabel.affines import apply_affine
    except Exception as e:
        raise _TractometryError(500, f'SciPy/NiBabel affine tools are required: {e}')

    # Load tract points once
    try:
        tractogram = nib.streamlines.load(tract_path)
        streamlines = tractogram.streamlines
        if len(streamlines) == 0:
            raise _TractometryError(400, 'Tract contains no streamlines')
        tract_points = np.concatenate([np.asarray(s, dtype=np.float32) for s in streamlines if len(s) > 0], axis=0)
    except _TractometryError:
        raise
    except Exception as e:
        raise _TractometryError(500, f'Failed to load tractogram: {e}')

    if tract_points.size == 0:
        raise _TractometryError(400, 'Tract contains no valid points')

    tree = cKDTree(tract_points)
    distances_by_label: dict[str, Optional[dict[str, object]]] = {}

    for label, lesion_path in label_masks.items():
        try:
            lesion_img: Any = nib.load(str(lesion_path))
            lesion_data = np.asanyarray(lesion_img.dataobj)
            lesion_vox = np.argwhere(lesion_data > 0)
        except Exception as e:
            continue

        if lesion_vox.size == 0:
            distances_by_label[label] = None
            continue

        lesion_points = apply_affine(lesion_img.affine, lesion_vox).astype(np.float32)
        min_dist = float('inf')
        sum_dist = 0.0
        count = 0
        chunk_size = 100_000
        for start in range(0, lesion_points.shape[0], chunk_size):
            chunk = lesion_points[start:start + chunk_size]
            try:
                distances, _ = tree.query(chunk, k=1, workers=-1)
            except TypeError:
                distances, _ = tree.query(chunk, k=1)
            distances = np.asarray(distances, dtype=float)
            if distances.size:
                min_dist = min(min_dist, float(np.min(distances)))
                sum_dist += float(np.sum(distances))
                count += int(distances.size)

        if not np.isfinite(min_dist):
            distances_by_label[label] = None
            continue

        voxel_sizes = lesion_img.header.get_zooms()[:3]
        half_voxel_diag = float(np.linalg.norm(voxel_sizes) / 2.0)
        distances_by_label[label] = {
            'min_distance_mm': min_dist,
            'mean_lesion_voxel_distance_mm': float(sum_dist / count) if count else min_dist,
            'lesion_voxels': int(lesion_points.shape[0]),
            'intersects': bool(min_dist <= half_voxel_diag),
            'lesion_mask': os.path.relpath(str(lesion_path), root),
        }

    finite_distances: List[float] = [
        cast(float, d.get('min_distance_mm'))
        for d in distances_by_label.values()
        if isinstance(d, dict) and isinstance(d.get('min_distance_mm'), (int, float))
    ]

    result = {
        'subject_id': subject_id,
        'tract': tract,
        'tract_basename': tract_basename,
        'tract_points': int(tract_points.shape[0]),
        'tract_mtime': tract_mtime,
        'lesion_mtimes': lesion_mtimes,
        'lesion_key': lesion_key,
        'min_distance_mm': min(finite_distances) if finite_distances else None,
        'intersects': any(
            bool(d.get('intersects'))
            for d in distances_by_label.values()
            if isinstance(d, dict)
        ),
        'distances': distances_by_label,
    }
    with LESION_DISTANCE_CACHE_LOCK:
        try:
            if cache_file.exists():
                cache_payload = json.loads(cache_file.read_text())
            else:
                cache_payload = {}
            tracts_cache = cache_payload.get('tracts')
            if not isinstance(tracts_cache, dict):
                tracts_cache = {}
            tracts_cache[tract_cache_key] = result
            cache_payload.update({
                'subject_id': subject_id,
                'schema_version': 1,
                'updated_at': time.time(),
                'lesion_mtimes': lesion_mtimes,
                'tracts': tracts_cache,
            })
            tmp_file = cache_file.with_suffix('.tmp')
            tmp_file.write_text(json.dumps(cache_payload))
            tmp_file.replace(cache_file)
        except Exception:
            pass
    return result


@router.get('/subjects/{subject_id}/tractometry')
def tractometry(subject_id: str, tract: str, metric: str = 'fa', n_points: int = 100):
    """Compute tractometry profile (per-node mean/std of a scalar metric along a tract).

    Uses MRtrix3 tckresample + tcksample. Results are cached on disk per tract+metric.
    """
    try:
        return _compute_subject_tractometry(subject_id, tract, metric, n_points)
    except _TractometryError as e:
        raise HTTPException(status_code=e.status, detail=e.detail)


@router.get('/subjects/{subject_id}/tract-lesion-distance')
def tract_lesion_distance(subject_id: str, tract: str):
    """Compute the shortest lesion-mask distance to a tract in millimeters.

    `tract` may be a bare basename (e.g. "UF_R") or a relative .tck path; bare
    names are resolved against processed/tracts/.
    """
    resolved = tract
    if not tract.endswith('.tck') or not os.path.isfile(safe_join(SubjectPaths(subject_id).main_folder, tract)):
        discovered = _discover_tract_path(subject_id, tract)
        if discovered:
            resolved = discovered
    try:
        return _compute_tract_lesion_distance(subject_id, resolved)
    except _TractometryError as e:
        raise HTTPException(status_code=e.status, detail=e.detail)


@router.get('/subjects/{subject_id}/tract-profile')
def tract_profile(subject_id: str, tract: str, metric: str = 'fa', n_labels: int = 20):
    """Compute along-tract profilometry for a single subject (scilpy bundle
    label-map pipeline): per-section volume, diameter, and scalar-metric
    mean/std/max, from tract head to tail.

    `tract` may be a bare basename (e.g. "UF_R") or a relative .tck path; bare
    names are resolved against processed/tracts/.
    """
    resolved = tract
    if not tract.endswith('.tck') or not os.path.isfile(safe_join(SubjectPaths(subject_id).main_folder, tract)):
        discovered = _discover_tract_path(subject_id, tract)
        if discovered:
            resolved = discovered
    try:
        return _compute_bundle_profile(subject_id, resolved, metric, n_labels)
    except _TractometryError as e:
        raise HTTPException(status_code=e.status, detail=e.detail)


def _discover_tract_path(subject_id: str, tract_name: str) -> Optional[str]:
    """Find a tract file under processed/tracts/ matching the given basename.

    `tract_name` may be the bare basename (e.g. "AF_left") or include ".tck".
    Returns the path relative to the subject's main folder, or None if not found.
    """
    try:
        safe_join('.', tract_name)  # rejects abs, '..', backslash-rooted and drive-prefixed names
    except HTTPException:
        raise HTTPException(status_code=400, detail='Invalid tract path')
    sp = SubjectPaths(subject_id)
    tracts_dir = sp.processed / 'tracts'
    if not tracts_dir.is_dir():
        return None

    # Normalize: strip extension
    base = tract_name
    for ext in ('.tck', '.trk'):
        if base.lower().endswith(ext):
            base = base[: -len(ext)]
            break

    candidate = tracts_dir / f'{base}.tck'
    if candidate.is_file():
        return os.path.relpath(str(candidate), str(sp.main_folder))

    # Recursive search as a fallback (in case the tract sits in a subdirectory)
    for path in tracts_dir.rglob(f'{base}.tck'):
        if path.is_file():
            return os.path.relpath(str(path), str(sp.main_folder))

    return None


class CrossSubjectTractometryRequest(BaseModel):
    tract_name: str
    subjects: Optional[List[str]] = None  # if None, auto-discover from all subjects
    paths: Optional[List[str]] = None     # optional explicit per-subject relative paths (parallel to `subjects`)
    metric: str = 'fa'
    n_points: int = 100
    compute_lesion_distance: bool = False


@router.post('/tractometry/cross-subject')
def cross_subject_tractometry(req: CrossSubjectTractometryRequest):
    """Compute a group-wise tractometry profile.

    For each subject, the corresponding tract is resampled to ``n_points`` and
    sampled against the requested scalar metric (FA/AD/RD/MD). The per-subject
    along-tract mean profile is averaged across subjects to produce the group
    profile, with between-subject std and SEM bands.

    Strategy:
      1. Validate metric + n_points up front.
      2. Build the per-subject (subject_id, tract_rel_path) list:
         - If ``paths`` is provided, zip with ``subjects``.
         - Else if ``subjects`` is provided, auto-discover the tract by name in each.
         - Else discover from every subject the server knows about.
      3. Run ``_compute_subject_tractometry`` per subject in a thread pool. Catch
         _TractometryError per subject so one bad subject doesn't fail the whole
         group.
      4. Aggregate per-node across the successful subjects.
    """
    from concurrent.futures import ThreadPoolExecutor, as_completed

    try:
        metric = _validate_metric(req.metric)
        n_points = _validate_n_points(req.n_points)
    except _TractometryError as e:
        raise HTTPException(status_code=e.status, detail=e.detail)

    tract_name = (req.tract_name or '').strip()
    if not tract_name:
        raise HTTPException(status_code=400, detail='tract_name is required')

    # 1. Build list of (subject_id, tract_rel_path)
    pairs: list[tuple[str, Optional[str]]] = []
    if req.paths is not None and req.subjects is not None:
        if len(req.paths) != len(req.subjects):
            raise HTTPException(
                status_code=400,
                detail='paths and subjects must have the same length',
            )
        pairs = list(zip(req.subjects, req.paths))
    else:
        subject_ids = req.subjects
        if subject_ids is None:
            # Pull every subject directory we know about
            try:
                subject_ids = [s['id'] if isinstance(s, dict) else s for s in list_subjects()]
            except Exception:
                subject_ids = []
        for sid in subject_ids:
            pairs.append((sid, _discover_tract_path(sid, tract_name)))

    if not pairs:
        raise HTTPException(status_code=400, detail='No subjects to process')

    # 2. Run per-subject computations in parallel
    per_subject: list[dict] = []
    skipped: list[dict] = []

    def _worker(sid: str, tract_rel: Optional[str]):
        if not tract_rel:
            raise _TractometryError(404, f'Tract "{tract_name}" not found for subject {sid}')
        result = _compute_subject_tractometry(sid, tract_rel, metric, n_points)
        if req.compute_lesion_distance:
            try:
                result['lesion_distance'] = _compute_tract_lesion_distance(sid, tract_rel)
            except _TractometryError as e:
                result['lesion_distance_error'] = {'reason': e.detail, 'status': e.status}
        return result

    # Use a small pool — MRtrix is CPU-bound per process so 4 is a reasonable balance
    max_workers = min(4, max(1, len(pairs)))
    with ThreadPoolExecutor(max_workers=max_workers) as pool:
        futures = {pool.submit(_worker, sid, path): sid for sid, path in pairs}
        for fut in as_completed(futures):
            sid = futures[fut]
            try:
                result = fut.result()
                per_subject.append({
                    'subject_id': result['subject_id'],
                    'tract': result['tract'],
                    'tract_basename': result['tract_basename'],
                    'n_streamlines': result['n_streamlines'],
                    'mean': result['mean'],
                    'std': result['std'],
                    'centroid': result.get('centroid'),
                    'lesion_distance': result.get('lesion_distance'),
                    'lesion_distance_error': result.get('lesion_distance_error'),
                })
            except _TractometryError as e:
                skipped.append({'subject_id': sid, 'reason': e.detail, 'status': e.status})
            except Exception as e:  # pragma: no cover — defensive
                skipped.append({'subject_id': sid, 'reason': str(e), 'status': 500})

    # Sort subjects deterministically by id for stable client rendering
    per_subject.sort(key=lambda s: s['subject_id'])
    # Every profile must run the same way along the bundle before nodes are averaged.
    reference = per_subject[0].get('centroid') if per_subject else None
    for s in per_subject:
        if is_reversed(s.pop('centroid', None), reference):
            s['mean'], s['std'] = s['mean'][::-1], s['std'][::-1]

    # 3. Aggregate per-node across subjects (mean of per-subject means + between-subject std/SEM)
    n = len(per_subject)
    if n == 0:
        return {
            'tract_name': tract_name,
            'metric': metric,
            'n_points': n_points,
            'n_subjects': 0,
            'subjects': [],
            'skipped': skipped,
            'group_mean': [],
            'group_std': [],
            'group_sem': [],
            'average_lesion_distance_mm': None,
            'lesion_distance_subjects': 0,
            'x': list(range(n_points)),
        }

    group_mean: list[float] = []
    group_std: list[float] = []
    group_sem: list[float] = []
    for i in range(n_points):
        vals = [s['mean'][i] for s in per_subject if i < len(s['mean'])]
        if not vals:
            group_mean.append(0.0)
            group_std.append(0.0)
            group_sem.append(0.0)
            continue
        m = sum(vals) / len(vals)
        if len(vals) > 1:
            sd = (sum((v - m) ** 2 for v in vals) / (len(vals) - 1)) ** 0.5
        else:
            sd = 0.0
        sem = sd / (len(vals) ** 0.5) if len(vals) > 0 else 0.0
        group_mean.append(m)
        group_std.append(sd)
        group_sem.append(sem)

    lesion_distances = [
        s.get('lesion_distance', {}).get('min_distance_mm')
        for s in per_subject
        if isinstance(s.get('lesion_distance'), dict)
           and isinstance(s.get('lesion_distance', {}).get('min_distance_mm'), (int, float))
    ]

    return {
        'tract_name': tract_name,
        'metric': metric,
        'n_points': n_points,
        'n_subjects': n,
        'subjects': per_subject,
        'skipped': skipped,
        'group_mean': group_mean,
        'group_std': group_std,
        'group_sem': group_sem,
        'average_lesion_distance_mm': (sum(lesion_distances) / len(lesion_distances)) if lesion_distances else None,
        'lesion_distance_subjects': len(lesion_distances),
        'x': list(range(n_points)),
    }


class CrossSubjectProfileRequest(BaseModel):
    tract_name: str
    subjects: Optional[List[str]] = None  # if None, auto-discover from all subjects
    paths: Optional[List[str]] = None     # optional explicit per-subject relative paths (parallel to `subjects`)
    metric: str = 'fa'
    n_labels: int = 20


def _mean(vals: list[float]) -> Optional[float]:
    vals = [v for v in vals if isinstance(v, (int, float))]
    return sum(vals) / len(vals) if vals else None


def _std(vals: list[float]) -> Optional[float]:
    vals = [v for v in vals if isinstance(v, (int, float))]
    if len(vals) < 2:
        return 0.0 if vals else None
    m = sum(vals) / len(vals)
    return (sum((v - m) ** 2 for v in vals) / (len(vals) - 1)) ** 0.5


@router.post('/tractometry/cross-subject-profile')
def cross_subject_profile(req: CrossSubjectProfileRequest):
    """Compute a group-wise along-tract profilometry profile using the scilpy
    bundle label-map pipeline (see apertureneuro.org/article/154022): per-section
    volume, diameter, and scalar-metric statistics, averaged across subjects.
    """
    from concurrent.futures import ThreadPoolExecutor, as_completed

    try:
        metric = _validate_metric(req.metric)
        n_labels = _validate_n_labels(req.n_labels)
    except _TractometryError as e:
        raise HTTPException(status_code=e.status, detail=e.detail)

    tract_name = (req.tract_name or '').strip()
    if not tract_name:
        raise HTTPException(status_code=400, detail='tract_name is required')

    pairs: list[tuple[str, Optional[str]]] = []
    if req.paths is not None and req.subjects is not None:
        if len(req.paths) != len(req.subjects):
            raise HTTPException(status_code=400, detail='paths and subjects must have the same length')
        pairs = list(zip(req.subjects, req.paths))
    else:
        subject_ids = req.subjects
        if subject_ids is None:
            try:
                subject_ids = [s['id'] if isinstance(s, dict) else s for s in list_subjects()]
            except Exception:
                subject_ids = []
        for sid in subject_ids:
            pairs.append((sid, _discover_tract_path(sid, tract_name)))

    if not pairs:
        raise HTTPException(status_code=400, detail='No subjects to process')

    per_subject: list[dict] = []
    skipped: list[dict] = []

    def _worker(sid: str, tract_rel: Optional[str]):
        if not tract_rel:
            raise _TractometryError(404, f'Tract "{tract_name}" not found for subject {sid}')
        return _compute_bundle_profile(sid, tract_rel, metric, n_labels)

    # scilpy's bundle pipeline is CPU-bound and much heavier than tckresample/tcksample
    max_workers = min(4, max(1, len(pairs)))
    with ThreadPoolExecutor(max_workers=max_workers) as pool:
        futures = {pool.submit(_worker, sid, path): sid for sid, path in pairs}
        for fut in as_completed(futures):
            sid = futures[fut]
            try:
                per_subject.append(fut.result())
            except _TractometryError as e:
                skipped.append({'subject_id': sid, 'reason': e.detail, 'status': e.status})
            except Exception as e:  # pragma: no cover — defensive
                skipped.append({'subject_id': sid, 'reason': str(e), 'status': 500})

    per_subject.sort(key=lambda s: s['subject_id'])
    n = len(per_subject)

    group_labels = []
    for i in range(n_labels):
        label = i + 1
        per_field = {}
        for field in ('mean', 'std', 'diameter_mm', 'volume_mm3'):
            vals = [
                s['labels'][i].get(field)
                for s in per_subject
                if i < len(s.get('labels', [])) and isinstance(s['labels'][i].get(field), (int, float))
            ]
            per_field[field] = {'mean': _mean(vals), 'std': _std(vals)}
        group_labels.append({'label': label, **per_field})

    return {
        'tract_name': tract_name,
        'metric': metric,
        'n_labels': n_labels,
        'n_subjects': n,
        'subjects': per_subject,
        'skipped': skipped,
        'group_labels': group_labels,
    }


@router.get('/tractometry/available-tracts')
def list_cross_subject_tracts(min_subjects: int = 2):
    """Discover tract basenames present in at least ``min_subjects`` subjects.

    Used by the dashboard's cross-subject panel to populate the picker.
    """
    try:
        subjects = [s['id'] if isinstance(s, dict) else s for s in list_subjects()]
    except Exception:
        subjects = []

    by_name: dict[str, list[str]] = {}
    for sid in subjects:
        sp = SubjectPaths(sid)
        tracts_dir = sp.processed / 'tracts'
        if not tracts_dir.is_dir():
            continue
        for path in tracts_dir.rglob('*.tck'):
            base = path.stem
            by_name.setdefault(base, []).append(sid)

    groups = [
        {
            'name': name,
            'subjects': sorted(set(sids)),
            'count': len(set(sids)),
        }
        for name, sids in by_name.items()
        if len(set(sids)) >= min_subjects
    ]
    groups.sort(key=lambda g: (-cast(int, g['count']), cast(str, g['name'])))
    return {'groups': groups, 'total_subjects': len(subjects)}
