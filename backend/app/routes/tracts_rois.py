"""Tract and ROI management routes.

Extracted verbatim from ``app/routes/main.py``: segmentation export upload,
ROI save/delete/rename, tract save/filter/rename/delete, plus the
exclusive-use request models (``FilterTractRequest``, ``RenameTractRequest``).

Shared warp/connectivity/export-scene helpers are not used here; imports come
only from ``..core``, ``..utils``, ``..models``/third-party, and
``..services.*`` so that no route module ever imports from another route
module (routes must never import from other routes).
"""
import json
import os
import shutil
import subprocess
from pathlib import Path
from typing import Any, Optional, cast

from fastapi import APIRouter, File, Form, HTTPException, UploadFile
from pydantic import BaseModel
import nibabel as nib
from nibabel.orientations import apply_orientation, axcodes2ornt, io_orientation, ornt_transform
from nibabel.processing import resample_from_to
import numpy as np

from ..core import SubjectPaths
from ..services.tck_matrix import _scilpy_python
from ..utils import _safe_subject_root, safe_join, get_roi_info, sanitize_name

router = APIRouter()


def _roi_file_name(name: str) -> str:
    """Sanitized ROI file name with a NIfTI extension; 400 when nothing usable is left."""
    safe = sanitize_name(name)
    if not safe:
        raise HTTPException(status_code=400, detail='Invalid ROI name')
    if not (safe.endswith('.nii') or safe.endswith('.nii.gz')):
        safe += '.nii.gz'
    return safe


def _roi_path(roi_dir: str, file_name: str) -> str:
    """``roi_dir/file_name``, refusing anything that is not a plain file name directly inside ``roi_dir``."""
    if os.path.basename(file_name) != file_name:
        raise HTTPException(status_code=400, detail='Invalid ROI name')
    return os.path.join(roi_dir, file_name)


@router.post('/subjects/{subject_id}/save-roi')
async def save_roi(subject_id: str, file: UploadFile = File(...), label_name: str = Form(...), label_value: str = Form(...), tract_name: str = Form(None), group_name: str = Form(None), ref_volume: str = Form(None), preserve_space: bool = Form(False), source_space: str = Form(None), draw_dims: str = Form(None)):
    root = _safe_subject_root(subject_id)

    roi_dir, folder_name, folder_type = get_roi_info(SubjectPaths(subject_id), tract_name, group_name)
    out_name = _roi_file_name(label_name)  # validate before creating anything on disk
    os.makedirs(roi_dir, exist_ok=True)

    # Sanitize filename
    out_path = _roi_path(roi_dir, out_name)

    data = await file.read()
    if source_space == 'niivue_draw_ras':
        if not ref_volume:
            raise HTTPException(status_code=400, detail='ref_volume is required for NiiVue drawing bitmap ROI saves')
        ref_volume_path: Optional[Path] = safe_join(root, ref_volume)
        if not cast(Path, ref_volume_path).exists():
            raise HTTPException(status_code=404, detail='Reference volume not found')
        try:
            ref_img: Any = nib.load(str(ref_volume_path))
            canonical_shape = nib.as_closest_canonical(ref_img).shape[:3]
            if draw_dims:
                parsed_dims = tuple(int(v) for v in json.loads(draw_dims))
                if len(parsed_dims) != 3:
                    raise ValueError('draw_dims must contain three values')
                ras_shape = parsed_dims
            else:
                ras_shape = canonical_shape

            bitmap = np.frombuffer(data, dtype=np.uint8)
            expected = int(np.prod(ras_shape))
            if bitmap.size != expected:
                raise ValueError(f'Drawing bitmap has {bitmap.size} voxels, expected {expected} for shape {ras_shape}')

            ras_data = bitmap.reshape(ras_shape, order='F')
            start_ornt = io_orientation(ref_img.affine)
            ras_ornt = axcodes2ornt(('R', 'A', 'S'))
            ras_to_native = ornt_transform(ras_ornt, start_ornt)
            native_data = apply_orientation(ras_data, ras_to_native)
            native_data = np.ascontiguousarray((native_data > 0).astype(np.uint8))
            if native_data.shape != ref_img.shape[:3]:
                raise ValueError(f'Converted ROI shape {native_data.shape} does not match reference shape {ref_img.shape[:3]}')

            header = ref_img.header.copy()
            header.set_data_dtype(np.uint8)
            corrected_roi = nib.Nifti1Image(native_data, ref_img.affine, header)
            sform, sform_code = ref_img.get_sform(coded=True)
            qform, qform_code = ref_img.get_qform(coded=True)
            if sform is not None:
                corrected_roi.header.set_sform(sform, code=sform_code)
            if qform is not None:
                corrected_roi.header.set_qform(qform, code=qform_code)
            nib.save(corrected_roi, out_path)
        except HTTPException:
            raise
        except Exception as e:
            raise HTTPException(status_code=500, detail=f'Failed to save NiiVue drawing ROI: {e}')

        rel_path = os.path.relpath(out_path, root)
        response_data = {'status': 'ok', 'path': rel_path, 'label_value': int(label_value)}
        response_data[folder_type] = folder_name
        return response_data

    # Validate the request-supplied reference volume up front (400 on traversal / absolute paths);
    # the broad except below must not swallow it.
    legacy_ref: Optional[Path] = safe_join(root, ref_volume) if (ref_volume and not preserve_space) else None

    # Save uploaded NIfTI ROI temporarily for legacy/NIfTI-based callers.
    temp_path = (out_path[:-len('.nii.gz')] if out_path.endswith('.nii.gz') else out_path) + '.tmp.nii.gz'
    with open(temp_path, 'wb') as f:
        f.write(data)

    # NiiVue drawing exports are already written in the live base volume space.
    # Preserve that geometry; only binarize the voxel payload for per-ROI masks.
    try:
        roi_img: Any = nib.load(temp_path)
        roi_data = np.asanyarray(roi_img.dataobj)
        roi_binary = (roi_data > 0).astype(np.uint8)

        if preserve_space:
            header = roi_img.header.copy()
            header.set_data_dtype(np.uint8)
            corrected_roi = nib.Nifti1Image(roi_binary, roi_img.affine, header)
            sform, sform_code = roi_img.get_sform(coded=True)
            qform, qform_code = roi_img.get_qform(coded=True)
            if sform is not None:
                corrected_roi.header.set_sform(sform, code=sform_code)
            if qform is not None:
                corrected_roi.header.set_qform(qform, code=qform_code)
            nib.save(corrected_roi, out_path)
        else:
            # Legacy callers can still request a reference-volume-compatible ROI.
            ref_volume_path = None
            if legacy_ref is not None:
                ref_volume_path = legacy_ref
                if not ref_volume_path.exists():
                    ref_volume_path = None

            if not ref_volume_path:
                sp = SubjectPaths(subject_id)
                ref_volume_path = sp.structural_preproc

            if not (ref_volume_path and ref_volume_path.exists()):
                shutil.move(temp_path, out_path)
            else:
                ref_img = nib.load(str(ref_volume_path))
                working_img: Any = roi_img

                same_shape = working_img.shape[:3] == ref_img.shape[:3]
                same_affine = np.allclose(working_img.affine, ref_img.affine, atol=1e-3)
                if not (same_shape and same_affine):
                    working_img = resample_from_to(
                        working_img,
                        (ref_img.shape[:3], ref_img.affine),
                        order=0,
                    )
                    roi_binary = (np.asanyarray(working_img.dataobj) > 0).astype(np.uint8)

                header = ref_img.header.copy()
                header.set_data_dtype(np.uint8)
                corrected_roi = nib.Nifti1Image(roi_binary, ref_img.affine, header)
                sform, sform_code = ref_img.get_sform(coded=True)
                qform, qform_code = ref_img.get_qform(coded=True)
                if sform is not None:
                    corrected_roi.header.set_sform(sform, code=sform_code)
                if qform is not None:
                    corrected_roi.header.set_qform(qform, code=qform_code)

                nib.save(corrected_roi, out_path)
    except Exception as e:
        # If header fix fails, just use the original file
        if os.path.exists(temp_path):
            shutil.move(temp_path, out_path)
        print(f"Warning: Could not fix ROI header: {e}")
    finally:
        # Clean up temp file if it still exists
        if os.path.exists(temp_path):
            os.remove(temp_path)

    # Return relative path from subject root
    rel_path = os.path.relpath(out_path, root)
    response_data = {'status': 'ok', 'path': rel_path, 'label_value': int(label_value)}
    response_data[folder_type] = folder_name
    return response_data

@router.post('/subjects/{subject_id}/save-tract')
async def save_tract(
    subject_id: str,
    file: UploadFile = File(...),
    overwrite_path: Optional[str] = Form(None),
):
    root = _safe_subject_root(subject_id)
    data = await file.read()
    replaced_path: Optional[str] = None
    stale_trk: Optional[Path] = None

    if overwrite_path:
        tracts_root = SubjectPaths(subject_id).tracts.resolve()
        target = safe_join(root, overwrite_path).resolve()
        if not target.is_relative_to(tracts_root):
            raise HTTPException(status_code=400, detail='overwrite_path must be under processed/tracts')
        ext = target.suffix.lower()
        if ext == '.tck':
            out_path = str(target)
        elif ext == '.trk':
            out_path = str(target.with_suffix('.tck'))
            if target.exists():
                # Unlinked only after the new data is safely in place (see below).
                stale_trk = target
                replaced_path = os.path.relpath(str(target), root)
        else:
            raise HTTPException(status_code=400, detail='overwrite_path must point to a .tck or .trk file')
        os.makedirs(os.path.dirname(out_path), exist_ok=True)
        safe_name = os.path.basename(out_path)
    else:
        # Create tracts/tck directory if it doesn't exist
        tracts_dir = str(SubjectPaths(subject_id).tracts / 'tck')
        os.makedirs(tracts_dir, exist_ok=True)

        # Use the filename from the upload
        filename = file.filename if file.filename else f'{subject_id}.tck'
        if not filename.endswith('.tck'):
            filename += '.tck'

        # Sanitize filename
        safe_name = sanitize_name(filename.replace('.tck', '')) + '.tck'
        out_path = os.path.join(tracts_dir, safe_name)

    # Write beside the target and swap in atomically so a failed write never destroys the original.
    part_path = out_path + '.part'
    try:
        with open(part_path, 'wb') as f:
            f.write(data)
        os.replace(part_path, out_path)
    except BaseException:
        try:
            os.unlink(part_path)
        except OSError:
            pass
        raise
    if stale_trk is not None:
        stale_trk.unlink(missing_ok=True)

    rel_path = os.path.relpath(out_path, root)
    resp = {'status': 'ok', 'path': rel_path, 'filename': safe_name}
    if replaced_path:
        resp['replaced_path'] = replaced_path
    return resp

class FilterTractRequest(BaseModel):
    tract_path: str
    outlier_threshold: float = 0.5
    gaussian: float = 5

@router.post('/subjects/{subject_id}/filter-tract')
def filter_tract(subject_id: str, req: FilterTractRequest):
    """Filter a single tractogram using scilpy outlier rejection and smoothing."""
    from ..core import SubjectPaths

    sp = SubjectPaths(subject_id)
    root = _safe_subject_root(subject_id)

    # Normalize and validate tract path
    target = str(safe_join(root, req.tract_path))
    if not os.path.isfile(target):
        raise HTTPException(status_code=404, detail='Tract file not found')

    # Get the directory containing the tract
    tract_dir = os.path.dirname(target)
    tract_name = os.path.basename(target)

    # Check if filtered version already exists
    base_name = tract_name.replace('.tck', '')
    filtered_path = os.path.join(tract_dir, f'{base_name}_filtered.tck')
    if os.path.exists(filtered_path):
        return {'status': 'ok', 'filtered_path': os.path.relpath(filtered_path, root), 'already_exists': True}

    # Get structural reference
    structural = sp.structural_preproc
    if not structural:
        raise HTTPException(status_code=500, detail='No structural reference (preprocessed or native T1) found for filtering')

    # Prefer the managed environment while retaining source checkout reuse.
    scilpy_python = _scilpy_python()

    if scilpy_python is not None and scilpy_python.exists():
        use_venv = True
    else:
        # Fall back to system PATH
        if not shutil.which('scil_bundle_reject_outliers') or not shutil.which('scil_tractogram_smooth'):
            raise HTTPException(status_code=500, detail='Missing required SCIL tools. Please install scilpy dependency.')
        use_venv = False

    # Use temp directory for intermediate file
    import tempfile
    temp_dir = Path(tempfile.mkdtemp())
    intermediate = temp_dir / f"{base_name}_outlier_rejected.tck"
    # Smoothing writes here; the result is swapped into filtered_path only once complete.
    smoothed = temp_dir / f"{base_name}_filtered.tck"
    part_path = filtered_path + '.part'

    try:
        if use_venv:
            # Outlier rejection
            subprocess.run([
                str(scilpy_python), '-m', 'scilpy.cli.scil_bundle_reject_outliers', '--reference', str(structural),
                str(target), str(intermediate), '--alpha', str(req.outlier_threshold), '-f'
            ], check=True)

            # Smoothing
            subprocess.run([
                str(scilpy_python), '-m', 'scilpy.cli.scil_tractogram_smooth', '--reference', str(structural), '--gaussian', str(int(req.gaussian)),
                str(intermediate), str(smoothed)
            ], check=True)
        else:
            # Outlier rejection
            subprocess.run([
                'scil_bundle_reject_outliers', '--reference', str(structural),
                str(target), str(intermediate), '--alpha', str(req.outlier_threshold), '-f'
            ], check=True)

            # Smoothing
            subprocess.run([
                'scil_tractogram_smooth', '--reference', str(structural), '--gaussian', str(int(req.gaussian)),
                str(intermediate), str(smoothed)
            ], check=True)

        if smoothed.exists():
            shutil.copyfile(smoothed, part_path)
            os.replace(part_path, filtered_path)
            return {'status': 'ok', 'filtered_path': os.path.relpath(filtered_path, root), 'already_exists': False}
        else:
            raise HTTPException(status_code=500, detail='Filtering failed to produce output')
    except subprocess.CalledProcessError as e:
        raise HTTPException(status_code=500, detail=f'Filtering command failed: {str(e)}')
    except Exception as e:
        raise HTTPException(status_code=500, detail=f'Filtering failed: {str(e)}')
    finally:
        # Clean up temp directory
        shutil.rmtree(temp_dir, ignore_errors=True)
        try:
            os.unlink(part_path)
        except OSError:
            pass

class RenameTractRequest(BaseModel):
    tract_path: str
    new_name: str

@router.put('/subjects/{subject_id}/rename-tract')
async def rename_tract(subject_id: str, req: RenameTractRequest):
    """Rename a tract on disk across all format variants (tck/trk/vtk/nifti/dicom)
    and its ROI folder (segmentations/roi/<base>). Returns the new relative path
    of the original-format file. Also supports virtual ROI-group tracts
    (generated/roi_groups/<base>) which have no streamline file — only the
    ROI folder is renamed."""
    root = Path(_safe_subject_root(subject_id))

    # ── Virtual ROI-group tract (no streamline file) ─────────────────────
    if req.tract_path.startswith('generated/roi_groups/'):
        safe_join(root, req.tract_path)  # NUL / traversal -> 400
        old_base = req.tract_path[len('generated/roi_groups/'):]
        if not old_base or old_base in ('.', '..') or '/' in old_base or '\\' in old_base:
            raise HTTPException(status_code=400, detail='Invalid ROI group name')
        safe_new = sanitize_name(req.new_name)
        if not safe_new:
            raise HTTPException(status_code=400, detail='Invalid new name')
        if safe_new == old_base:
            return {'status': 'ok', 'new_path': req.tract_path, 'renamed': []}
        # Collision checks — a real tract or another ROI folder with that name
        tracts_base = SubjectPaths(subject_id).tracts
        for fmt_dir in ['tck', 'trk', 'vtk', 'nifti']:
            fmt_path = tracts_base / fmt_dir
            if not fmt_path.is_dir():
                continue
            for ext in ['.tck', '.trk', '.vtk', '.nii', '.nii.gz']:
                if (fmt_path / f'{safe_new}{ext}').exists():
                    raise HTTPException(status_code=400, detail='A tract with the new name already exists')
        if (tracts_base / 'dicom' / safe_new).exists():
            raise HTTPException(status_code=400, detail='A tract with the new name already exists')
        roi_old = root / 'segmentations' / 'roi' / old_base
        # Also handle legacy location processed/segmentations/roi/
        roi_old_alt = SubjectPaths(subject_id).roi / old_base
        roi_new = root / 'segmentations' / 'roi' / safe_new
        roi_new_alt = SubjectPaths(subject_id).roi / safe_new
        if roi_new.exists() or roi_new_alt.exists():
            raise HTTPException(status_code=400, detail='A ROI folder with the new name already exists')
        renamed: list[str] = []
        # Determine which old location exists (prefer segmentations/roi)
        actual_old: Optional[Path] = None
        actual_new: Optional[Path] = None
        if roi_old.is_dir():
            actual_old, actual_new = roi_old, roi_new
        elif roi_old_alt.is_dir():
            actual_old, actual_new = roi_old_alt, roi_new_alt
        elif roi_old.exists() or roi_old_alt.exists():
            # Exists but not a directory — unexpected, still try to rename
            actual_old = roi_old if roi_old.exists() else roi_old_alt
            actual_new = roi_new if roi_old.exists() else roi_new_alt
        if actual_old is not None and actual_new is not None:
            try:
                actual_old.rename(actual_new)
                renamed.append(os.path.relpath(str(actual_new), str(root)))
            except OSError as e:
                raise HTTPException(status_code=500, detail=f'Failed to rename ROI folder: {e}')
        new_virtual = f'generated/roi_groups/{safe_new}'
        return {'status': 'ok', 'new_path': new_virtual, 'renamed': renamed}

    target = str(safe_join(root, req.tract_path))
    if not os.path.isfile(target):
        raise HTTPException(status_code=404, detail='Tract file not found')

    safe_new = sanitize_name(req.new_name)
    if not safe_new:
        raise HTTPException(status_code=400, detail='Invalid new name')

    basename = os.path.basename(target)
    old_base = basename.replace('.tck', '').replace('.trk', '')
    if safe_new == old_base:
        return {'status': 'ok', 'new_path': req.tract_path, 'renamed': []}

    tracts_base = SubjectPaths(subject_id).tracts
    renamed = []
    new_target_rel = None

    # Pre-check every destination before touching anything: os.rename overwrites on POSIX.
    def _exists_other(old: Path, new: Path) -> bool:
        if not os.path.lexists(new):
            return False
        try:
            return not os.path.samefile(old, new)  # case-only rename on a case-insensitive FS
        except OSError:
            return True

    planned: list[tuple[Path, Path]] = []
    for fmt_dir in ['tck', 'trk', 'vtk', 'nifti']:
        fmt_path = tracts_base / fmt_dir
        if not fmt_path.is_dir():
            continue
        for ext in ['.tck', '.trk', '.vtk', '.nii', '.nii.gz']:
            if (fmt_path / f'{old_base}{ext}').is_file():
                planned.append((fmt_path / f'{old_base}{ext}', fmt_path / f'{safe_new}{ext}'))
    if (tracts_base / 'dicom' / old_base).is_dir():
        planned.append((tracts_base / 'dicom' / old_base, tracts_base / 'dicom' / safe_new))
    if not any(old == Path(target) for old, _ in planned) and old_base in basename:
        planned.append((Path(target), Path(target).with_name(basename.replace(old_base, safe_new, 1))))
    for old, new in planned:
        if _exists_other(old, new):
            raise HTTPException(status_code=400, detail='A tract with the new name already exists')

    def _rename_file(old: Path, new: Path):
        nonlocal renamed
        if old.is_file():
            try:
                os.rename(old, new)
                renamed.append(os.path.relpath(new, root))
                return True
            except OSError as e:
                print(f"Failed to rename {old} -> {new}: {e}")
        return False

    # Rename matching files in every format directory
    for fmt_dir in ['tck', 'trk', 'vtk', 'nifti']:
        fmt_path = tracts_base / fmt_dir
        if not fmt_path.is_dir():
            continue
        for ext in ['.tck', '.trk', '.vtk', '.nii', '.nii.gz']:
            candidate = fmt_path / f'{old_base}{ext}'
            if candidate.is_file():
                if _rename_file(candidate, fmt_path / f'{safe_new}{ext}'):
                    if candidate == Path(target):
                        new_target_rel = os.path.relpath(fmt_path / f'{safe_new}{ext}', root)

    # DICOM: series are stored as subdirectories named after the tract
    dicom_dir = tracts_base / 'dicom'
    old_dicom = dicom_dir / old_base
    if old_dicom.is_dir():
        try:
            os.rename(old_dicom, dicom_dir / safe_new)
            renamed.append(os.path.relpath(dicom_dir / safe_new, root))
        except OSError as e:
            print(f"Failed to rename DICOM dir {old_dicom}: {e}")

    # Original file may live outside the standard format dirs — rename it too
    if os.path.isfile(target) and new_target_rel is None:
        new_target = Path(target).with_name(basename.replace(old_base, safe_new, 1)) if old_base in basename else None
        if new_target and _rename_file(Path(target), new_target):
            new_target_rel = os.path.relpath(new_target, root)

    # Rename the ROI folder so saved ROIs follow the tract (handle both legacy and current locations)
    roi_old_candidates = [
        (root / 'segmentations' / 'roi' / old_base, root / 'segmentations' / 'roi' / safe_new),
        (SubjectPaths(subject_id).roi / old_base, SubjectPaths(subject_id).roi / safe_new),
    ]
    for roi_old, roi_new in roi_old_candidates:
        if roi_old.is_dir():
            if roi_new.exists():
                # Should not overwrite — treat as conflict, but don't fail tract rename
                print(f"ROI rename skipped: {roi_new} already exists")
                break
            try:
                os.rename(roi_old, roi_new)
                renamed.append(os.path.relpath(roi_new, root))
            except OSError as e:
                print(f"Failed to rename ROI folder {roi_old}: {e}")
            break

    if new_target_rel is None:
        raise HTTPException(status_code=500, detail='Rename failed: original file could not be renamed')

    return {'status': 'ok', 'new_path': new_target_rel, 'renamed': renamed}

def _roi_dirs_for_tract(root: str, base_name: str) -> list[str]:
    """Return candidate on-disk ROI folders (processed/ and legacy segmentations/roi/) for a tract stem."""
    safe_base = sanitize_name(base_name)
    cands: list[str] = []
    for raw in (base_name, safe_base):
        if raw and raw not in ('.', '..') and '/' not in raw and '\\' not in raw and raw not in cands:
            cands.append(raw)
    parents = (
        str(SubjectPaths(Path(root).name).roi),
        os.path.join(root, 'segmentations', 'roi'),
    )
    out: list[str] = []
    for parent in parents:
        for cand in cands:
            out.append(os.path.join(parent, cand))
    return out


_TRACT_DELETE_EXTS = ('.tck', '.trk', '.vtk', '.nii', '.nii.gz')


@router.delete('/subjects/{subject_id}/delete-tract')
async def delete_tract(subject_id: str, tract_path: str):
    """Delete a tract, its format variants (tck, trk, vtk, nii, nii.gz, dicom), and linked ROI folders."""
    root = _safe_subject_root(subject_id)

    # Normalize and validate tract path
    target = str(safe_join(root, tract_path))
    is_virtual_group = tract_path.startswith('generated/roi_groups/')

    if not is_virtual_group:
        # Same guard as DELETE nifti-file: only tract files under processed/ or derivatives/ are deletable;
        # raw BIDS data (e.g. sub-X/anat/*.nii.gz) must never be removed from the app.
        if not target.lower().endswith(_TRACT_DELETE_EXTS):
            raise HTTPException(status_code=400, detail='File type not allowed')
        real = Path(target).resolve()
        base = Path(root).resolve()
        if not any(real.is_relative_to(base / d) for d in ('processed', 'derivatives')):
            raise HTTPException(status_code=400, detail='Only files under processed/ or derivatives/ can be deleted')

    # Get the base name without extension
    basename = os.path.basename(tract_path)
    if is_virtual_group:
        base_name = basename
    else:
        base_name = basename.replace('.tck', '').replace('.trk', '').replace('.vtk', '').replace('.nii', '').replace('.gz', '')

    deleted_files = []

    if not is_virtual_group:
        # Define the tracts directory structure
        tracts_base = str(SubjectPaths(subject_id).tracts)

        # List of format directories to check
        format_dirs = ['tck', 'trk', 'vtk', 'nifti', 'dicom']

        for fmt_dir in format_dirs:
            fmt_path = os.path.join(tracts_base, fmt_dir)
            if os.path.isdir(fmt_path):
                # Look for files matching the base name in this format directory
                for ext in ['.tck', '.trk', '.vtk', '.nii', '.nii.gz']:
                    candidate = os.path.join(fmt_path, f'{base_name}{ext}')
                    if os.path.isfile(candidate):
                        try:
                            os.remove(candidate)
                            deleted_files.append(os.path.relpath(candidate, root))
                        except OSError as e:
                            print(f"Failed to delete {candidate}: {e}")

                # For DICOM, also check subdirectories (DICOM organizes by series)
                if fmt_dir == 'dicom' and os.path.isdir(fmt_path):
                    for item in os.listdir(fmt_path):
                        item_path = os.path.join(fmt_path, item)
                        if os.path.isdir(item_path) and item == base_name:
                            try:
                                shutil.rmtree(item_path)
                                deleted_files.append(os.path.relpath(item_path, root))
                            except OSError as e:
                                print(f"Failed to delete DICOM directory {item_path}: {e}")

        # Also check if the original tract_path exists (might be in a different location)
        if os.path.isfile(target):
            try:
                os.remove(target)
                if os.path.relpath(target, root) not in deleted_files:
                    deleted_files.append(os.path.relpath(target, root))
            except OSError as e:
                print(f"Failed to delete original file {target}: {e}")

    # Delete linked ROI folder(s) under processed/segmentations/roi and segmentations/roi
    for roi_dir in _roi_dirs_for_tract(root, base_name):
        if os.path.isdir(roi_dir):
            try:
                shutil.rmtree(roi_dir)
                rel = os.path.relpath(roi_dir, root)
                if rel not in deleted_files:
                    deleted_files.append(rel)
            except OSError as e:
                print(f"Failed to delete ROI directory {roi_dir}: {e}")

    return {'status': 'ok', 'deleted_files': deleted_files}

@router.delete('/subjects/{subject_id}/delete-roi')
async def delete_roi(subject_id: str, tract_name: Optional[str] = None, group_name: Optional[str] = None, roi_name: Optional[str] = None):
    root = _safe_subject_root(subject_id)

    if not roi_name:
        raise HTTPException(status_code=400, detail='ROI name is required')

    roi_dir, _, _ = get_roi_info(SubjectPaths(subject_id), tract_name, group_name)

    # Sanitize filename and ensure .nii.gz extension
    file_path = _roi_path(roi_dir, _roi_file_name(roi_name))

    # Check if file exists and delete it
    if os.path.exists(file_path):
        try:
            os.remove(file_path)
            rel_path = os.path.relpath(file_path, root)
            return {'status': 'ok', 'deleted_path': rel_path}
        except OSError as e:
            raise HTTPException(status_code=500, detail=f'Failed to delete file: {str(e)}')
    else:
        # File doesn't exist, but that's not necessarily an error
        return {'status': 'ok', 'message': 'File not found (may have been already deleted)'}

@router.put('/subjects/{subject_id}/rename-roi')
async def rename_roi(subject_id: str, tract_name: Optional[str] = None, group_name: Optional[str] = None, old_name: Optional[str] = None, new_name: Optional[str] = None):
    root = _safe_subject_root(subject_id)

    if not old_name or not new_name:
        raise HTTPException(status_code=400, detail='Both old_name and new_name are required')

    roi_dir, _, _ = get_roi_info(SubjectPaths(subject_id), tract_name, group_name)

    # Sanitize filenames and ensure .nii.gz extension
    old_path = _roi_path(roi_dir, _roi_file_name(old_name))
    new_path = _roi_path(roi_dir, _roi_file_name(new_name))

    # Check if old file exists
    if not os.path.exists(old_path):
        return {'status': 'ok', 'message': 'Old file not found (may have been already renamed or deleted)'}

    # Check if new file already exists
    if os.path.exists(new_path):
        raise HTTPException(status_code=400, detail='A file with the new name already exists')

    try:
        os.rename(old_path, new_path)
        old_rel_path = os.path.relpath(old_path, root)
        new_rel_path = os.path.relpath(new_path, root)
        return {'status': 'ok', 'old_path': old_rel_path, 'new_path': new_rel_path}
    except OSError as e:
        raise HTTPException(status_code=500, detail=f'Failed to rename file: {str(e)}')
