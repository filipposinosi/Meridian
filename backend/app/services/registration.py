"""Warp-to-MNI (display-space alignment) core logic.

Extracted verbatim from ``app/routes/main.py``. This is the shared logic
behind the ``/subjects/{id}/warp-to-mni`` route handler in
``app/routes/registration.py`` *and* two non-route helpers that remain in
``app/routes/main.py`` (``_resolve_layer_display_source`` and
``_layer_mesh_for_export``), which need the same alignment logic without
calling back into a route handler (that would create a forbidden
routes-to-routes import). Both call sides import ``_warp_to_mni_core``
straight from this module.

``_docker_mount`` also lives here (rather than in ``routes/registration.py``)
because it is shared by ``_warp_to_mni_core`` (this module) and the
``register-file`` route handler (``routes/registration.py``); routes may
import from services, so this is the only direction that keeps the
routes-never-import-each-other rule intact.
"""
from __future__ import annotations

import hashlib
import os
import re
import shutil
import subprocess
from pathlib import Path
from threading import Lock
from typing import Any, Dict, Optional

import nibabel as nib
from fastapi import HTTPException

from ..core import SubjectPaths, get_safe_thread_count
from ..utils import safe_join
from .nifti_tree import _nib_affine_key
from .tool_paths import TOOL_PATHS


def _docker_mount(*paths: Path) -> str:
    """Return the deepest common ancestor of paths suitable as a Docker -v mount."""
    try:
        return str(Path(os.path.commonpath([str(p.resolve()) for p in paths])))
    except ValueError:
        return '/'


# ---------------------------------------------------------------------------
# Per-(subject, space-pair) registration locks -- prevent duplicate concurrent
# ANTs runs for the same transform.
# ---------------------------------------------------------------------------
_register_file_locks: dict = {}
_register_file_locks_mutex = Lock()


# ---------------------------------------------------------------------------
# Session-scoped temp files (warped overlays) -- keyed by session_id
# ---------------------------------------------------------------------------
_SESSION_TEMPS: dict[str, list[str]] = {}   # session_id -> list of abs paths
_SESSION_TEMPS_LOCK = Lock()


def _register_session_temp(session_id: str, path: str):
    with _SESSION_TEMPS_LOCK:
        _SESSION_TEMPS.setdefault(session_id, []).append(path)


_LABEL_NAME_TOKENS = ('aseg', 'aparc', 'dseg', 'parcels', 'parcel', 'label', 'atlas', 'seg-')


# Binary masks (hand-drawn lesion, ROI, brain mask). "masked" / "inpainted" images are still anatomy, and so
# is anything with a BIDS image suffix: the token may come from the subject id (sub-tumor01_T1w).
# Mirrored by isMaskFileName in frontend/src/features/viewer/liveRegistration.ts.
_MASK_NAME_RE = re.compile(
    r'^(?!.*(?:inpaint|masked)).*(?:lesion|tumou?r|edema|necro|enhancing|(?<![a-z])(?:mask|roi)(?![a-z]))')
_IMAGE_SUFFIX_RE = re.compile(
    r'(?:^|[_-])(?:t1w?|t1c|t1ce|t1gd|t1n|t2w?|t2f|flair|pdw?|swi|dwi|adc|bold|asl|angio|ct|pet)\.(?:nii(?:\.gz)?|mgz)$')


def _is_label_volume(name: str) -> bool:
    """Heuristic: does this filename look like a parcellation/label volume (integer codes)?"""
    lower = name.lower()
    if any(tok in lower for tok in _LABEL_NAME_TOKENS):
        return True
    return not _IMAGE_SUFFIX_RE.search(lower) and bool(_MASK_NAME_RE.search(lower))


def _output_is_fresh(out_path: Path, src_path: Path) -> bool:
    """A cached warp output is reusable only if it is non-empty and not older than its source."""
    try:
        st = out_path.stat()
        return st.st_size > 0 and st.st_mtime >= src_path.stat().st_mtime
    except OSError:
        return False


def _run_ants_apply_atomic(cmd: list, out_path: Path, timeout: int = 120) -> None:
    """Run an ``antsApplyTransforms`` argv, writing to a ``.part`` sibling swapped in with ``os.replace``.

    A failed, timed-out or killed run never leaves a partial file at ``out_path`` (which would be
    served as a valid cached warp forever). ``cmd`` must carry ``-o <out_path>``.
    """
    name = out_path.name
    part = out_path.with_name((name[:-7] if name.endswith('.nii.gz') else out_path.stem) + '.part' + (name[-7:] if name.endswith('.nii.gz') else out_path.suffix))
    run_cmd = list(cmd)
    run_cmd[run_cmd.index('-o') + 1] = str(part)
    try:
        result = subprocess.run(run_cmd, capture_output=True, text=True, timeout=timeout)
        if result.returncode != 0 or not part.exists():
            raise HTTPException(status_code=500, detail=f'antsApplyTransforms failed: {result.stderr[-500:]}')
        os.replace(part, out_path)
    finally:
        part.unlink(missing_ok=True)


def _grid_hash(key) -> str:
    """Short stable id for a NIfTI grid (affine+shape), used to key cached transforms
    so any file sharing a source's grid reuses the same registration."""
    return hashlib.sha1(repr(key).encode()).hexdigest()[:10]


def _is_native_anat_file(src_abs: Path, sp: SubjectPaths) -> bool:
    """Return True if src_abs resides under the subject's native anat folder (sub-<id>/anat)."""
    try:
        # Python 3.9+: Path.is_relative_to
        if hasattr(src_abs, 'is_relative_to'):
            if src_abs.resolve().is_relative_to(sp.native_anat.resolve()):
                return True
            if src_abs.resolve().is_relative_to(sp.native_folder.resolve()):
                # Also treat any file directly under sub-<id> as native (covers edge cases)
                # but only if its path contains '/anat/'
                if '/anat/' in str(src_abs).replace(os.sep, '/'):
                    return True
        # Fallback string check
        src_str = str(src_abs).replace(os.sep, '/').lower()
        native_str = str(sp.native_anat).replace(os.sep, '/').lower()
        if src_str.startswith(native_str + '/'):
            return True
        # Generic pattern: /sub-<id>/anat/
        if f'/sub-{sp.subject_id.lower()}/anat/' in src_str:
            return True
    except Exception:
        pass
    return False


def _is_within(path: Path, base: Path) -> bool:
    """True when ``path`` lies under ``base`` (component-wise, so ``segmentations-old`` does not match)."""
    path, base = Path(path), Path(base)
    if path.is_relative_to(base):
        return True
    # the library root may sit behind a symlink (e.g. /Volumes, /private/var)
    return path.resolve().is_relative_to(base.resolve())


def _get_skull_stripped_cache_path(src_abs: Path, sp: SubjectPaths) -> Path:
    """Cache path for skull-stripped version of a native file."""
    cache_dir = sp.cache / 'skullstrip'
    cache_dir.mkdir(parents=True, exist_ok=True)
    base = src_abs.name
    for ext in ('.nii.gz', '.nii', '.mgz', '.mif'):
        if base.lower().endswith(ext):
            base = base[:-len(ext)]
            break
    h = hashlib.sha1(str(src_abs).encode()).hexdigest()[:8]
    return cache_dir / f'{base}_{h}_brain.nii.gz'


def _has_skullstrip_method() -> bool:
    """Return True if any skull-stripping backend is available (mri_synthstrip / docker / hd-bet)."""
    if 'FREESURFER_HOME' in os.environ and shutil.which('mri_synthstrip'):
        return True
    if shutil.which('docker'):
        return True
    try:
        environment = TOOL_PATHS.installed_environment('hd-bet')
        if environment is not None and (environment / 'bin' / 'python').exists():
            return True
    except Exception:
        pass
    return False


def _find_cached_skullstrip_fallback(src_abs: Path, sp: SubjectPaths, cache_path: Path) -> Optional[Path]:
    """Return a cached skull-stripped file if any exists (even stale).

    Checks the exact ``cache_path`` first, then falls back to any file in
    ``processed/cache/skullstrip`` matching the same base filename.  This lets
    the pipeline reuse prior results when no skull-strip tool is installed
    (e.g. stripped-down containers or air-gapped hosts).
    """
    try:
        if cache_path.exists():
            return cache_path
    except Exception:
        pass
    try:
        cache_dir = cache_path.parent
        base = src_abs.name
        for ext in ('.nii.gz', '.nii', '.mgz', '.mif'):
            if base.lower().endswith(ext):
                base = base[:-len(ext)]
                break
        if cache_dir.exists():
            candidates = list(cache_dir.glob(f"{base}_*_brain.nii.gz"))
            if not candidates:
                candidates = list(cache_dir.glob(f"{base}*brain*.nii.gz"))
            if candidates:
                candidates.sort(key=lambda p: p.stat().st_mtime, reverse=True)
                best = candidates[0]
                if best.exists():
                    return best
    except Exception:
        pass
    return None


def _find_native_t1w(sp: SubjectPaths) -> Optional[Path]:
    """Find the native T1w (or closest T1-like) file to use for skull-strip based registration of native label volumes."""
    for pat in [f'sub-{sp.subject_id}_T1w.nii.gz', f'sub-{sp.subject_id}_T1.nii.gz', f'sub-{sp.subject_id}_T1c.nii.gz']:
        p = sp.native_anat / pat
        if p.exists():
            return p
    # Any T1* in anat
    for p in sorted(sp.native_anat.glob('*.nii.gz')):
        if 't1' in p.name.lower():
            return p
    for p in sorted(sp.native_anat.glob('*.nii')):
        if 't1' in p.name.lower():
            return p
    # Fallback: any file in anat
    for p in sorted(sp.native_anat.glob('*.nii.gz')):
        return p
    for p in sorted(sp.native_anat.glob('*.nii')):
        return p
    return None


def _ensure_skull_stripped_generic(src_abs: Path, sp: SubjectPaths, cache_path: Path) -> Optional[Path]:
    """Skull-strip src_abs to cache_path using same logic as autotracking.ensure_skull_stripped_t1.

    Tries mri_synthstrip → docker synthstrip → hd-bet. Returns cache_path if successful, else None.
    Does not raise; caller should fall back to original file on failure.
    """
    # Only 3D volumes are candidates; skip 4D (DWI, fMRI)
    try:
        img: Any = nib.load(str(src_abs))
        if len(img.shape) > 3:
            return None
    except Exception:
        return None
    # Skip label volumes (integer segmentations) – stripping would destroy labels
    if _is_label_volume(src_abs.name):
        return None
    # Reuse cache if fresh
    try:
        if cache_path.exists() and cache_path.stat().st_mtime >= src_abs.stat().st_mtime:
            return cache_path
    except Exception:
        pass
    # If no skull-strip backend is available, reuse any cached file (even
    # stale) instead of failing outright.  This covers stripped-down
    # containers where docker/FreeSurfer/hd-bet are absent but a previous
    # run already produced a skull-stripped volume.
    if not _has_skullstrip_method():
        fallback = _find_cached_skullstrip_fallback(src_abs, sp, cache_path)
        if fallback is not None and fallback.exists():
            return fallback
        return None
    # Ensure parent exists
    try:
        cache_path.parent.mkdir(parents=True, exist_ok=True)
    except Exception:
        pass
    # 1) Native mri_synthstrip
    if 'FREESURFER_HOME' in os.environ and shutil.which('mri_synthstrip'):
        try:
            result = subprocess.run(['mri_synthstrip', '-i', str(src_abs), '-o', str(cache_path), '--no-csf'],
                                    capture_output=True, text=True, timeout=300)
            if result.returncode == 0 and cache_path.exists():
                return cache_path
        except Exception:
            pass
    # 2) Docker synthstrip
    if shutil.which('docker'):
        try:
            in_path = Path(src_abs).resolve()
            out_path = Path(cache_path).resolve()
            in_dir, out_dir = in_path.parent, out_path.parent
            in_name, out_name = in_path.name, out_path.name
            nvidia_visible = os.environ.get('NVIDIA_VISIBLE_DEVICES')
            use_gpu = bool(shutil.which('nvidia-smi') or (nvidia_visible and nvidia_visible.lower() not in ('', 'none', 'void', 'no', 'false')))
            image = 'freesurfer/synthstrip:1.8-gpu' if use_gpu else 'freesurfer/synthstrip:1.8'
            docker_cmd = ['docker', 'run', '--rm']
            if use_gpu:
                docker_cmd += ['--gpus', 'all']
            docker_cmd += ['-v', f'{in_dir}:/input:ro', '-v', f'{out_dir}:/output', image, '-i', f'/input/{in_name}', '-o', f'/output/{out_name}', '--no-csf']
            result = subprocess.run(docker_cmd, capture_output=True, text=True, timeout=300)
            if result.returncode == 0 and cache_path.exists():
                return cache_path
        except Exception:
            pass
    # 3) HD-BET fallback (uv venv)
    try:
        environment = TOOL_PATHS.installed_environment('hd-bet')
        hd_bet_python = environment / 'bin' / 'python' if environment else None
        if hd_bet_python is not None and hd_bet_python.exists():
            # hd-bet expects output without extension? It handles .nii.gz fine as in autotracking
            result = subprocess.run([str(hd_bet_python), '-m', 'hd_bet', '-i', str(src_abs), '-o', str(cache_path)],
                                    capture_output=True, text=True, timeout=300)
            if result.returncode == 0 and cache_path.exists():
                return cache_path
            # hd-bet sometimes creates <cache_path> without .gz handling; check alternative
            alt = Path(str(cache_path).replace('.nii.gz', '.nii.gz'))  # already
            if alt.exists():
                return alt
        else:
            # Try to ensure env (lazy) – may take time, but we can attempt pip install via uv
            # For viewer on-demand, we skip heavy install and just return None to fallback
            pass
    except Exception:
        pass
    # All backends failed — still try to salvage a stale cached file if present
    # (e.g. transient docker failure but an older skull-stripped volume exists)
    try:
        fallback = _find_cached_skullstrip_fallback(src_abs, sp, cache_path)
        if fallback is not None and fallback.exists():
            return fallback
    except Exception:
        pass
    return None


def _warp_to_mni_core(sp: SubjectPaths, root: Path, source_path: str, session_id: str) -> Dict[str, Any]:
    """Core of warp-to-mni: align a file onto the structural-preproc grid for display.

    See the warp-to-mni endpoint for the full description. Returns
    ``{'display_path': <rel_path>, 'is_temp': bool, 'source_space': str, 'registered': bool}``.
    """
    src_abs = safe_join(root, source_path)
    if not src_abs.exists():
        raise HTTPException(status_code=404, detail='Source file not found')

    qsiprep = sp.display_reference
    if not qsiprep or not qsiprep.exists():
        # Not preprocessed yet: nothing to align to, so the file is shown as it is.
        return {'display_path': source_path, 'is_temp': False, 'source_space': 'native', 'registered': False}

    name_lower = src_abs.name.lower()
    if 'preproc' in name_lower or 'acpc' in name_lower:
        return {'display_path': source_path, 'is_temp': False, 'source_space': 'mni', 'registered': False}

    src_key = _nib_affine_key(src_abs)
    if src_key is None:
        raise HTTPException(status_code=400, detail='Cannot read affine for this file')
    if src_key == _nib_affine_key(qsiprep):
        return {'display_path': source_path, 'is_temp': False, 'source_space': 'mni', 'registered': False}

    # Build a deterministic temp path inside processed/session_temps/<session_id>/
    safe_session = re.sub(r'[^a-zA-Z0-9_-]', '_', session_id)[:64]
    temp_dir = sp.processed / 'session_temps' / safe_session
    temp_dir.mkdir(parents=True, exist_ok=True)

    base = src_abs.name
    for ext in ('.nii.gz', '.nii', '.mgz'):
        if base.lower().endswith(ext):
            base = base[:-len(ext)]
            break
    out_name = f'{base}_mni_tmp.nii.gz'
    out_path = temp_dir / out_name

    _register_session_temp(session_id, str(out_path))

    if out_path.exists():
        if _output_is_fresh(out_path, src_abs):
            rel = str(out_path.relative_to(root))
            return {'display_path': rel, 'is_temp': True, 'source_space': 'other', 'registered': True}
        out_path.unlink(missing_ok=True)  # stale (source edited since) or empty: re-warp

    xform_root = sp.transformations
    xform_root.mkdir(parents=True, exist_ok=True)

    grid_label = f'grid-{_grid_hash(src_key)}_to_qsiprep'
    is_label_vol = _is_label_volume(src_abs.name)

    # ── Native anat skull-strip before registration ──────────────────────────
    # Files directly from sub-<id>/anat are raw with skull. Stripping before
    # affine registration to the skull-stripped qsiprep reference improves
    # alignment. Uses same tooling as autotracking.ensure_skull_stripped_t1
    # (mri_synthstrip → docker synthstrip → hd-bet). For anatomical volumes
    # we strip the file itself; for label volumes we derive the transform from
    # the skull-stripped T1w and apply it to the label (like segmentation path).
    is_native_anat = _is_native_anat_file(src_abs, sp)
    if is_native_anat:
        if is_label_vol:
            # Native label (e.g., lesion drawn in native space) – use stripped T1w's transform
            t1_candidate = _find_native_t1w(sp)
            if t1_candidate and t1_candidate.exists() and t1_candidate.resolve() != src_abs.resolve():
                # Prefer skull-stripped T1w, fall back to original T1w if stripping unavailable
                t1_cache = _get_skull_stripped_cache_path(t1_candidate, sp)
                stripped_t1 = _ensure_skull_stripped_generic(t1_candidate, sp, t1_cache)
                anat_for_reg = stripped_t1 if (stripped_t1 and stripped_t1.exists()) else t1_candidate
                xform_label = 'native_to_qsiprep'
                named_mat = xform_root / xform_label / 'output0GenericAffine.mat'
                # If transform exists, directly apply to label
                if named_mat.exists():
                    seg_lock_key = (sp.subject_id, xform_label)
                    with _register_file_locks_mutex:
                        if seg_lock_key not in _register_file_locks:
                            _register_file_locks[seg_lock_key] = Lock()
                    with _register_file_locks[seg_lock_key]:
                        if not out_path.exists():
                            cmd2 = [
                                'antsApplyTransforms', '-d', '3',
                                '-i', str(src_abs),
                                '-r', str(qsiprep),
                                '-o', str(out_path),
                                '-t', str(named_mat),
                                '-n', 'NearestNeighbor',
                            ]
                            _run_ants_apply_atomic(cmd2, out_path)
                    rel = str(out_path.relative_to(root))
                    return {'display_path': rel, 'is_temp': True, 'source_space': 'native', 'registered': True}
                # Transform missing – try to create it from anat_for_reg (stripped if available, else original)
                t1_lock_key = (sp.subject_id, xform_label)
                with _register_file_locks_mutex:
                    if t1_lock_key not in _register_file_locks:
                        _register_file_locks[t1_lock_key] = Lock()
                with _register_file_locks[t1_lock_key]:
                    if not named_mat.exists():
                        tdir = xform_root / xform_label
                        tdir.mkdir(parents=True, exist_ok=True)
                        out_prefix = str(tdir / 'output')
                        cmd = [
                            'antsRegistrationSyNQuick.sh', '-d', '3',
                            '-f', str(qsiprep), '-m', str(anat_for_reg),
                            '-t', 'a', '-o', out_prefix,
                            '-n', str(get_safe_thread_count()),
                        ]
                        result = subprocess.run(cmd, capture_output=True, text=True, timeout=300)
                        if result.returncode != 0 or not named_mat.exists():
                            # Fall through to normal grid-hash path on failure
                            pass
                        else:
                            # Transform now exists – apply to original label
                            if not out_path.exists():
                                cmd2 = [
                                    'antsApplyTransforms', '-d', '3',
                                    '-i', str(src_abs),
                                    '-r', str(qsiprep),
                                    '-o', str(out_path),
                                    '-t', str(named_mat),
                                    '-n', 'NearestNeighbor',
                                ]
                                _run_ants_apply_atomic(cmd2, out_path)
                            rel = str(out_path.relative_to(root))
                            return {'display_path': rel, 'is_temp': True, 'source_space': 'native', 'registered': True}
                    else:
                        # Another thread created it while we waited – apply to label
                        if not out_path.exists():
                            cmd2 = [
                                'antsApplyTransforms', '-d', '3',
                                '-i', str(src_abs),
                                '-r', str(qsiprep),
                                '-o', str(out_path),
                                '-t', str(named_mat),
                                '-n', 'NearestNeighbor',
                            ]
                            _run_ants_apply_atomic(cmd2, out_path)
                        rel = str(out_path.relative_to(root))
                        return {'display_path': rel, 'is_temp': True, 'source_space': 'native', 'registered': True}
        else:
            # Anatomical file from native anat – strip the file itself
            cache_path = _get_skull_stripped_cache_path(src_abs, sp)
            stripped = _ensure_skull_stripped_generic(src_abs, sp, cache_path)
            if stripped and stripped.exists():
                # Use stripped for registration and final output (preserve skull-stripped brain)
                src_abs = stripped
                # Recompute key/grid from stripped (same geometry, but safe)
                stripped_key = _nib_affine_key(src_abs)
                if stripped_key is not None:
                    src_key = stripped_key
                    grid_label = f'grid-{_grid_hash(src_key)}_to_qsiprep'

    # ── Segmentation-specific path ───────────────────────────────────────────
    # Segmentation files (SynthSeg in processed/segmentation or FreeSurfer aseg
    # in derivatives/) must not drive a registration — integer label maps produce
    # wrong transforms. Instead, find/compute the anatomical→qsiprep transform
    # from the source T1 and apply it with NearestNeighbor.
    src_str = str(src_abs)
    # If file in derivatives and aseg in name and no orig or native files, it's a SynthSeg aseg
    fs_mri = sp.freesurfer / f'sub-{sp.subject_id}' / 'mri'
    fs_ref: Path = fs_mri / 'orig.mgz'
    if not fs_ref.exists():
        fs_ref = fs_mri / 'native.mgz'
    _is_seg_fs = ('derivatives/' in src_str and 'aseg' in name_lower and fs_ref.exists())
    _is_seg_native = _is_within(src_abs, sp.segmentations) or ('derivatives/' in src_str and 'aseg' in name_lower and not fs_ref.exists())
    is_segmentation = _is_seg_native or _is_seg_fs

    if is_segmentation:
        if _is_seg_fs:
            seg_space = 'freesurfer'
            fs_mri = sp.freesurfer / f'sub-{sp.subject_id}' / 'mri'
            anat_ref: Path = fs_mri / 'orig.mgz'
            if not anat_ref.exists():
                anat_ref = fs_mri / 'native.mgz'
            xform_label = 'freesurfer_to_qsiprep'
        else:
            seg_space = 'native'
            orig_anat = sp.native_anat / f'sub-{sp.subject_id}_T1w.nii.gz'
            # Skull-strip native T1w before registration for better alignment to skull-stripped qsiprep
            if orig_anat.exists():
                cache = _get_skull_stripped_cache_path(orig_anat, sp)
                stripped = _ensure_skull_stripped_generic(orig_anat, sp, cache)
                anat_ref = stripped if (stripped and stripped.exists()) else orig_anat
            else:
                anat_ref = orig_anat
            xform_label = 'native_to_qsiprep'

        named_mat = xform_root / xform_label / 'output0GenericAffine.mat'

        if not anat_ref.exists():
            return {'display_path': source_path, 'is_temp': False, 'source_space': seg_space, 'registered': False}

        def ensure_seg_transform() -> Path:
            if named_mat.exists():
                return named_mat
            tdir = xform_root / xform_label
            tdir.mkdir(parents=True, exist_ok=True)
            out_prefix = str(tdir / 'output')
            cmd = [
                'antsRegistrationSyNQuick.sh', '-d', '3',
                '-f', str(qsiprep), '-m', str(anat_ref),
                '-t', 'a', '-o', out_prefix,
                '-n', str(get_safe_thread_count()),
            ]
            result = subprocess.run(cmd, capture_output=True, text=True, timeout=300)
            if result.returncode != 0 or not named_mat.exists():
                raise HTTPException(status_code=500, detail=f'ANTs registration failed: {result.stderr[-500:]}')
            return named_mat

        seg_lock_key = (sp.subject_id, xform_label)
        with _register_file_locks_mutex:
            if seg_lock_key not in _register_file_locks:
                _register_file_locks[seg_lock_key] = Lock()
        with _register_file_locks[seg_lock_key]:
            tfm = ensure_seg_transform()
            if not out_path.exists():
                cmd = [
                    'antsApplyTransforms', '-d', '3',
                    '-i', str(src_abs),
                    '-r', str(qsiprep),
                    '-o', str(out_path),
                    '-t', str(tfm),
                    '-n', 'NearestNeighbor',
                ]
                _run_ants_apply_atomic(cmd, out_path)

        rel = str(out_path.relative_to(root))
        return {'display_path': rel, 'is_temp': True, 'source_space': seg_space, 'registered': True}

    def find_existing_transform() -> Path | None:
        """Return the cached transform Path if it already exists, else None.
        Never runs any registration command."""
        tdir = xform_root / grid_label
        mat = tdir / 'output0GenericAffine.mat'
        return mat if mat.exists() else None

    # Label volumes must never drive a new registration — integer label maps
    # produce noisy/wrong registrations.  Only apply a pre-existing transform.
    # If no transform has been cached yet (structural not loaded first), return
    # the file in native space so the user can load the structural first.
    if is_label_vol:
        existing_tfm = find_existing_transform()
        if existing_tfm is None:
            return {'display_path': source_path, 'is_temp': False, 'source_space': 'native', 'registered': False}
    else:
        existing_tfm = None

    def ensure_transform() -> Path:
        tdir = xform_root / grid_label
        mat = tdir / 'output0GenericAffine.mat'
        if mat.exists():
            return mat
        tdir.mkdir(parents=True, exist_ok=True)
        out_prefix = str(tdir / 'output')
        cmd = [
            'antsRegistrationSyNQuick.sh', '-d', '3',
            '-f', str(qsiprep), '-m', str(src_abs),
            '-t', 'a', '-o', out_prefix,
            '-n', str(get_safe_thread_count()),
        ]
        result = subprocess.run(cmd, capture_output=True, text=True, timeout=300)
        if result.returncode != 0 or not mat.exists():
            raise HTTPException(status_code=500, detail=f'ANTs registration failed: {result.stderr[-500:]}')
        return mat

    lock_key = (sp.subject_id, grid_label)
    with _register_file_locks_mutex:
        if lock_key not in _register_file_locks:
            _register_file_locks[lock_key] = Lock()
    with _register_file_locks[lock_key]:
        tfm = existing_tfm if existing_tfm is not None else ensure_transform()
        if not out_path.exists():
            interp = ['-n', 'NearestNeighbor'] if is_label_vol else []
            # 4D series (raw DWI, fMRI, ...) need '-e 3' so the 3D affine is applied per-volume
            loaded_img: Any = nib.load(str(src_abs))
            img_type = ['-e', '3'] if len(loaded_img.shape) > 3 else []
            cmd = [
                'antsApplyTransforms', '-d', '3',
                *img_type,
                '-i', str(src_abs),
                '-r', str(qsiprep),
                '-o', str(out_path),
                '-t', str(tfm),
                *interp,
            ]
            _run_ants_apply_atomic(cmd, out_path)

    rel = str(out_path.relative_to(root))
    return {'display_path': rel, 'is_temp': True, 'source_space': 'other', 'registered': True}
