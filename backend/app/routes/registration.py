"""Space-registration and warp-to-display routes.

Extracted verbatim from ``app/routes/main.py``:
register-file (ANTs affine registration between anatomical
spaces), warp-to-mni (viewer display-space alignment), and cleanup of
session-scoped warp temp files.

The shared warp-to-mni core logic lives in ``..services.registration`` so
that non-handler code in ``main.py`` (``_resolve_layer_display_source`` and
``_layer_mesh_for_export``) can call it directly without importing this
route module (routes must never import from other routes).
"""
import asyncio
import json
import os
import re
import shutil
import subprocess
from pathlib import Path
from threading import Lock

from typing import Literal, Optional

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import StreamingResponse
import nibabel as nib
from pydantic import BaseModel

from ..core import SubjectPaths, get_safe_thread_count
from ..services.live_registration import TERMINAL_TYPES, cancel_job, get_job, start_live_registration
from ..services.nifti_tree import _build_ref_keys, _infer_space_nibabel
from ..services.registration import (
    _SESSION_TEMPS,
    _SESSION_TEMPS_LOCK,
    _is_label_volume,
    _output_is_fresh,
    _run_ants_apply_atomic,
    _register_file_locks,
    _register_file_locks_mutex,
    _warp_to_mni_core,
)
from ..utils import _safe_subject_root, safe_join

router = APIRouter()


class RegisterFileRequest(BaseModel):
    source_path: str
    target_space: str  # "mni" | "native" | "freesurfer"

@router.post('/subjects/{subject_id}/register-file')
def register_file_endpoint(subject_id: str, req: RegisterFileRequest):
    root = Path(_safe_subject_root(subject_id))
    sp = SubjectPaths(subject_id)

    src_abs = safe_join(root, req.source_path)
    if not src_abs.exists():
        raise HTTPException(status_code=404, detail='Source file not found')

    target = req.target_space.lower()
    if target not in ('mni', 'native', 'freesurfer'):
        raise HTTPException(status_code=400, detail='Invalid target space')

    refs: dict = {}
    qsiprep = sp.display_reference
    if qsiprep and qsiprep.exists():
        refs['mni'] = qsiprep
    native_ref = sp.native_anat / f'sub-{sp.subject_id}_T1w.nii.gz'
    if native_ref.exists():
        refs['native'] = native_ref
    fs_orig = sp.freesurfer / f'sub-{sp.subject_id}' / 'mri' / 'orig.mgz'
    if fs_orig.exists():
        refs['freesurfer'] = fs_orig
    elif (sp.freesurfer / f'sub-{sp.subject_id}' / 'mri' / 'native.mgz').exists():
        refs['freesurfer'] = sp.freesurfer / f'sub-{sp.subject_id}' / 'mri' / 'native.mgz'

    if target not in refs:
        raise HTTPException(status_code=400, detail=f'Target space "{target}" reference image not found')

    ref_keys_rfe = _build_ref_keys(sp)
    src_space = _infer_space_nibabel(src_abs, ref_keys_rfe)

    # Build output filename
    suffixes = ''.join(src_abs.suffixes[-2:]).lower()
    base = src_abs.name[:-7] if suffixes == '.nii.gz' else src_abs.stem
    out_name = f'{base}_space-{target}.nii.gz'
    out_path = src_abs.parent / out_name

    if src_space == target:
        if not _output_is_fresh(out_path, src_abs):
            part_copy = out_path.with_name(out_path.name[:-7] + '.part.nii.gz')
            try:
                if src_abs.name.lower().endswith('.nii.gz'):
                    shutil.copy2(str(src_abs), str(part_copy))
                else:
                    # .mgz / .nii: a raw copy renamed to .nii.gz would not be a gzip stream
                    nib.save(nib.load(str(src_abs)), str(part_copy))
                os.replace(part_copy, out_path)
            finally:
                part_copy.unlink(missing_ok=True)
        return {'output_path': str(out_path.relative_to(root))}

    if src_space == 'unknown':
        raise HTTPException(status_code=400, detail='Cannot infer source space; registration not possible')

    xform_root = sp.transformations
    xform_root.mkdir(parents=True, exist_ok=True)

    def ensure_transform(src_sp: str, dst_sp: str, moving: Path, fixed: Path):
        label_fwd = f'{src_sp}_to_{dst_sp}'.replace('mni', 'qsiprep')
        label_rev = f'{dst_sp}_to_{src_sp}'.replace('mni', 'qsiprep')
        tdir = xform_root / label_fwd
        mat_fwd = xform_root / label_fwd / 'output0GenericAffine.mat'
        mat_rev = xform_root / label_rev / 'output0GenericAffine.mat'
        if mat_fwd.exists():
            return (mat_fwd, False)
        if mat_rev.exists():
            return (mat_rev, True)
        tdir.mkdir(parents=True, exist_ok=True)
        out_prefix = str(tdir / 'output')
        cmd = [
            'antsRegistrationSyNQuick.sh', '-d', '3',
            '-f', str(fixed), '-m', str(moving),
            '-t', 'a', '-o', out_prefix,
            '-n', str(get_safe_thread_count()),
        ]
        result = subprocess.run(cmd, capture_output=True, text=True, timeout=300)
        if result.returncode != 0 or not mat_fwd.exists():
            raise HTTPException(status_code=500, detail=f'ANTs registration failed: {result.stderr[-500:]}')
        return (mat_fwd, False)

    lock_key = (subject_id, src_space, target)
    with _register_file_locks_mutex:
        if lock_key not in _register_file_locks:
            _register_file_locks[lock_key] = Lock()
    pair_lock = _register_file_locks[lock_key]
    with pair_lock:
        tfm, is_inverse = ensure_transform(src_space, target, refs[src_space], refs[target])

        if not _output_is_fresh(out_path, src_abs):
            out_path.unlink(missing_ok=True)  # stale (source edited) or empty leftover
            # Label/mask volumes hold integer codes: linear interpolation would invent fractional ids.
            is_label = _is_label_volume(src_abs.name)
            tfm_arg = f'[{tfm},1]' if is_inverse else str(tfm)
            interp = ['-n', 'NearestNeighbor'] if is_label else []
            cmd = [
                'antsApplyTransforms', '-d', '3',
                '-i', str(src_abs),
                '-r', str(refs[target]),
                '-o', str(out_path),
                '-t', tfm_arg,
                *interp,
            ]
            _run_ants_apply_atomic(cmd, out_path)

    return {'output_path': str(out_path.relative_to(root))}


class WarpToMniRequest(BaseModel):
    source_path: str   # relative to subject root
    session_id: str    # browser-generated UUID identifying this viewer session


@router.post('/subjects/{subject_id}/warp-to-mni')
def warp_to_mni(subject_id: str, req: WarpToMniRequest):
    """Warp a file onto the structural-preproc ("mni"/ACPC/qsiprep) grid for display.

    A file is considered already aligned (no warp needed) when its name marks
    it as preproc/ACPC output, or its affine+shape grid matches the structural
    preproc reference directly. Otherwise it's registered (affine-only, ANTs) onto that reference and written to a session-scoped
    temp file. Cached transforms in processed/transformations/ are keyed by the
    source grid and reused across files that share it. Parcellation/label
    volumes (aseg, aparc, dseg, atlas, ...) are resampled with nearest-neighbor
    interpolation so label values stay intact.
    """
    sp = SubjectPaths(subject_id)
    root = Path(_safe_subject_root(subject_id))
    return _warp_to_mni_core(sp, root, req.source_path, req.session_id)


class LiveRegistrationRequest(BaseModel):
    source_path: str   # relative to subject root
    session_id: str
    reference_path: Optional[str] = None   # null -> structural preproc (same as warp-to-mni)
    transform: Literal['rigid', 'affine'] = 'affine'
    metric: Literal['mi', 'ncc', 'ssd'] = 'mi'


@router.post('/subjects/{subject_id}/live-registration')
def live_registration(subject_id: str, req: LiveRegistrationRequest):
    """Start a streamed intensity registration (or hit the fast path).

    Responds ``{job_id: null, display_path, registered, matrix}`` when no work is needed
    (already on the reference grid -> ``matrix: null``, or cached -> the cached RAS
    moving->reference matrix), else ``{job_id, display_path: null}``
    and progress is streamed from ``.../live-registration/{job_id}/events``.
    """
    sp = SubjectPaths(subject_id)
    root = Path(_safe_subject_root(subject_id))
    return start_live_registration(sp, root, req.source_path, req.session_id,
                                   req.reference_path, req.transform, req.metric)


@router.get('/subjects/{subject_id}/live-registration/{job_id}/events')
async def live_registration_events(subject_id: str, job_id: str, request: Request):
    _safe_subject_root(subject_id)  # validates
    job = get_job(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail='Unknown job')

    async def event_generator():
        index = 0
        while True:
            if await request.is_disconnected():
                break
            events = job.snapshot(index)
            index += len(events)
            for ev in events:
                yield f"data: {json.dumps(ev)}\n\n"
            if any(ev.get('type') in TERMINAL_TYPES for ev in events):
                break
            await asyncio.sleep(0.03)

    return StreamingResponse(event_generator(), media_type='text/event-stream',
                             headers={'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no'})


@router.post('/subjects/{subject_id}/live-registration/{job_id}/cancel')
def live_registration_cancel(subject_id: str, job_id: str):
    _safe_subject_root(subject_id)  # validates
    if not cancel_job(job_id):
        raise HTTPException(status_code=404, detail='Unknown job')
    return {'ok': True}


@router.delete('/subjects/{subject_id}/cleanup-session-temps')
def cleanup_session_temps(subject_id: str, session_id: str):
    """Delete all temp files created for this viewer session."""
    safe_session = re.sub(r'[^a-zA-Z0-9_-]', '_', session_id)[:64]
    if not safe_session:
        raise HTTPException(status_code=400, detail='session_id is required')
    sp = SubjectPaths(subject_id)
    temp_dir = sp.processed / 'session_temps' / safe_session
    deleted = 0
    if temp_dir.exists():
        try:
            shutil.rmtree(str(temp_dir))
            deleted += 1
        except Exception:
            pass
    with _SESSION_TEMPS_LOCK:
        _SESSION_TEMPS.pop(session_id, None)
    return {'deleted_dirs': deleted}
