"""Scene export routes.

Extracted verbatim from ``app/routes/main.py``: scene export of tracts
plus visible layers/networks (as surface meshes, NIfTI volumes, or DICOM
series) plus the background-job endpoints that drive live progress in
FloatingRunStatus (create/get/download/cancel).

The mesh engine lives in ``app/services/mesh.py``, the tract-conversion
engine in ``app/services/tract_export.py``, and MNI alignment in
``app/services/registration.py``; only the names used by this cluster are
imported here. Imports come only from ``..core``, ``..utils``, and
``..services.*`` so that no route module ever imports from another route
module (routes must never import from other routes).
"""
import os
import shutil
import subprocess
import time
import uuid
from pathlib import Path
from threading import RLock
from typing import Any, Dict, List, Optional, cast

from fastapi import APIRouter, BackgroundTasks, HTTPException
from fastapi.responses import FileResponse
import nibabel as nib
import numpy as np
from pydantic import BaseModel

from ..core import SubjectPaths
from ..services.mesh import (
    _build_skin_mesh,
    _convert_mesh_file,
    _MESH_FORMAT_EXT,
    _run_nii2mesh_obj,
    is_float_map,
)
from ..services.registration import _is_label_volume, _warp_to_mni_core
from ..services.tract_export import (
    _batch_convert_to_dicom,
    _convert_tracts_core,
    _export_reference,
    _run_dicom_batch,
    _ensure_network_mask_nifti_for_volume,
    _network_mesh_for_export,
    _resolve_structural_for_conversion,
)
from ..utils import _safe_subject_root, safe_join, sanitize_name

router = APIRouter()


# -------------------------------------------------------------
# Scene export: tracts + visible layers/networks as surface meshes
# (nii2mesh pipeline, identical to the in-viewer mesh representation)
# -------------------------------------------------------------

class SceneMeshItem(BaseModel):
    kind: str  # 'layer' | 'network'
    path: str  # layer relPath, or atlas dseg relPath for networks
    name: str = ''
    network_type: Optional[str] = None  # '7networks' | '17networks'
    network_name: Optional[str] = None
    labels: Optional[List[int]] = None  # selected parcellation labels (nifti mode splits these out)


class SceneExportRequest(BaseModel):
    subject_id: str
    session_id: str = 'export'
    tract_paths: List[str] = []
    formats: List[str] = []          # tract formats: tck/trk/vtk/nii/dicom
    mesh_format: str = 'stl'         # obj | stl | ply | gltf
    meshes: List[SceneMeshItem] = []
    volume_mode: str = 'mesh'        # 'mesh' | 'nifti' | 'dicom' — how layers/networks are exported


def _find_skin_t1_for_subject(sp: SubjectPaths) -> Optional[Path]:
    """Mimics frontend findSkinT1: original (not skull-stripped) preprocessed T1w."""
    candidates: list[Path] = []
    for p in sp.main_folder.rglob('*.nii.gz'):
        # only consider processed/preproc T1s like frontend
        low = p.name.lower()
        if 't1w' not in low and 't1_' not in low:
            continue
        if 'preproc' not in low and 'processed' not in str(p).lower():
            continue
        if any(tok in low for tok in ('brain', 'strip', 'mask', 'seg')):
            continue
        candidates.append(p)
    for p in sp.main_folder.rglob('*.nii'):
        low = p.name.lower()
        if 't1w' not in low and 't1_' not in low:
            continue
        if 'preproc' not in low and 'processed' not in str(p).lower():
            continue
        if any(tok in low for tok in ('brain', 'strip', 'mask', 'seg')):
            continue
        candidates.append(p)
    if not candidates:
        return None
    # Prefer non-cache paths
    candidates.sort(key=lambda p: (('cache' in str(p)), p.stat().st_mtime if p.exists() else 0))
    return candidates[0]


def _resolve_aligned_nifti(subject_id: str, session_id: Optional[str], rel_path: str, src: Path) -> Path:
    """Return the common-space warped copy of `src` when available, else fall back to `src`.

    Skips warping for volumes already in a common/processed space (`processed/`,
    `preproc`, `acpc`) and falls back gracefully to `src` when no reference
    volume exists or registration fails, matching viewer display behavior.
    """
    name_lower = Path(rel_path).name.lower()
    norm = rel_path.replace('\\', '/').lower()
    already_aligned = (
        norm.startswith('processed/') or '/processed/' in norm
        or 'preproc' in name_lower or 'acpc' in name_lower
    )
    if already_aligned:
        return src
    root = Path(_safe_subject_root(subject_id))
    try:
        info = _warp_to_mni_core(SubjectPaths(subject_id), root, rel_path, session_id or 'export')
        display_rel = info.get('display_path')
        if display_rel:
            try:
                cand = safe_join(root, display_rel)
            except HTTPException:
                return src
            if cand.is_file():
                return cand
    except Exception:
        pass
    return src


def _layer_mesh_for_export(sp: SubjectPaths, subject_id: str, session_id: str,
                           rel_path: str, work_dir: Path,
                           labels: Optional[List[int]] = None) -> tuple[Optional[Path], str]:
    """OBJ mesh for a displayed layer. Reuses the on-disk cache when fresh;
    otherwise runs the nii2mesh pipeline into work_dir only (nothing is
    persisted to the subject's cache)."""
    # Virtual skin layer — not a file on disk, generate/reuse cached skin mesh
    if rel_path == 'generated/skin/outer_skin' or rel_path.startswith('generated/skin/'):
        skin_cache_dir = sp.cache / 'skin'
        # Reuse freshest cached skin mesh if available
        if skin_cache_dir.exists():
            cands = sorted(skin_cache_dir.glob('*_outer_skin.ply'), key=lambda p: p.stat().st_mtime, reverse=True)
            if cands and cands[0].exists():
                # Check freshness against T1 source if possible
                src = _find_skin_t1_for_subject(sp)
                try:
                    if src and cands[0].stat().st_mtime >= src.stat().st_mtime:
                        return cands[0], ''
                    elif not src:
                        return cands[0], ''
                except OSError:
                    return cands[0], ''
        # No cache — generate skin on demand via the same SimpleITK pipeline
        # Locate a T1 source
        src = _find_skin_t1_for_subject(sp)
        if not src or not src.exists():
            return None, 'No original (non skull-stripped) T1w found to generate skin'
        # Reuse the skin-mesh service core directly (rather than the skin_mesh
        # route handler, which now lives in routes/mesh_viewer.py and cannot
        # be imported here without creating a routes-to-routes import) with
        # sp/root constructed exactly as the handler itself constructs them.
        # For export we want the mesh in work_dir without polluting cache if not cached;
        # simplest: trigger generation into its cache then return that file
        try:
            # Call the service core directly — it will populate the cache.
            # NOTE: `root` is bound below (line ~target check), and `src` is
            # already the T1 source above, so use distinct `_skin_*` locals.
            _skin_rel = str(src.relative_to(sp.main_folder))
            _skin_root = Path(_safe_subject_root(subject_id))
            _build_skin_mesh(sp, _skin_root, _skin_rel)
            # _build_skin_mesh ensures the cache; the file is now cached
            cands = sorted(skin_cache_dir.glob('*_outer_skin.ply'), key=lambda p: p.stat().st_mtime, reverse=True)
            if cands:
                return cands[0], ''
        except HTTPException as e:
            return None, f'Skin generation failed: {e.detail}'
        except Exception as e:
            return None, f'Skin generation failed: {e}'
        return None, 'Skin generation produced no output'

    root = sp.main_folder
    try:
        target = str(safe_join(root, rel_path))
    except HTTPException:
        return None, 'Invalid path'
    low = target.lower()
    # Case-insensitive NIfTI/mgz check; include common freesurfer variants like .mgh
    if not any(low.endswith(ext) for ext in ('.nii', '.nii.gz', '.mgz', '.mgh')):
        # If it's already a surface mesh, return it directly for export (no nii2mesh)
        if any(low.endswith(ext) for ext in ('.stl', '.obj', '.ply', '.gltf', '.glb', '.vtk', '.mz3', '.gii')):
            if os.path.isfile(target):
                return Path(target), ''
        return None, f"File type not allowed ({Path(target).suffix or Path(target).name[-12:]})"
    if not os.path.isfile(target):
        return None, 'File not found'

    # Resolve the display-space copy like the viewer does; fall back to the
    # untouched source when no MNI reference exists or alignment fails.
    target = str(_resolve_aligned_nifti(subject_id, session_id, rel_path, Path(target)))

    original_name = os.path.basename(target)
    if original_name.endswith('.nii.gz'):
        base_name = original_name[:-7]
    elif original_name.endswith('.nii'):
        base_name = original_name[:-4]
    elif original_name.endswith('.mgz'):
        base_name = original_name[:-4]
    else:
        base_name = original_name

    binarise = bool(labels)
    if not binarise and _is_label_volume(original_name) and not is_float_map(target):
        # A whole parcellation needs the same treatment as a selection of its labels.
        try:
            binarise = np.unique(np.asanyarray(cast(Any, nib.load(target)).dataobj)).size > 2
        except Exception as e:
            return None, f'Could not read volume: {e}'

    if binarise:
        try:
            img: Any = nib.load(target)
            data = np.asanyarray(img.dataobj)
            sel = np.isin(data, labels) if labels else data > 0
            if not sel.any():
                return None, 'Selected labels produced an empty volume'
            # Binary on purpose: nii2mesh picks its threshold from the intensities, so raw label
            # values would let a high id (Right-Hippocampus 53) erase a low one (Left 17).
            masked = sel.astype(np.uint8)
            masked_path = work_dir / f'{base_name}_labels.nii.gz'
            nib.save(nib.Nifti1Image(masked, img.affine), str(masked_path))
            target = str(masked_path)
        except Exception as e:
            return None, f'Label filter failed: {e}'
    else:
        # Fresh cache check (same naming as /nifti-mesh)
        cache_dir = sp.cache / 'mesh'
        cache_path = cache_dir / f'{base_name}.obj'
        if cache_path.exists():
            try:
                if os.path.getmtime(cache_path) >= os.path.getmtime(target):
                    return cache_path, ''
            except OSError:
                pass

    obj, err = _run_nii2mesh_obj(Path(target), work_dir)
    return obj, err


def _resolve_layer_volume_source(sp: SubjectPaths, subject_id: str, rel_path: str) -> tuple[Optional[Path], str]:
    """Resolve a layer volume to an on-disk NIfTI/MGZ file for volume export.
    Returns (path, error). For the virtual skin layer, returns the cached head mask if available.
    For NIfTI layers, returns the original file. MGZ files are returned as-is (caller may convert).
    """
    if rel_path == 'generated/skin/outer_skin' or rel_path.startswith('generated/skin/'):
        skin_cache_dir = sp.cache / 'skin'
        if skin_cache_dir.exists():
            cands = sorted(skin_cache_dir.glob('*_head_outer_mask.nii.gz'), key=lambda p: p.stat().st_mtime, reverse=True)
            if cands:
                return cands[0], ''
        # No cached mask — cannot export skin as volume without a generated mask (too heavy to build inline)
        return None, 'Skin volume not available — generate the skin mesh first or ensure a non skull-stripped T1w exists'
    root = sp.main_folder
    try:
        target = safe_join(root, rel_path)
    except HTTPException:
        return None, 'Invalid path'
    low = target.name.lower()
    if not any(low.endswith(ext) for ext in ('.nii', '.nii.gz', '.mgz', '.mgh')):
        return None, f"File type not allowed for volume export ({target.suffix})"
    if not target.is_file():
        return None, 'File not found'
    return target, ''


def _resolve_layer_display_source(sp: SubjectPaths, subject_id: str, rel_path: str, session_id: str) -> tuple[Optional[Path], str]:
    """Resolve a layer volume exactly as displayed in the viewer.

    Files the viewer would align (anything outside processed/ without a
    preproc/ACPC name) are returned via their cached warp-to-mni copy on the
    preprocessed reference grid; everything else is returned untouched. No
    flipping or extra reorientation is ever applied — that remains exclusive
    to the 3D-object (mesh) export path.
    """
    src, err = _resolve_layer_volume_source(sp, subject_id, rel_path)
    if src is None:
        return None, err
    return _resolve_aligned_nifti(subject_id, session_id, rel_path, src), ''


def _selected_label_ids(item: SceneMeshItem) -> List[int]:
    """Sanitized list of selected parcellation label ids for an export item."""
    out: List[int] = []
    for v in (item.labels or []):
        try:
            iv = int(v)
        except (TypeError, ValueError):
            continue
        if iv > 0 and iv not in out:
            out.append(iv)
    return sorted(out)


def _write_label_split_outputs(src: Path, labels: List[int], sub_dir: Path, base: str) -> List[Path]:
    """Write the selected labels of a label volume: one merged file keeping the
    original label values plus one binary mask per label. Returns written paths."""
    img: Any = nib.load(str(src))
    data = np.asanyarray(img.dataobj)
    sel = np.zeros(data.shape, dtype=bool)
    for lv in labels:
        sel |= (data == lv)

    merged = np.zeros_like(data)
    merged[sel] = data[sel]
    merged_img = nib.Nifti1Image(merged, img.affine, img.header)
    merged_path = sub_dir / f'{base}_labels.nii.gz'
    nib.save(merged_img, str(merged_path))
    written = [merged_path]

    for lv in labels:
        mask = (data == lv).astype(np.uint8)
        if not mask.any():
            continue
        hdr = img.header.copy()
        hdr.set_data_dtype(np.uint8)
        mask_img = nib.Nifti1Image(mask, img.affine, hdr)
        mask_path = sub_dir / f'{base}_label-{lv}.nii.gz'
        nib.save(mask_img, str(mask_path))
        written.append(mask_path)
    return written


def _prepare_layer_nifti_for_dicom(src_path: Path, work_dir: Path, label: str) -> tuple[Optional[Path], str]:
    """Ensure a NIfTI file suitable for DICOM conversion. MGZ/MGH are converted via mrconvert/nibabel."""
    low = src_path.name.lower()
    if low.endswith('.nii.gz') or low.endswith('.nii'):
        return src_path, ''
    if low.endswith('.mgz') or low.endswith('.mgh'):
        out = work_dir / f'{sanitize_name(label)}.nii.gz'
        # Prefer mrconvert if available (handles mgz correctly)
        if shutil.which('mrconvert'):
            try:
                subprocess.run(['mrconvert', str(src_path), str(out), '-force'], check=True, capture_output=True, text=True, timeout=120)
                if out.exists():
                    return out, ''
            except Exception as e:
                return None, f'mrconvert mgz->nii.gz failed: {e}'
        try:
            img = nib.load(str(src_path))
            nib.save(img, str(out))
            return out, ''
        except Exception as e:
            return None, f'Failed to convert MGZ to NIfTI: {e}'
    return None, f'Unsupported volume type for DICOM conversion: {src_path.suffix}'


# ── Export-scene background jobs (for live progress in FloatingRunStatus) ──

_EXPORT_SCENE_JOBS: Dict[str, Any] = {}
_EXPORT_SCENE_LOCK = RLock()  # re-entered by the worker cancel checks


def _update_export_job(export_id: str, **patch: Any) -> None:
    with _EXPORT_SCENE_LOCK:
        job = _EXPORT_SCENE_JOBS.get(export_id)
        if job is None:
            return
        job.update(patch)
        # keep logs bounded
        if 'logs' in patch and isinstance(job.get('logs'), list) and len(job['logs']) > 600:
            job['logs'] = job['logs'][-600:]


def _export_scene_worker(export_id: str, subject_id: str, req_payload: dict) -> None:
    """Run the export; any failure marks the job as error and temp dirs are always removed."""
    temp_dirs: List[Path] = []
    try:
        _export_scene_worker_impl(export_id, subject_id, req_payload, temp_dirs)
    except BaseException as exc:  # noqa: BLE001 - a background thread must never leave the job "running"
        with _EXPORT_SCENE_LOCK:
            current = _EXPORT_SCENE_JOBS.get(export_id, {}).get('status')
            if current not in ('completed', 'error', 'cancelled'):
                _update_export_job(
                    export_id, status='error', error=str(exc), message=f'Export failed: {exc}',
                    logs=list(_EXPORT_SCENE_JOBS.get(export_id, {}).get('logs', [])) + [f'export: failed: {exc}'],
                )
    finally:
        for d in temp_dirs:
            shutil.rmtree(d, ignore_errors=True)


def _export_scene_worker_impl(export_id: str, subject_id: str, req_payload: dict, temp_dirs: List[Path]) -> None:
    import uuid as _uuid

    sp = SubjectPaths(subject_id)
    exports_dir = sp.exports
    try:
        exports_dir.mkdir(parents=True, exist_ok=True)
    except Exception:
        pass
    conversion_id = _uuid.uuid4().hex[:8]
    temp_path = exports_dir / f'tmp_{conversion_id}'
    temp_path.mkdir(parents=True, exist_ok=True)
    temp_dirs.append(temp_path)

    volume_mode = (req_payload.get('volume_mode') or 'mesh').lower()
    if volume_mode not in ('mesh', 'nifti', 'dicom'):
        volume_mode = 'mesh'
    mesh_format = (req_payload.get('mesh_format') or 'stl').lower()
    if volume_mode == 'mesh' and mesh_format not in _MESH_FORMAT_EXT:
        mesh_format = 'stl'
    tract_paths: List[str] = list(req_payload.get('tract_paths') or [])
    formats: List[str] = list(req_payload.get('formats') or [])
    raw_meshes: List[dict] = list(req_payload.get('meshes') or [])
    session_id: str = req_payload.get('session_id') or 'export'

    # normalise meshes into SceneMeshItem-like dicts
    meshes: List[SceneMeshItem] = []
    for m in raw_meshes:
        try:
            meshes.append(SceneMeshItem(**m))
        except Exception:
            continue

    total = len(tract_paths) + len(meshes)
    if total == 0:
        total = 1
    # initialise module_progress
    mod_progress: List[dict] = []
    for tp in tract_paths:
        mod_progress.append({'name': Path(tp).stem or tp, 'status': 'pending', 'progress': 0, 'started': None})
    for mesh in meshes:
        label = mesh.name or Path(mesh.path).stem or mesh.path
        mod_progress.append({'name': label, 'status': 'pending', 'progress': 0, 'started': None})

    mode_label = volume_mode.upper() if volume_mode != 'mesh' else mesh_format.upper()
    _update_export_job(export_id, status='running', message='Exporting scene…', total=total, done=0,
                       logs=[f'[00:00:00] export: starting — {len(tract_paths)} tract(s), {len(meshes)} surface(s) → {mode_label}'],
                       module_progress=[dict(x) for x in mod_progress])

    if volume_mode == 'mesh':
        report_lines: List[str] = [f'Meridian scene export — {subject_id}', f'mesh format: {mesh_format}', '']
    else:
        report_lines = [f'Meridian scene export — {subject_id}', f'volume mode: {volume_mode}', f'mesh format: {mesh_format} (unused)' if volume_mode != 'mesh' else '', '']

    now = time.time()

    def _mark_running(idx: int):
        mod_progress[idx]['status'] = 'running'
        mod_progress[idx]['started'] = now
        mod_progress[idx]['progress'] = 5
        _update_export_job(export_id, module_progress=[dict(x) for x in mod_progress])

    def _mark_done(idx: int, ok: bool, err: str = ''):
        mod_progress[idx]['status'] = 'completed' if ok else 'error'
        mod_progress[idx]['progress'] = 100
        if ok:
            mod_progress[idx]['elapsed'] = time.time() - (mod_progress[idx].get('started') or now)
        _update_export_job(export_id, module_progress=[dict(x) for x in mod_progress])

    # ── Tracts (one progress unit per tract) — reference always co-exported if any tract requested ──
    stem_registry: dict = {}
    if tract_paths:
        structural = _resolve_structural_for_conversion(sp)
        if not structural:
            msg = 'Cannot locate structural image required for tract conversions'
            _update_export_job(export_id, logs=_EXPORT_SCENE_JOBS[export_id]['logs'] + [f'[00:00:00] export: {msg}'])
            report_lines.append(f'tracts: skipped — {msg}')
        else:
            for i, tp in enumerate(tract_paths):
                with _EXPORT_SCENE_LOCK:
                    if _EXPORT_SCENE_JOBS.get(export_id, {}).get('cancel_requested'):
                        _update_export_job(export_id, status='cancelled', message='Cancelled')
                        try:
                            shutil.rmtree(temp_path)
                        except Exception:
                            pass
                        return
                _mark_running(i)
                try:
                    before = set(temp_path.rglob('*'))
                    # reuse core for single tract to get per-tract granularity
                    # One SeriesNumber per tract (Slicer names series "<n>: <desc>"); reference once, after the loop
                    _convert_tracts_core(temp_path, sp, subject_id, [tp], formats, structural=structural,
                                         stem_registry=stem_registry, include_reference=False, series_start=i + 1)
                    after = set(temp_path.rglob('*'))
                    n_new = len([p for p in after - before if p.is_file()])
                    _mark_done(i, True)
                    _update_export_job(export_id, done=_EXPORT_SCENE_JOBS[export_id].get('done', 0) + 1,
                                       logs=_EXPORT_SCENE_JOBS[export_id]['logs'] + [f'[00:00:00] export: tract {Path(tp).stem} → {n_new} file(s)'])
                    report_lines.append(f'[OK] tract/{Path(tp).stem}: {n_new} file(s)')
                except HTTPException as e:
                    _mark_done(i, False, str(e.detail))
                    _update_export_job(export_id, done=_EXPORT_SCENE_JOBS[export_id].get('done', 0) + 1,
                                       logs=_EXPORT_SCENE_JOBS[export_id]['logs'] + [f'[00:00:00] export: tract {Path(tp).stem} failed — {e.detail}'])
                    report_lines.append(f'[FAILED] tract/{Path(tp).stem}: {e.detail}')
                except Exception as e:
                    _mark_done(i, False, str(e))
                    _update_export_job(export_id, done=_EXPORT_SCENE_JOBS[export_id].get('done', 0) + 1,
                                       logs=_EXPORT_SCENE_JOBS[export_id]['logs'] + [f'[00:00:00] export: tract {Path(tp).stem} failed — {e}'])
                    report_lines.append(f'[FAILED] tract/{Path(tp).stem}: {e}')

            # Reference once, in every selected volume format (NIfTI and/or DICOM)
            try:
                ref_files, ref_job = _export_reference(temp_path, structural, formats)
                ref_files += _run_dicom_batch([ref_job] if ref_job else [], subject_id, temp_path,
                                              series_start=len(tract_paths) + 1)
                report_lines.append(f'[OK] reference: {len(ref_files)} file(s)')
            except Exception as e:
                report_lines.append(f'[FAILED] reference: {e}')

    # ── Surfaces / Volumes (layers + networks) ──
    if meshes:
        # Seed with tract stems so a layer never shares a SeriesDescription/folder name with a tract
        used_names: set = {k.lower() for k in stem_registry} | {'reference'}

        def _unique_name(base: str) -> str:
            safe = sanitize_name(base) or 'mesh'
            c, n = safe, 2
            while c.lower() in used_names:
                c = f'{safe}_{n}'; n += 1
            used_names.add(c.lower()); return c

        base_idx = len(tract_paths)
        if volume_mode == 'mesh':
            ext = _MESH_FORMAT_EXT.get(mesh_format, '.stl')
            for j, item in enumerate(meshes):
                idx = base_idx + j
                with _EXPORT_SCENE_LOCK:
                    if _EXPORT_SCENE_JOBS.get(export_id, {}).get('cancel_requested'):
                        _update_export_job(export_id, status='cancelled', message='Cancelled')
                        try:
                            shutil.rmtree(temp_path)
                        except Exception:
                            pass
                        return
                _mark_running(idx)
                kind = 'networks' if item.kind == 'network' else 'layers'
                label = item.name or Path(item.path).stem or item.path
                sub_dir = temp_path / kind
                sub_dir.mkdir(parents=True, exist_ok=True)
                out_path = sub_dir / (_unique_name(label) + ext)
                work_dir = temp_path / f'work_{kind}_{abs(hash(item.path + (item.network_name or "")))}'
                work_dir.mkdir(parents=True, exist_ok=True)
                try:
                    if item.kind == 'network':
                        obj, err = _network_mesh_for_export(sp, item.path, item.network_type or '', item.network_name or '', work_dir)
                    else:
                        obj, err = _layer_mesh_for_export(
                            sp, subject_id, session_id, item.path, work_dir,
                            labels=_selected_label_ids(item) or None)
                    if obj is None:
                        raise RuntimeError(err or 'No geometry')
                    _convert_mesh_file(obj, mesh_format, out_path)
                    _mark_done(idx, True)
                    sz = os.path.getsize(out_path) if out_path.exists() else 0
                    _update_export_job(export_id, done=_EXPORT_SCENE_JOBS[export_id].get('done', 0) + 1,
                                       logs=_EXPORT_SCENE_JOBS[export_id]['logs'] + [f'[00:00:00] export: {kind}/{out_path.name} ({sz} bytes)'])
                    report_lines.append(f'[OK] {kind}/{out_path.name} ({sz} bytes)')
                except Exception as e:
                    _mark_done(idx, False, str(e))
                    _update_export_job(export_id, done=_EXPORT_SCENE_JOBS[export_id].get('done', 0) + 1,
                                       logs=_EXPORT_SCENE_JOBS[export_id]['logs'] + [f'[00:00:00] export: {kind}/{label} failed — {e}'])
                    report_lines.append(f'[FAILED] {kind}/{label}: {e}')
                finally:
                    shutil.rmtree(work_dir, ignore_errors=True)

        elif volume_mode == 'nifti':
            for j, item in enumerate(meshes):
                idx = base_idx + j
                with _EXPORT_SCENE_LOCK:
                    if _EXPORT_SCENE_JOBS.get(export_id, {}).get('cancel_requested'):
                        _update_export_job(export_id, status='cancelled', message='Cancelled')
                        try:
                            shutil.rmtree(temp_path)
                        except Exception:
                            pass
                        return
                _mark_running(idx)
                kind = 'networks' if item.kind == 'network' else 'layers'
                label = item.name or Path(item.path).stem or item.path
                sub_dir = temp_path / kind
                sub_dir.mkdir(parents=True, exist_ok=True)
                try:
                    if item.kind == 'network':
                        work_dir = temp_path / f'work_{kind}_{abs(hash(item.path + (item.network_name or "")))}'
                        work_dir.mkdir(parents=True, exist_ok=True)
                        try:
                            mask_path, err = _ensure_network_mask_nifti_for_volume(
                                sp, item.path, item.network_type or '', item.network_name or '', work_dir)
                            if mask_path is None:
                                raise RuntimeError(err)
                            out_name = _unique_name(label) + '.nii.gz'
                            out_path = sub_dir / out_name
                            shutil.copy(str(mask_path), str(out_path))
                            _mark_done(idx, True)
                            sz = os.path.getsize(out_path) if out_path.exists() else 0
                            _update_export_job(export_id, done=_EXPORT_SCENE_JOBS[export_id].get('done', 0) + 1,
                                               logs=_EXPORT_SCENE_JOBS[export_id]['logs'] + [f'[00:00:00] export: {kind}/{out_path.name} ({sz} bytes)'])
                            report_lines.append(f'[OK] {kind}/{out_path.name} ({sz} bytes)')
                        finally:
                            shutil.rmtree(work_dir, ignore_errors=True)
                    else:
                        src_path, err = _resolve_layer_display_source(sp, subject_id, item.path, session_id)
                        if src_path is None:
                            raise RuntimeError(err)
                        safe_base = _unique_name(label)
                        # Split out selected parcellation labels when provided
                        labels_sel = _selected_label_ids(item)
                        if labels_sel:
                            written = _write_label_split_outputs(src_path, labels_sel, sub_dir, safe_base)
                            sz = sum(os.path.getsize(p) for p in written)
                            _mark_done(idx, True)
                            _update_export_job(export_id, done=_EXPORT_SCENE_JOBS[export_id].get('done', 0) + 1,
                                               logs=_EXPORT_SCENE_JOBS[export_id]['logs'] + [f'[00:00:00] export: {kind}/{safe_base}: {len(written)} label file(s) ({sz} bytes)'])
                            report_lines.append(f'[OK] {kind}/{safe_base}: {len(written)} file(s) (merged + per-label)')
                            continue
                        low = src_path.name.lower()
                        out_name = safe_base + '.nii.gz'
                        out_path = sub_dir / out_name
                        if low.endswith('.mgz') or low.endswith('.mgh'):
                            tmp_work = temp_path / f'work_{kind}_{abs(hash(item.path))}'
                            tmp_work.mkdir(parents=True, exist_ok=True)
                            try:
                                nifti_path, conv_err = _prepare_layer_nifti_for_dicom(src_path, tmp_work, label)
                                if nifti_path is None:
                                    raise RuntimeError(conv_err)
                                shutil.copy(str(nifti_path), str(out_path))
                            finally:
                                shutil.rmtree(tmp_work, ignore_errors=True)
                        else:
                            shutil.copy(str(src_path), str(out_path))
                        _mark_done(idx, True)
                        sz = os.path.getsize(out_path) if out_path.exists() else 0
                        _update_export_job(export_id, done=_EXPORT_SCENE_JOBS[export_id].get('done', 0) + 1,
                                           logs=_EXPORT_SCENE_JOBS[export_id]['logs'] + [f'[00:00:00] export: {kind}/{out_path.name} ({sz} bytes)'])
                        report_lines.append(f'[OK] {kind}/{out_path.name} ({sz} bytes)')
                except Exception as e:
                    _mark_done(idx, False, str(e))
                    _update_export_job(export_id, done=_EXPORT_SCENE_JOBS[export_id].get('done', 0) + 1,
                                       logs=_EXPORT_SCENE_JOBS[export_id]['logs'] + [f'[00:00:00] export: {kind}/{label} failed — {e}'])
                    report_lines.append(f'[FAILED] {kind}/{label}: {e}')

        else:  # volume_mode == 'dicom'
            volume_temp_dir = temp_path / '_volume_nifti_staging'
            volume_temp_dir.mkdir(parents=True, exist_ok=True)
            dicom_volume_jobs: list[tuple[int, str, str, str]] = []  # (mesh_idx, nifti_path, out_dir, desc)
            pending_work_dirs: list[Path] = []
            # First pass: prepare NIfTIs and mark running, but defer done until batch finishes
            for j, item in enumerate(meshes):
                idx = base_idx + j
                with _EXPORT_SCENE_LOCK:
                    if _EXPORT_SCENE_JOBS.get(export_id, {}).get('cancel_requested'):
                        _update_export_job(export_id, status='cancelled', message='Cancelled')
                        try:
                            shutil.rmtree(temp_path)
                        except Exception:
                            pass
                        return
                _mark_running(idx)
                kind = 'networks' if item.kind == 'network' else 'layers'
                label = item.name or Path(item.path).stem or item.path
                safe_label = _unique_name(label)
                sub_dir = temp_path / kind / safe_label
                sub_dir.mkdir(parents=True, exist_ok=True)
                try:
                    if item.kind == 'network':
                        work_dir = temp_path / f'work_{kind}_{abs(hash(item.path + (item.network_name or "")))}'
                        work_dir.mkdir(parents=True, exist_ok=True)
                        mask_path, err = _ensure_network_mask_nifti_for_volume(
                            sp, item.path, item.network_type or '', item.network_name or '', work_dir)
                        if mask_path is None:
                            _mark_done(idx, False, err)
                            _update_export_job(export_id, done=_EXPORT_SCENE_JOBS[export_id].get('done', 0) + 1,
                                               logs=_EXPORT_SCENE_JOBS[export_id]['logs'] + [f'[00:00:00] export: {kind}/{label} failed — {err}'])
                            report_lines.append(f'[FAILED] {kind}/{label}: {err}')
                            shutil.rmtree(work_dir, ignore_errors=True)
                            continue
                        # Stage mask under volume_temp_dir so Docker mount stays inside temp_path
                        staged = volume_temp_dir / f'{safe_label}.nii.gz'
                        try:
                            shutil.copy(str(mask_path), str(staged))
                        except Exception:
                            staged = Path(mask_path)
                        dicom_volume_jobs.append((idx, str(staged), str(sub_dir), safe_label))
                        shutil.rmtree(work_dir, ignore_errors=True)
                    else:
                        src_path, err = _resolve_layer_volume_source(sp, subject_id, item.path)
                        if src_path is None:
                            _mark_done(idx, False, err)
                            _update_export_job(export_id, done=_EXPORT_SCENE_JOBS[export_id].get('done', 0) + 1,
                                               logs=_EXPORT_SCENE_JOBS[export_id]['logs'] + [f'[00:00:00] export: {kind}/{label} failed — {err}'])
                            report_lines.append(f'[FAILED] {kind}/{label}: {err}')
                            continue
                        low = src_path.name.lower()
                        if low.endswith('.mgz') or low.endswith('.mgh'):
                            nifti_path, conv_err = _prepare_layer_nifti_for_dicom(src_path, volume_temp_dir, safe_label)
                            if nifti_path is None:
                                _mark_done(idx, False, conv_err)
                                _update_export_job(export_id, done=_EXPORT_SCENE_JOBS[export_id].get('done', 0) + 1,
                                                   logs=_EXPORT_SCENE_JOBS[export_id]['logs'] + [f'[00:00:00] export: {kind}/{label} failed — {conv_err}'])
                                report_lines.append(f'[FAILED] {kind}/{label}: {conv_err}')
                                continue
                            dicom_volume_jobs.append((idx, str(nifti_path), str(sub_dir), safe_label))
                        else:
                            staged = volume_temp_dir / f'{safe_label}.nii.gz'
                            try:
                                shutil.copy(str(src_path), str(staged))
                                dicom_volume_jobs.append((idx, str(staged), str(sub_dir), safe_label))
                            except Exception:
                                dicom_volume_jobs.append((idx, str(src_path), str(sub_dir), safe_label))
                except Exception as e:
                    _mark_done(idx, False, str(e))
                    _update_export_job(export_id, done=_EXPORT_SCENE_JOBS[export_id].get('done', 0) + 1,
                                       logs=_EXPORT_SCENE_JOBS[export_id]['logs'] + [f'[00:00:00] export: {kind}/{label} failed — {e}'])
                    report_lines.append(f'[FAILED] {kind}/{label}: {e}')
            if dicom_volume_jobs:
                # Batch convert all volume NIfTIs to DICOM in one Slicer run
                batch_input = [(nifti, out_dir, desc) for (_, nifti, out_dir, desc) in dicom_volume_jobs]
                # Series numbers continue after tracts (1..n) and reference (n+1)
                ok = _batch_convert_to_dicom(batch_input, subject_id, temp_path,
                                             series_start=len(tract_paths) + 2)
                for (idx, _, out_dir, desc) in dicom_volume_jobs:
                    kind = 'networks' if 'networks' in out_dir else 'layers'
                    p = Path(out_dir)
                    if p.exists():
                        dcm_count = sum(1 for f in p.rglob('*') if f.is_file())
                        if dcm_count > 0:
                            _mark_done(idx, True)
                            _update_export_job(export_id, done=_EXPORT_SCENE_JOBS[export_id].get('done', 0) + 1,
                                               logs=_EXPORT_SCENE_JOBS[export_id]['logs'] + [f'[00:00:00] export: {kind}/{desc} (DICOM {dcm_count} files)'])
                            report_lines.append(f'[OK] {kind}/{desc} (DICOM {dcm_count} files)')
                        else:
                            _mark_done(idx, False, 'Slicer produced no output')
                            _update_export_job(export_id, done=_EXPORT_SCENE_JOBS[export_id].get('done', 0) + 1,
                                               logs=_EXPORT_SCENE_JOBS[export_id]['logs'] + [f'[00:00:00] export: {kind}/{desc} failed — Slicer produced no output'])
                            report_lines.append(f'[FAILED] {kind}/{desc}: Slicer produced no output')
                    else:
                        _mark_done(idx, False, 'output missing')
                        _update_export_job(export_id, done=_EXPORT_SCENE_JOBS[export_id].get('done', 0) + 1,
                                           logs=_EXPORT_SCENE_JOBS[export_id]['logs'] + [f'[00:00:00] export: {kind}/{desc} failed — output missing'])
                        report_lines.append(f'[FAILED] {kind}/{desc}: output missing')
                if not ok and not any('[OK]' in line for line in report_lines if 'DICOM' in line):
                    report_lines.append('DICOM conversion: Slicer batch failed — ensure Slicer is installed')
            # Clean up pending work dirs (network masks built in work_dir)
            for wd in pending_work_dirs:
                try:
                    shutil.rmtree(wd, ignore_errors=True)
                except Exception:
                    pass

    # ── Pack zip ──
    has_content = any(f.is_file() and f.parent != temp_path for f in temp_path.rglob('*'))
    report_path = temp_path / 'export_report.txt'
    try:
        report_path.write_text('\n'.join(report_lines) + '\n')
    except Exception:
        pass

    if not has_content:
        _update_export_job(export_id, status='error', message='Nothing could be exported',
                           logs=_EXPORT_SCENE_JOBS[export_id].get('logs', []) + ['[00:00:00] export: nothing to export'])
        try:
            shutil.rmtree(temp_path)
        except Exception:
            pass
        return

    # update running message to packing
    _update_export_job(export_id, message='Packing archive…')
    zip_path = exports_dir / f'{subject_id}_scene_{conversion_id}.zip'
    try:
        import zipfile as _zf
        with _zf.ZipFile(zip_path, 'w', _zf.ZIP_DEFLATED) as zf:
            for fp in sorted(temp_path.rglob('*')):
                if fp.is_file() and fp != zip_path:
                    zf.write(fp, fp.relative_to(temp_path))
    finally:
        try:
            shutil.rmtree(temp_path)
        except Exception:
            pass

    _update_export_job(export_id, status='completed', message='Export ready — downloading…',
                       zip_path=str(zip_path), done=total,
                       logs=_EXPORT_SCENE_JOBS[export_id].get('logs', []) + [f'[00:00:00] export: archive {zip_path.name} ready'])


@router.post('/subjects/{subject_id}/export-scene/jobs')
def create_export_scene_job(subject_id: str, req: SceneExportRequest):
    sp = SubjectPaths(subject_id)
    if not sp.main_folder.exists():
        raise HTTPException(status_code=404, detail=f'Subject {subject_id} not found')
    export_id = uuid.uuid4().hex[:12]
    total = len(req.tract_paths or []) + len(req.meshes or [])
    with _EXPORT_SCENE_LOCK:
        _EXPORT_SCENE_JOBS[export_id] = {
            'export_id': export_id,
            'subject_id': subject_id,
            'status': 'queued',
            'message': 'Queued…',
            'total': max(1, total),
            'done': 0,
            'logs': [],
            'module_progress': [],
            'zip_path': None,
            'error': None,
            'created_at': time.time(),
        }
    payload = req.model_dump()
    t = __import__('threading').Thread(target=_export_scene_worker, args=(export_id, subject_id, payload), daemon=True)
    t.start()
    return {'export_id': export_id, 'status': 'queued', 'total': max(1, total)}


@router.get('/subjects/{subject_id}/export-scene/jobs/{export_id}')
def get_export_scene_job(subject_id: str, export_id: str):
    with _EXPORT_SCENE_LOCK:
        job = _EXPORT_SCENE_JOBS.get(export_id)
        if not job or job.get('subject_id') != subject_id:
            raise HTTPException(status_code=404, detail='Export job not found')
        # return a copy without internal zip_path leaking as Path
        out = dict(job)
        # serialise zip_path existence flag
        out['has_result'] = bool(out.get('zip_path') and Path(str(out['zip_path'])).exists())
        return out


@router.get('/subjects/{subject_id}/export-scene/jobs/{export_id}/download')
def download_export_scene_job(subject_id: str, export_id: str, background_tasks: BackgroundTasks = cast(BackgroundTasks, None)):
    with _EXPORT_SCENE_LOCK:
        job = _EXPORT_SCENE_JOBS.get(export_id)
        if not job or job.get('subject_id') != subject_id:
            raise HTTPException(status_code=404, detail='Export job not found')
        if job.get('status') not in ('completed',):
            raise HTTPException(status_code=409, detail=f"Export not ready (status={job.get('status')})")
        zp = job.get('zip_path')
        if not zp or not Path(str(zp)).exists():
            raise HTTPException(status_code=404, detail='Archive not found (expired)')
        zip_path = str(zp)
    # schedule cleanup of the zip after it has been sent, and drop the job entry
    if background_tasks:
        def _cleanup(p: str, jid: str):
            try:
                Path(p).unlink(missing_ok=True)
            except Exception:
                pass
            with _EXPORT_SCENE_LOCK:
                _EXPORT_SCENE_JOBS.pop(jid, None)
        background_tasks.add_task(_cleanup, zip_path, export_id)
    return FileResponse(path=zip_path, media_type='application/zip', filename=f'{subject_id}_scene.zip')


@router.post('/subjects/{subject_id}/export-scene/jobs/{export_id}/cancel')
def cancel_export_scene_job(subject_id: str, export_id: str):
    with _EXPORT_SCENE_LOCK:
        job = _EXPORT_SCENE_JOBS.get(export_id)
        if not job or job.get('subject_id') != subject_id:
            raise HTTPException(status_code=404, detail='Export job not found')
        if job.get('status') in ('completed', 'error', 'cancelled'):
            return {'status': job['status']}
        job['cancel_requested'] = True
        job['status'] = 'cancelling'
        job['message'] = 'Cancelling…'
        return {'status': 'cancelling'}
