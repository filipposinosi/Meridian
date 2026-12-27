import hashlib
import os
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

from fastapi import APIRouter, HTTPException
from fastapi.responses import FileResponse
import nibabel as nib
import numpy as np

from ..core import SubjectPaths
from ..services.lesion_labels import refresh_outdated_split
from ..services.nifti_tree import _build_ref_keys, _build_tree
from ..services.subject_tracts import list_tract_files
from ..utils import _safe_subject_root, safe_join

router = APIRouter()

@router.get('/subjects/{subject_id}/nifti-tree')
def nifti_tree(subject_id: str):
    root = _safe_subject_root(subject_id)
    sp = SubjectPaths(subject_id)
    refresh_outdated_split(sp.segmentations, sp.processed, subject_id)
    try:
        ref_keys = _build_ref_keys(sp)
    except Exception:
        ref_keys = {}
    return _build_tree(root, ref_keys=ref_keys)

@router.get('/subjects/{subject_id}/tract-files')
def subject_tract_files(subject_id: str):
    root = Path(_safe_subject_root(subject_id))
    return {'tracts': list_tract_files(subject_id, root)}

@router.get('/subjects/{subject_id}/nifti-file')
def nifti_file(subject_id: str, path: str):
    root = _safe_subject_root(subject_id)
    target = str(safe_join(root, path))
    allowed = ('.nii', '.nii.gz', '.mgz', '.tck', '.trk', '.mif')
    if not any(target.endswith(ext) for ext in allowed):
        raise HTTPException(status_code=400, detail='File type not allowed')
    if not os.path.isfile(target):
        raise HTTPException(status_code=404, detail='File not found')
    return FileResponse(
        target,
        media_type='application/octet-stream',
        filename=os.path.basename(target),
        headers={'Cache-Control': 'no-store'},
    )

@router.delete('/subjects/{subject_id}/nifti-file')
def delete_nifti_file(subject_id: str, path: str):
    root = _safe_subject_root(subject_id)
    target = str(safe_join(root, path))
    allowed = ('.nii', '.nii.gz', '.mgz', '.tck', '.trk', '.mif')
    if not target.lower().endswith(allowed):
        raise HTTPException(status_code=400, detail='File type not allowed')
    real = Path(target).resolve()
    base = Path(root).resolve()
    if not any(real.is_relative_to(base / d) for d in ('processed', 'derivatives')):
        raise HTTPException(status_code=400, detail='Only files under processed/ or derivatives/ can be deleted')
    if not os.path.isfile(target):
        raise HTTPException(status_code=404, detail='File not found')
    os.remove(target)
    return {'status': 'ok', 'path': path}

@router.post('/subjects/{subject_id}/reveal-file')
def reveal_file(subject_id: str, path: str):
    """Show a subject file selected in the OS file manager (Finder / Explorer / the folder on Linux)."""
    root = _safe_subject_root(subject_id)
    target = str(safe_join(root, path))
    if not os.path.exists(target):
        raise HTTPException(status_code=404, detail='File not found')
    if sys.platform == 'darwin':
        argv = ['open', '-R', target]
    elif sys.platform.startswith('win'):
        argv = ['explorer', f'/select,{target}']
    else:
        argv = ['xdg-open', os.path.dirname(target)]
    try:
        subprocess.Popen(argv, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except OSError as e:
        raise HTTPException(status_code=500, detail=f'Could not open file manager: {e}')
    return {'status': 'ok'}

@router.get('/subjects/{subject_id}/aseg-without-label24')
def aseg_without_label24(subject_id: str, path: str):
    """Get aseg file with label 24 removed using MRtrix, with caching."""
    root = _safe_subject_root(subject_id)
    target = str(safe_join(root, path))
    if not any(target.endswith(ext) for ext in ('.nii', '.nii.gz', '.mgz')):
        raise HTTPException(status_code=400, detail='File type not allowed')
    if not os.path.isfile(target):
        raise HTTPException(status_code=404, detail='File not found')

    # Create cache directory in processed folder
    sp = SubjectPaths(subject_id)
    cache_dir = sp.cache / 'aseg'
    cache_dir.mkdir(parents=True, exist_ok=True)

    # Generate cache filename based on original filename
    original_name = os.path.basename(target)
    # Strip existing extensions (.nii.gz or .nii or .mgz)
    if original_name.endswith('.nii.gz'):
        base_name = original_name[:-7]
    elif original_name.endswith('.nii'):
        base_name = original_name[:-4]
    elif original_name.endswith('.mgz'):
        base_name = original_name[:-4]
    else:
        base_name = original_name
    # Key on the subject-relative path: two sources sharing a stem must not share a cache entry.
    rel_key = hashlib.sha1(os.path.relpath(target, root).replace(os.sep, '/').encode()).hexdigest()[:8]
    cache_name = f'{base_name}_{rel_key}_no24.nii.gz'
    cache_path = cache_dir / cache_name
    download_name = f'{base_name}_no24.nii.gz'  # client-facing name stays hash-free

    # Check if cached file exists and is newer than original
    if cache_path.exists():
        # Verify original hasn't been modified since cache was created
        original_mtime = os.path.getmtime(target)
        cache_mtime = os.path.getmtime(cache_path)
        if cache_mtime >= original_mtime:
            return FileResponse(
                str(cache_path), media_type='application/octet-stream', filename=download_name,
                headers={'Cache-Control': 'no-store'},
            )

    # Process the file with MRtrix to remove label 24
    if not shutil.which('mrcalc'):
        raise HTTPException(status_code=500, detail='MRtrix3 (mrcalc) not available')

    part_path = cache_path.with_name(cache_path.name[:-len('.nii.gz')] + '.part.nii.gz')
    try:
        # Use mrcalc to set label 24 to 0: where value is not 24, keep original, otherwise set to 0.
        # Written to a .part sibling and swapped in, so a killed/concurrent run never serves a partial file.
        result = subprocess.run(
            ['mrcalc', target, '24', '-neq', target, '0', '-if', str(part_path), '-force'],
            check=True,
            capture_output=True,
            text=True
        )
        print(f"mrcalc output: {result.stdout}")
        if result.stderr:
            print(f"mrcalc stderr: {result.stderr}")
    except subprocess.CalledProcessError as e:
        print(f"mrcalc failed with return code {e.returncode}")
        print(f"stdout: {e.stdout}")
        print(f"stderr: {e.stderr}")
        part_path.unlink(missing_ok=True)
        raise HTTPException(
            status_code=500,
            detail=f'MRtrix mrcalc failed: {e.stderr or e.stdout or str(e)}'
        )
    except BaseException:
        part_path.unlink(missing_ok=True)
        raise

    if not part_path.exists():
        raise HTTPException(status_code=500, detail='Failed to create processed aseg file')
    os.replace(part_path, cache_path)

    return FileResponse(
        str(cache_path), media_type='application/octet-stream', filename=download_name,
        headers={'Cache-Control': 'no-store'},
    )

@router.get('/subjects/{subject_id}/nifti-nonzero')
def nifti_nonzero(subject_id: str, path: str):
    """Return whether a NIfTI file has any nonzero voxels."""
    root = Path(_safe_subject_root(subject_id))
    abs_path = safe_join(root, path)
    if not abs_path.exists():
        raise HTTPException(status_code=404, detail='File not found')
    try:
        img: Any = nib.load(str(abs_path))
        data = img.get_fdata(dtype=np.float32)
        return {'has_nonzero': bool(np.any(data != 0))}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))
