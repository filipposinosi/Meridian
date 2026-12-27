"""Live (streamed) intensity registration for the viewer.

A moving volume is registered onto the subject's structural reference with
SimpleITK while per-iteration progress (metric + current transform matrix) is
buffered as events, so the frontend can draw a loss curve and move the volume
in real time over SSE. See ``routes/registration.py`` for the HTTP layer.

Matrix convention (shared with the frontend): ``matrix`` is a row-major 4x4 in
RAS world mm such that ``registered_vox2ras = matrix @ moving_original_vox2ras``
(moving world -> reference world). ITK transforms map fixed(LPS) -> moving(LPS),
hence ``matrix = D @ inv(T_itk) @ D`` with ``D = diag(-1, -1, 1, 1)``.
"""
from __future__ import annotations

import hashlib
import json
import math
import os
import re
import threading
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Optional

import nibabel as nib
import numpy as np
from fastapi import HTTPException

from ..core import SubjectPaths
from ..utils import safe_join
from .nifti_tree import _nib_affine_key
from .registration import _is_label_volume, _register_session_temp
from .settings import settings_store

DEFAULT_LEVELS = (4, 2, 1)
MAX_ITERATIONS = 100
PLATEAU_WINDOW = 10
PLATEAU_MIN_VALUE = 1e-6
LEARNING_RATE = 1.0
MIN_STEP = 1e-4
SAMPLING_BUDGET = 60000  # metric points per iteration (30k drifted 0.85 mm from the old result, 60k 0.09 mm)
MASK_MIN_VOXELS = 500  # below this the reference mask is ignored (degenerate/blank mask)
MAX_EVENTS_PER_SEC = 30.0
FINISHED_JOB_TTL_S = 600.0

_D = np.diag([-1.0, -1.0, 1.0, 1.0])


# ---------------------------------------------------------------------------
# LPS <-> RAS matrix convention
# ---------------------------------------------------------------------------
def itk_hom_to_ras_matrix(t_itk_hom: np.ndarray) -> np.ndarray:
    """ITK homogeneous transform (fixed LPS -> moving LPS) -> moving RAS -> reference RAS."""
    return _D @ np.linalg.inv(np.asarray(t_itk_hom, dtype=float)) @ _D


def ras_matrix_to_itk_hom(matrix: np.ndarray) -> np.ndarray:
    """Inverse of :func:`itk_hom_to_ras_matrix`."""
    return _D @ np.linalg.inv(np.asarray(matrix, dtype=float)) @ _D


def _sitk():
    import SimpleITK as sitk  # lazy: keep app import light
    return sitk


def itk_transform_to_hom(tx) -> np.ndarray:
    """4x4 homogeneous matrix of any affine-type SimpleITK transform."""
    p0 = np.array(tx.TransformPoint((0.0, 0.0, 0.0)))
    h = np.eye(4)
    for i in range(3):
        e = [0.0, 0.0, 0.0]
        e[i] = 1.0
        h[:3, i] = np.array(tx.TransformPoint(tuple(e))) - p0
    h[:3, 3] = p0
    return h


def itk_transform_to_ras_matrix(tx) -> np.ndarray:
    return itk_hom_to_ras_matrix(itk_transform_to_hom(tx))


def ras_matrix_to_itk_transform(matrix: np.ndarray):
    sitk = _sitk()
    h = ras_matrix_to_itk_hom(matrix)
    tx = sitk.AffineTransform(3)
    tx.SetMatrix(h[:3, :3].flatten().tolist())
    tx.SetTranslation(h[:3, 3].tolist())
    return tx


def _flat(m: np.ndarray) -> List[float]:
    return [float(v) for v in np.asarray(m, dtype=float).reshape(16)]


# ---------------------------------------------------------------------------
# Jobs (per-job buffered events, replayable by late SSE subscribers)
# ---------------------------------------------------------------------------
TERMINAL_TYPES = ("done", "error", "cancelled")


@dataclass
class LiveJob:
    job_id: str = field(default_factory=lambda: uuid.uuid4().hex)
    events: List[Dict[str, Any]] = field(default_factory=list)
    lock: threading.Lock = field(default_factory=threading.Lock)
    cancel_event: threading.Event = field(default_factory=threading.Event)
    thread: Optional[threading.Thread] = None
    finished_at: Optional[float] = None
    key: Optional[tuple] = None  # (session_id, cache key) for in-flight de-duplication

    def emit(self, event: Dict[str, Any]) -> None:
        with self.lock:
            self.events.append(event)
            if event.get("type") in TERMINAL_TYPES:
                self.finished_at = time.monotonic()

    def snapshot(self, start: int) -> List[Dict[str, Any]]:
        with self.lock:
            return self.events[start:]

    @property
    def finished(self) -> bool:
        return self.finished_at is not None


_JOBS: Dict[str, LiveJob] = {}
_JOBS_LOCK = threading.Lock()


def get_job(job_id: str) -> Optional[LiveJob]:
    with _JOBS_LOCK:
        return _JOBS.get(job_id)


def _prune_jobs() -> None:
    now = time.monotonic()
    with _JOBS_LOCK:
        for jid in [j for j, job in _JOBS.items()
                    if job.finished_at is not None and now - job.finished_at > FINISHED_JOB_TTL_S]:
            _JOBS.pop(jid, None)


def cancel_job(job_id: str) -> bool:
    job = get_job(job_id)
    if job is None:
        return False
    job.cancel_event.set()
    return True


# ---------------------------------------------------------------------------
# Planning (validation, fast path)
# ---------------------------------------------------------------------------
@dataclass
class LivePlan:
    sp: SubjectPaths
    root: Path
    src_abs: Path
    ref_abs: Path
    source_path: str
    session_id: str
    transform: str
    metric: str
    out_path: Path
    cache_file: Path
    levels: tuple = DEFAULT_LEVELS


def _session_out_path(sp: SubjectPaths, src_abs: Path, session_id: str, key: str) -> Path:
    # Own name (never warp-to-mni's ``_mni_tmp``) that embeds the cache key, so different
    # transform/metric/reference results never collide.
    safe_session = re.sub(r'[^a-zA-Z0-9_-]', '_', session_id)[:64]
    temp_dir = sp.processed / 'session_temps' / safe_session
    temp_dir.mkdir(parents=True, exist_ok=True)
    base = src_abs.name
    for ext in ('.nii.gz', '.nii', '.mgz'):
        if base.lower().endswith(ext):
            base = base[:-len(ext)]
            break
    return temp_dir / f'{base}_live_{key[:8]}.nii.gz'


def _cache_file(sp: SubjectPaths, src_abs: Path, ref_abs: Path, transform: str, metric: str,
                levels: tuple = DEFAULT_LEVELS) -> Path:
    def sig(p: Path) -> str:
        try:
            return f'{p.resolve()}:{p.stat().st_mtime_ns}'
        except OSError:
            return str(p)
    key = hashlib.sha1('|'.join([sig(src_abs), sig(ref_abs), transform, metric,
                                   'x'.join(str(v) for v in levels)]).encode()).hexdigest()[:16]
    return sp.transformations / 'live_registration' / f'{key}.json'


def plan_live_registration(sp: SubjectPaths, root: Path, source_path: str, session_id: str,
                           reference_path: Optional[str] = None, transform: str = 'affine',
                           metric: str = 'mi') -> Dict[str, Any] | LivePlan:
    """Validate the request. Returns a fast-path response dict or a :class:`LivePlan`."""
    if transform not in ('rigid', 'affine'):
        raise HTTPException(status_code=400, detail='transform must be rigid or affine')
    if metric not in ('mi', 'ncc', 'ssd'):
        raise HTTPException(status_code=400, detail='metric must be mi, ncc or ssd')
    src_abs = safe_join(root, source_path)
    if not src_abs.exists():
        raise HTTPException(status_code=404, detail='Source file not found')

    ref_opt: Optional[Path] = safe_join(root, reference_path) if reference_path else sp.display_reference
    if not reference_path and (not ref_opt or not Path(ref_opt).exists()):
        # Not preprocessed yet: nothing to align to, so the file is shown as it is.
        return {'job_id': None, 'display_path': source_path, 'registered': False, 'matrix': None}
    if not ref_opt or not Path(ref_opt).exists():
        raise HTTPException(status_code=400, detail='No reference image available for this subject')
    ref_abs = Path(ref_opt)

    name_lower = src_abs.name.lower()
    if not reference_path and ('preproc' in name_lower or 'acpc' in name_lower):
        return {'job_id': None, 'display_path': source_path, 'registered': False, 'matrix': None}
    src_key = _nib_affine_key(src_abs)
    if src_key is None:
        raise HTTPException(status_code=400, detail='Cannot read affine for this file')
    try:
        if len(nib.load(str(src_abs)).shape) > 3:  # type: ignore[attr-defined]
            raise HTTPException(status_code=400, detail='4D volumes are not supported for live registration')
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(status_code=400, detail='Cannot read this file')
    if src_key == _nib_affine_key(ref_abs):
        return {'job_id': None, 'display_path': source_path, 'registered': False, 'matrix': None}

    levels = settings_store.registration_levels()
    cache_file = _cache_file(sp, src_abs, ref_abs, transform, metric, levels)
    out_path = _session_out_path(sp, src_abs, session_id, cache_file.stem)
    plan = LivePlan(sp, root, src_abs, ref_abs, source_path, session_id, transform, metric,
                    out_path, cache_file, levels)

    if cache_file.exists():
        try:
            cached = json.loads(cache_file.read_text())
            cached_matrix = np.array(cached['matrix'], dtype=float).reshape(4, 4)
            if not out_path.exists():
                _resample_to_reference(src_abs, ref_abs, cached_matrix, out_path)
            _register_session_temp(session_id, str(out_path))
            # ``matrix`` (moving world -> reference world) lets the client record where the
            # source sits in reference world even though it displays the resampled file.
            return {'job_id': None, 'display_path': str(out_path.relative_to(root)), 'registered': True,
                    'matrix': _flat(cached_matrix)}
        except Exception:
            pass  # stale/corrupt cache -> recompute
    return plan


# ---------------------------------------------------------------------------
# Registration
# ---------------------------------------------------------------------------
def _resample_to_reference(src_abs: Path, ref_abs: Path, matrix: np.ndarray, out_path: Path,
                           moving=None, ref=None) -> None:
    """Full-resolution resample of the source onto the reference grid (one-off, at the end)."""
    sitk = _sitk()
    if moving is None:
        moving = sitk.ReadImage(str(src_abs))
    if ref is None:
        ref = sitk.ReadImage(str(ref_abs))
    if ref.GetDimension() > 3:
        ref = ref[:, :, :, 0]
    is_label = _is_label_volume(src_abs.name)
    tx = ras_matrix_to_itk_transform(matrix)
    if is_label:
        out = sitk.Resample(moving, ref, tx, sitk.sitkNearestNeighbor, 0.0, moving.GetPixelID())
    else:
        out = sitk.Resample(sitk.Cast(moving, sitk.sitkFloat32), ref, tx, sitk.sitkLinear, 0.0,
                            sitk.sitkFloat32)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = out_path.with_name(out_path.name.replace('.nii.gz', '.part.nii.gz'))
    sitk.WriteImage(out, str(tmp))
    tmp.replace(out_path)


def _configure_metric(reg, metric: str) -> None:
    sitk = _sitk()
    if metric == 'mi':
        reg.SetMetricAsMattesMutualInformation(32)
    elif metric == 'ncc':
        reg.SetMetricAsANTSNeighborhoodCorrelation(2)
    else:
        reg.SetMetricAsMeanSquares()
    reg.SetMetricSamplingStrategy(reg.RANDOM)
    reg.SetInterpolator(sitk.sitkLinear)


def run_live_registration(job: LiveJob, plan: LivePlan) -> None:
    """Run the registration synchronously, emitting events on ``job``. Never raises."""
    try:
        _run(job, plan)
    except Exception as exc:  # noqa: BLE001 - surfaced to the client as an error event
        job.emit({'type': 'error', 'detail': str(exc) or exc.__class__.__name__})


def _build_pyramid(fixed, moving, shrinks):
    """Per-level ``(fixed_l, moving_l, mask_l)`` working images, one entry per shrink factor.

    Both volumes are downsampled once to the finest level (box-average ``BinShrink``), then each
    coarser level is derived from the next finer one, so no level touches full resolution more
    than once. The moving image is only shrunk down to the level's fixed spacing (never upsampled).
    Smoothing sigma is ``shrink / 2`` reference voxels (0 at 1x). The mask restricts the metric
    to the reference foreground (the reference is the skull-stripped preprocessed T1).
    """
    sitk = _sitk()
    arr = sitk.GetArrayViewFromImage(fixed)
    pos = arr[arr > 0]
    if pos.size:
        sample = pos if pos.size <= 1_000_000 else pos[:: pos.size // 1_000_000 + 1]
        threshold = max(1e-6, 0.02 * float(np.percentile(sample, 99)))
    else:
        threshold = 1e-6
    ref_spacing = float(np.mean(fixed.GetSpacing()))

    cur_f, cur_m, cur_shrink = fixed, moving, 1
    built = {}
    for shrink in sorted(set(shrinks)):  # finest -> coarsest
        step = shrink // cur_shrink
        if step > 1:
            cur_f = sitk.BinShrink(cur_f, [step] * 3)
        cur_shrink = shrink
        target = float(np.mean(cur_f.GetSpacing()))
        factors = [max(1, int(target / sp + 1e-3)) for sp in cur_m.GetSpacing()]
        if max(factors) > 1:
            cur_m = sitk.BinShrink(cur_m, factors)
        mask = sitk.Cast(cur_f > threshold, sitk.sitkUInt8)
        sigma = (shrink / 2.0) * ref_spacing if shrink > 1 else 0.0
        # the recursive Gaussian needs >= 4 voxels per axis; tiny coarse volumes go unsmoothed
        f_l = sitk.SmoothingRecursiveGaussian(cur_f, sigma) if sigma > 0 and min(cur_f.GetSize()) >= 4 else cur_f
        m_l = sitk.SmoothingRecursiveGaussian(cur_m, sigma) if sigma > 0 and min(cur_m.GetSize()) >= 4 else cur_m
        n_mask = int(sitk.GetArrayViewFromImage(mask).sum())
        built[shrink] = (f_l, m_l, mask if n_mask >= MASK_MIN_VOXELS else None, n_mask)
    return [built[s] for s in shrinks]


def _run(job: LiveJob, plan: LivePlan) -> None:
    sitk = _sitk()
    sitk.ProcessObject.SetGlobalDefaultNumberOfThreads(max(1, (os.cpu_count() or 2) - 1))
    shrinks = tuple(plan.levels)

    job.emit({'type': 'stage', 'stage': 'init'})
    ref_full = sitk.ReadImage(str(plan.ref_abs))
    if ref_full.GetDimension() > 3:
        ref_full = ref_full[:, :, :, 0]
    moving_full = sitk.ReadImage(str(plan.src_abs))
    fixed0 = sitk.Cast(ref_full, sitk.sitkFloat32)
    moving0 = sitk.Cast(moving_full, sitk.sitkFloat32)
    pyramid = _build_pyramid(fixed0, moving0, shrinks)
    base_tx = sitk.Euler3DTransform() if plan.transform == 'rigid' else sitk.AffineTransform(3)
    tx = sitk.CenteredTransformInitializer(
        pyramid[-1][0], pyramid[-1][1], base_tx, sitk.CenteredTransformInitializerFilter.GEOMETRY)
    del fixed0, moving0
    levels = len(shrinks)
    min_interval = 1.0 / MAX_EVENTS_PER_SEC
    last_metric = float('nan')

    for k, (shrink, (fixed_l, moving_l, mask_l, n_mask)) in enumerate(zip(shrinks, pyramid)):
        if job.cancel_event.is_set():
            job.emit({'type': 'cancelled'})
            return
        job.emit({'type': 'level', 'level': k, 'levels': levels, 'shrink': shrink})
        if min(fixed_l.GetSize() + moving_l.GetSize()) < 4:
            continue  # ITK's metric needs >= 4 voxels per axis; volume too small for this level

        reg = sitk.ImageRegistrationMethod()
        domain = n_mask if mask_l is not None else int(np.prod(fixed_l.GetSize()))
        _configure_metric(reg, plan.metric)
        reg.SetMetricSamplingPercentage(min(1.0, SAMPLING_BUDGET / max(1, domain)), 42)
        if mask_l is not None:
            reg.SetMetricFixedMask(mask_l)
        reg.SetShrinkFactorsPerLevel([1])
        reg.SetSmoothingSigmasPerLevel([0])
        reg.SetOptimizerAsRegularStepGradientDescent(
            learningRate=LEARNING_RATE, minStep=MIN_STEP, numberOfIterations=MAX_ITERATIONS,
            relaxationFactor=0.5)
        reg.SetOptimizerScalesFromPhysicalShift()
        reg.SetInitialTransform(tx, inPlace=True)

        state: Dict[str, Any] = {'last_emit': 0.0, 'pending': None, 'history': [], 'position': None}

        def build_event(it, metric_value, position):
            probe = sitk.Transform(tx)
            probe.SetParameters(position)
            return {'type': 'iter', 'level': k, 'iteration': it, 'metric': metric_value,
                    'matrix': _flat(itk_transform_to_ras_matrix(probe))}

        def on_iteration(reg=reg, k=k, state=state):
            if job.cancel_event.is_set():
                reg.StopRegistration()
                return
            it = reg.GetOptimizerIteration()
            value = float(reg.GetMetricValue())
            position = tuple(reg.GetOptimizerPosition())
            if not math.isfinite(value):
                return
            state['position'] = position
            hist = state['history']
            hist.append(value)
            now = time.monotonic()
            if now - state['last_emit'] >= min_interval:
                job.emit(build_event(it, value, position))
                state['last_emit'] = now
                state['pending'] = None
            else:
                state['pending'] = (it, value, position)
            if len(hist) > PLATEAU_WINDOW:
                before = min(hist[:-PLATEAU_WINDOW])
                recent = min(hist[-PLATEAU_WINDOW:])
                if before - recent < PLATEAU_MIN_VALUE:
                    reg.StopRegistration()

        reg.AddCommand(sitk.sitkIterationEvent, on_iteration)
        reg.Execute(fixed_l, moving_l)

        if state['position'] is not None:
            tx.SetParameters(state['position'])
        if state['pending'] is not None:
            job.emit(build_event(*state['pending']))
        if state['history']:
            last_metric = state['history'][-1]

    if job.cancel_event.is_set():
        job.emit({'type': 'cancelled'})
        return

    matrix = itk_transform_to_ras_matrix(tx)
    _resample_to_reference(plan.src_abs, plan.ref_abs, matrix, plan.out_path,
                           moving=moving_full, ref=ref_full)
    _register_session_temp(plan.session_id, str(plan.out_path))
    try:
        plan.cache_file.parent.mkdir(parents=True, exist_ok=True)
        plan.cache_file.write_text(json.dumps({'matrix': _flat(matrix), 'metric': last_metric}))
    except OSError:
        pass
    job.emit({'type': 'done', 'display_path': str(plan.out_path.relative_to(plan.root)),
              'metric': last_metric if math.isfinite(last_metric) else 0.0,
              'matrix': _flat(matrix)})


def start_live_registration(sp: SubjectPaths, root: Path, source_path: str, session_id: str,
                            reference_path: Optional[str] = None, transform: str = 'affine',
                            metric: str = 'mi') -> Dict[str, Any]:
    plan = plan_live_registration(sp, root, source_path, session_id, reference_path, transform, metric)
    if isinstance(plan, dict):
        return plan
    _prune_jobs()
    key = (session_id, plan.cache_file.stem)
    job = LiveJob(key=key)
    job.thread = threading.Thread(target=run_live_registration, args=(job, plan),
                                  name=f'live-reg-{job.job_id[:8]}', daemon=True)
    with _JOBS_LOCK:
        for existing in _JOBS.values():
            # Never hand back a job that is being cancelled: its stream ends in ``cancelled``.
            if existing.key == key and not existing.finished and not existing.cancel_event.is_set():
                return {'job_id': existing.job_id, 'display_path': None}
        _JOBS[job.job_id] = job
    job.thread.start()
    return {'job_id': job.job_id, 'display_path': None}
