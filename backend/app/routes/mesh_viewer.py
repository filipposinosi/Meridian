"""Mesh-viewer routes: NIfTI-to-mesh conversion, skin-mesh generation, lesion splitting.

Extracted verbatim from ``app/routes/main.py``: nifti-mesh (nii2mesh OBJ
conversion with disk caching), skin-mesh (SimpleITK outer-skin pipeline),
and split-lesion (multi-label lesion mask splitting).

The skin-generation core lives in ``..services.mesh`` (``_build_skin_mesh``)
so that non-handler code in ``main.py`` (``_layer_mesh_for_export``) can
call it directly without importing this route module (routes must never
import from other routes) — the same pattern as ``_warp_to_mni_core`` in
``services/registration.py``.
"""
import json
import os
from concurrent.futures import ThreadPoolExecutor
import shutil
import subprocess
from pathlib import Path
from threading import Lock
from typing import Optional, cast
from urllib.parse import urlencode

import nibabel as nib
from nibabel.spatialimages import SpatialImage
import numpy as np
from fastapi import APIRouter, HTTPException, Query
from fastapi.responses import FileResponse, Response

from ..core import SubjectPaths
from ..services.lesion_labels import split_lesion_regions
from ..services.mesh import (
    MESH_DEFAULT_LARGEST,
    MESH_DEFAULT_REDUCE,
    MESH_DEFAULT_SMOOTH,
    MESH_MAX_LABEL_VALUE,
    MESH_MAX_LABELS,
    _build_skin_mesh,
    _nii2mesh_command,
    NII2MESH_MISSING,
    crop_label_masks,
    is_float_map as _is_float_map,
    mesh_base_name,
    mesh_cache_key,
    nii2mesh_argv,
)
from ..utils import _safe_subject_root, safe_join

router = APIRouter()

# Striped per-cache-key locks (fixed size, so nothing grows): identical concurrent /nifti-mesh requests generate once.
_mesh_locks = [Lock() for _ in range(64)]


# -------------------------------------------------------------
# Visualization / NIfTI browsing endpoints
# -------------------------------------------------------------


def _label_values(target: str) -> list[int]:
    try:
        data = np.asanyarray(cast(SpatialImage, nib.load(target)).dataobj)
        values = np.unique(data[np.isfinite(data)])
    except Exception as e:
        raise HTTPException(status_code=400, detail=f'Cannot read label values: {e}')
    values = values[values != 0]
    if values.size and not np.array_equal(values, np.round(values)):
        raise HTTPException(status_code=400, detail='Not a label map (non-integer values)')
    if values.size > MESH_MAX_LABELS:
        raise HTTPException(status_code=400, detail=f'Too many labels (max {MESH_MAX_LABELS})')
    return [int(v) for v in values]


def _run_tool(cmd: list[str], timeout: int, what: str) -> None:
    print(f"[nifti-mesh] running: {' '.join(cmd)}")
    try:
        result = subprocess.run(cmd, check=True, capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        raise HTTPException(status_code=504, detail=f'{what} timed out')
    except subprocess.CalledProcessError as e:
        print(f'[nifti-mesh] {what} failed: returncode={e.returncode}, stderr={e.stderr}, stdout={e.stdout}')
        raise HTTPException(status_code=500, detail=f'{what} failed: {e.stderr or e.stdout or str(e)}')
    if result.stderr:
        print(f'[nifti-mesh] {what} stderr: {result.stderr}')


def _mesh_response(path: Path, filename: str) -> FileResponse:
    return FileResponse(str(path), media_type='application/octet-stream', filename=filename,
                        headers={'Cache-Control': 'no-store'})


@router.get('/subjects/{subject_id}/nifti-mesh')
def nifti_mesh(
    subject_id: str,
    path: str,
    mode: Optional[str] = Query(None, pattern='^(iso|labels|label)$'),
    iso: Optional[float] = Query(None, allow_inf_nan=False),
    labels: Optional[str] = Query(None, pattern=r'^\d{1,5}(,\d{1,5}){0,255}$'),
    label: Optional[int] = Query(None, ge=1),
    smooth: Optional[int] = Query(None, ge=0, le=100),
    reduce: Optional[float] = Query(None, gt=0, le=1),
    largest: Optional[int] = Query(None, ge=0, le=1),
    fill: Optional[int] = Query(None, ge=0, le=1),
):
    """Convert a NIfTI volume to an OBJ mesh via nii2mesh, with disk caching.

    Without ``mode`` this is the legacy single-mesh call (``-i m -l 0 -r 0.15 -s 20``).
    ``mode=iso&iso=<raw value>`` meshes the isosurface at ``iso``; ``mode=labels``
    returns a JSON manifest with one mesh per label (``nii2mesh -a``), and
    ``mode=label&label=N`` serves one of those meshes. ``smooth``/``reduce``/``largest``/``fill``
    (fill interior bubbles) tune nii2mesh. Float maps keep their values (no int16 truncation) and the cache
    key covers the full relative path, mtime and every parameter.
    """
    root = _safe_subject_root(subject_id)
    target = str(safe_join(root, path))  # NUL / absolute / traversal -> 400
    if not any(target.endswith(ext) for ext in ('.nii', '.nii.gz', '.mgz')):
        raise HTTPException(status_code=400, detail='File type not allowed')
    if not os.path.isfile(target):
        raise HTTPException(status_code=404, detail='File not found')
    if mode == 'iso' and iso is None:
        raise HTTPException(status_code=400, detail='mode=iso needs iso')
    if labels is not None:
        ids = [int(x) for x in labels.split(',')]
        if len(ids) > MESH_MAX_LABELS or max(ids) > MESH_MAX_LABEL_VALUE:
            raise HTTPException(status_code=422, detail=f'labels: at most {MESH_MAX_LABELS} ids, each <= {MESH_MAX_LABEL_VALUE}')
    if mode == 'label' and label is not None and label > MESH_MAX_LABEL_VALUE:
        raise HTTPException(status_code=422, detail='label too large')
    if mode == 'label' and label is None:
        raise HTTPException(status_code=400, detail='mode=label needs label')

    nii2mesh_cmd = _nii2mesh_command()
    if not nii2mesh_cmd:
        raise HTTPException(status_code=503, detail=NII2MESH_MISSING)

    sp = SubjectPaths(subject_id)
    cache_dir = sp.cache / 'mesh'
    cache_dir.mkdir(parents=True, exist_ok=True)

    base_name = mesh_base_name(os.path.basename(target))
    st = os.stat(target)
    smooth_v = MESH_DEFAULT_SMOOTH if smooth is None else smooth
    reduce_v = MESH_DEFAULT_REDUCE if reduce is None else reduce
    largest_v = MESH_DEFAULT_LARGEST if largest is None else largest
    fill_v = 0 if fill is None else fill
    params: dict = {'mode': 'iso' if mode in (None, 'iso') else 'labels', 'smooth': smooth_v,
                    'reduce': reduce_v, 'largest': largest_v}
    if mode in (None, 'iso'):
        params['iso'] = 'm' if iso is None else iso
        params['fill'] = fill_v  # per-label meshes never fill
    else:
        params['labels'] = labels
    key = mesh_cache_key(os.path.relpath(target, root), st.st_mtime_ns, st.st_size, params)

    def cached_response() -> Optional[Response]:
        if mode in (None, 'iso'):
            if cache_path.exists():
                return _mesh_response(cache_path, cache_name)
            return None
        manifest_file = label_dir / 'manifest.json'
        if mode == 'label':
            hit = label_dir / f'{label}.obj'
            if hit.is_file():
                return _mesh_response(hit, f'{base_name}_{label}.obj')
            if manifest_file.is_file():  # label set already computed: this label has no surface
                raise HTTPException(status_code=404, detail='Label has no surface')
            return None
        if manifest_file.is_file():
            return Response(content=manifest_file.read_text(), media_type='application/json',
                            headers={'Cache-Control': 'no-store'})
        return None

    cache_name = f'{base_name}.obj'
    cache_path = cache_dir / f'{base_name}.{key}.obj'
    label_dir = cache_dir / f'{base_name}.{key}.labels'
    hit_response = cached_response()
    if hit_response is not None:
        return hit_response

    # One generation per cache key: identical concurrent requests wait, then hit the cache.
    with _mesh_locks[hash(key) % len(_mesh_locks)]:
        hit_response = cached_response()
        if hit_response is not None:
            return hit_response
        return _generate_mesh(
            mode=mode, label=label, iso=iso, labels=labels, target=target, path=path, subject_id=subject_id,
            nii2mesh_cmd=nii2mesh_cmd, cache_dir=cache_dir, cache_path=cache_path, cache_name=cache_name,
            label_dir=label_dir, base_name=base_name, key=key, smooth_v=smooth_v, reduce_v=reduce_v,
            largest_v=largest_v, fill_v=fill_v,
        )


def _generate_mesh(*, mode, label, iso, labels, target, path, subject_id, nii2mesh_cmd, cache_dir, cache_path,
                   cache_name, label_dir, base_name, key, smooth_v, reduce_v, largest_v, fill_v):
    import tempfile
    temp_dir = tempfile.mkdtemp()
    part_files: list[str] = []

    def part_file(directory) -> str:
        fd, name = tempfile.mkstemp(suffix='.part.obj', dir=str(directory))
        os.close(fd)
        part_files.append(name)
        return name

    try:
        # int16 only for integer data (today's argv); float maps and .mgz stay float32.
        suffix = None
        if mode is None and not _is_float_map(target):
            datatype, suffix = 'int16', '_int16'
        elif mode is None or (mode == 'iso' and not target.endswith(('.nii', '.nii.gz'))):
            datatype, suffix = 'float32', '_float32'
        if suffix is None:
            nii2mesh_input = target  # nii2mesh reads float NIfTI natively; label masks are cropped from it directly
        else:
            nii2mesh_input = os.path.join(temp_dir, f'{base_name}{suffix}.nii.gz')
            try:
                convert_result = subprocess.run(
                    ['mrconvert', target, nii2mesh_input, '-datatype', datatype],
                    check=True, capture_output=True, text=True, timeout=60,
                )
                if convert_result.stderr:
                    print(f'[nifti-mesh] mrconvert stderr: {convert_result.stderr}')
            except subprocess.CalledProcessError as e:
                print(f'[nifti-mesh] mrconvert failed: {e.stderr or e.stdout or str(e)}')
                raise HTTPException(status_code=500, detail=f'mrconvert failed: {e.stderr or e.stdout or str(e)}')

        if mode in (None, 'iso'):
            iso_arg = 'm' if iso is None else format(iso, '.9g')
            tmp_out = part_file(cache_dir)
            _run_tool(nii2mesh_argv(nii2mesh_cmd, nii2mesh_input, tmp_out, iso=iso_arg, largest=largest_v,
                                    reduce=reduce_v, smooth=smooth_v, fill=fill_v), 120 if mode is None else 300, 'nii2mesh')
            if not os.path.getsize(tmp_out):
                raise HTTPException(status_code=500, detail='nii2mesh produced no output')
            os.replace(tmp_out, cache_path)
            return _mesh_response(cache_path, cache_name)

        wanted = [int(x) for x in labels.split(',')] if labels else _label_values(target)
        masks = crop_label_masks(target, wanted, Path(temp_dir))
        label_dir.mkdir(parents=True, exist_ok=True)

        def mesh_one(n: int) -> Optional[int]:
            out = part_file(label_dir)
            _run_tool(nii2mesh_argv(nii2mesh_cmd, str(masks[n]), out, iso='0.5', largest=largest_v,
                                    reduce=reduce_v, smooth=smooth_v), 300, 'nii2mesh')
            if os.path.getsize(out) > 0:
                os.replace(out, label_dir / f'{n}.obj')
                return n
            return None

        with ThreadPoolExecutor(max_workers=max(1, min(4, os.cpu_count() or 1))) as pool:
            produced = sorted(n for n in pool.map(mesh_one, sorted(masks)) if n is not None)
        manifest = {'labels': [
            {'label': n, 'url': f'/subjects/{subject_id}/nifti-mesh?' + urlencode(
                {'path': path, 'mode': 'label', 'label': n, 'smooth': smooth_v, 'reduce': repr(reduce_v),
                 'largest': largest_v, **({'labels': labels} if labels else {})})}
            for n in produced]}
        # Atomic: a concurrent reader sees no manifest or the whole one, never a partial file.
        tmp_manifest = part_file(label_dir)
        Path(tmp_manifest).write_text(json.dumps(manifest))
        os.replace(tmp_manifest, label_dir / 'manifest.json')
        if mode == 'label':
            hit = label_dir / f'{label}.obj'
            if not hit.is_file():
                raise HTTPException(status_code=404, detail='Label has no surface')
            return _mesh_response(hit, f'{base_name}_{label}.obj')
        return Response(content=json.dumps(manifest), media_type='application/json',
                        headers={'Cache-Control': 'no-store'})
    finally:
        for name in part_files:
            try:
                os.unlink(name)
            except FileNotFoundError:
                pass
        shutil.rmtree(temp_dir, ignore_errors=True)


@router.get('/subjects/{subject_id}/skin-mesh')
def skin_mesh(subject_id: str, path: str):
    """Generate an outer-skin surface mesh from the original (not skull-stripped) T1w.

    Pipeline (SimpleITK): N4 bias correction -> Otsu head/air threshold -> largest
    connected component -> morphological closing (seals nostrils/ears) -> cavity
    filling. nii2mesh then produces a PLY. Results are cached under
    processed/cache/skin/.

    Thin wrapper over ``..services.mesh._build_skin_mesh`` (which holds the
    verbatim pipeline); only constructs ``sp``/``root`` exactly as the
    original handler did and wraps the resulting path in a ``FileResponse``.
    """
    sp = SubjectPaths(subject_id)
    root = Path(_safe_subject_root(subject_id))
    mesh_cache_path = _build_skin_mesh(sp, root, path)
    return FileResponse(
        str(mesh_cache_path), media_type='application/octet-stream', filename=mesh_cache_path.name,
        headers={'Cache-Control': 'no-store'},
    )


@router.post('/subjects/{subject_id}/split-lesion')
def split_lesion(subject_id: str, path: str):
    """Split a multi-label lesion mask into per-region binary masks (value=1)."""
    root = _safe_subject_root(subject_id)
    target = str(safe_join(root, path))
    if not any(target.endswith(ext) for ext in ('.nii', '.nii.gz')):
        raise HTTPException(status_code=400, detail='File type not allowed')
    if not os.path.isfile(target):
        raise HTTPException(status_code=404, detail='File not found')

    sp = SubjectPaths(subject_id)
    output_dir = sp.segmentations / 'lesion'
    output_dir.mkdir(parents=True, exist_ok=True)

    try:
        return {'created': split_lesion_regions(Path(target), output_dir, subject_id)}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f'Failed to split lesion mask: {str(e)}')
