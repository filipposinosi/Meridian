"""Generic mesh generation and format conversion.

Extracted verbatim from ``app/routes/main.py``. Four separate future route
clusters (mesh viewer, parcellation, tract conversion, scene export) use
these helpers, which is why they live here rather than in any single
sibling route module.

``_build_skin_mesh`` is the shared skin-generation core behind the
``/subjects/{id}/skin-mesh`` route handler in ``app/routes/mesh_viewer.py``
*and* the ``_layer_mesh_for_export`` helper that remains in
``app/routes/main.py`` (export-scene cluster), which needs the same pipeline
without calling back into a route handler (that would create a forbidden
routes-to-routes import). Both call sides import ``_build_skin_mesh``
straight from this module — the same pattern as ``_warp_to_mni_core`` in
``services/registration.py`` (Wave 3b). Like that precedent, this service
raises ``fastapi.HTTPException`` with the exact status codes the original
handler produced, so both callers preserve behavior.
"""
from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
from pathlib import Path
from typing import Optional, cast

from fastapi import HTTPException
import nibabel as nib
from nibabel.spatialimages import SpatialImage
import numpy as np

from ..core import SubjectPaths
from ..utils import safe_join
from .tool_paths import TOOL_PATHS


NII2MESH_MISSING = ("nii2mesh not installed. Install it on the host (see Settings > Dependencies > nii2mesh: "
                    "https://github.com/neurolabusc/nii2mesh) and make sure it is on your PATH.")


def _nii2mesh_command() -> Optional[str]:
    """Prefer the tools directory version over PATH to avoid demo version."""
    tool = TOOL_PATHS.installed_tool('nii2mesh')
    if tool is not None:
        for relative in ('src/nii2mesh', 'nii2mesh'):
            executable = tool / relative
            if executable.is_file() and os.access(executable, os.X_OK):
                return str(executable)
    return shutil.which('nii2mesh')


# ---------------------------------------------------------------------------
# /nifti-mesh v2 helpers (iso / per-label glass meshes)
# ---------------------------------------------------------------------------

# Today's /nifti-mesh command: ``-i m -l 0 -r 0.15 -s 20``. Requests that name no
# new parameter must keep producing exactly this argv.
MESH_DEFAULT_REDUCE = 0.15
MESH_DEFAULT_SMOOTH = 20
MESH_DEFAULT_LARGEST = 0
MESH_MAX_LABELS = 256
MESH_MAX_LABEL_VALUE = 65535
_NII_EXTS = ('.nii.gz', '.nii', '.mgz')


def mesh_base_name(name: str) -> str:
    for ext in _NII_EXTS:
        if name.endswith(ext):
            return name[:-len(ext)]
    return name


def mesh_cache_key(rel_path: str, mtime_ns: int, size: int, params: dict) -> str:
    """Cache key over the full relative path, file mtime/size and every mesh parameter.

    The old key was the basename only, so equal names in different folders (or
    different parameters) collided.
    """
    blob = json.dumps(
        {'v': 2, 'path': rel_path.replace(os.sep, '/'), 'mtime_ns': int(mtime_ns), 'size': int(size), 'params': params},
        sort_keys=True, separators=(',', ':'),
    )
    return hashlib.sha1(blob.encode('utf-8')).hexdigest()[:16]


def nii2mesh_argv(cmd: str, src: str, out: str, *, iso: str = 'm', largest: int = MESH_DEFAULT_LARGEST,
                  reduce: float = MESH_DEFAULT_REDUCE, smooth: int = MESH_DEFAULT_SMOOTH,
                  fill: int = 0) -> list[str]:
    """Isosurface argv (list, never a shell string). Defaults reproduce the legacy command.

    ``fill=1`` adds ``-b 1`` (fill interior bubbles: an outer shell without inner cavities).
    """
    argv = [cmd, src, '-i', iso, '-l', str(int(largest)), '-r', format(reduce, 'g'), '-s', str(int(smooth))]
    if fill:
        argv += ['-b', '1']
    return argv + [out]


def crop_label_masks(target: str, labels: list[int], work_dir: Path, pad: int = 2) -> dict[int, Path]:
    """Write one binary NIfTI per label, cropped to its bounding box (+``pad`` voxels).

    nii2mesh pre-smoothing cost scales with the volume, so per-label crops are much
    faster than one full-size run per label (and ``nii2mesh -a`` segfaults on some
    grid sizes, e.g. 197x256x256 FreeSurfer volumes, in v1.0.20240904). The affine
    is shifted so each mesh stays in the original world space. Labels with no voxels
    are skipped.
    """
    import nibabel as nib
    from nibabel.spatialimages import SpatialImage
    import numpy as np
    from scipy import ndimage

    img = cast(SpatialImage, nib.load(target))
    data = np.rint(np.asanyarray(img.dataobj)).astype(np.int32)
    slices = ndimage.find_objects(data, max_label=max(labels))
    out: dict[int, Path] = {}
    for n in labels:
        box = slices[n - 1] if 0 < n <= len(slices) else None
        if box is None:
            continue
        lo = [max(0, s.start - pad) for s in box[:3]]
        hi = [min(dim, s.stop + pad) for s, dim in zip(box[:3], data.shape[:3])]
        crop = tuple(slice(l, h) for l, h in zip(lo, hi))
        mask = (data[crop] == n).astype(np.uint8)
        affine = img.affine.copy()
        affine[:3, 3] = img.affine[:3, :3] @ np.asarray(lo, float) + img.affine[:3, 3]
        path = work_dir / f'label_{n}.nii.gz'
        nib.save(nib.Nifti1Image(mask, affine), str(path))
        out[n] = path
    return out


def is_float_map(target: str) -> bool:
    """True when the volume holds non-integer values (e.g. a 0..1 probability map).

    ``mrconvert -datatype int16`` rounds those to 0/1, so they must stay float.
    Integer dtypes and integer-valued float masks keep today's int16 conversion.
    """
    try:
        img = cast(SpatialImage, nib.load(target))
        if np.dtype(img.get_data_dtype()).kind in 'iub':
            return False
        data = np.asanyarray(img.dataobj)
        data = data[np.isfinite(data)]
        return bool(data.size and not np.array_equal(data, np.round(data)))
    except Exception:
        return False


def _run_nii2mesh_obj(target: Path, work_dir: Path) -> tuple[Optional[Path], str]:
    """Meshify a volume with nii2mesh into work_dir. Returns (obj_path|None, error_msg).

    Integer volumes keep int16 pre-conversion; non-integer float maps stay
    float32 so 0..1 values are not rounded to zero before marching cubes.
    """
    nii2mesh_cmd = _nii2mesh_command()
    if not nii2mesh_cmd:
        return None, 'nii2mesh not installed'

    base_name = target.name
    for ext in ('.nii.gz', '.nii', '.mgz'):
        if base_name.lower().endswith(ext):
            base_name = base_name[:-len(ext)]
            break

    use_float = is_float_map(str(target))
    datatype, suffix = ('float32', '_float32') if use_float else ('int16', '_int16')
    temp_input = work_dir / f'{base_name}{suffix}.nii.gz'
    out_obj = work_dir / f'{base_name}.obj'

    def _cleanup() -> None:
        # Only remove files created here; work_dir belongs to the caller.
        temp_input.unlink(missing_ok=True)
        out_obj.unlink(missing_ok=True)

    try:
        convert_result = subprocess.run(
            ['mrconvert', str(target), str(temp_input), '-datatype', datatype],
            check=True, capture_output=True, text=True, timeout=120,
        )
    except subprocess.TimeoutExpired:
        _cleanup()
        return None, 'mrconvert timed out'
    except subprocess.CalledProcessError as e:
        _cleanup()
        return None, f'mrconvert failed: {(e.stderr or e.stdout or str(e)).strip()[-300:]}'

    try:
        subprocess.run(
            [nii2mesh_cmd, str(temp_input), '-i', 'm', '-l', '0', '-r', '0.15', '-s', '20', str(out_obj)],
            check=True, capture_output=True, text=True, timeout=300,
        )
    except subprocess.TimeoutExpired:
        _cleanup()
        return None, 'nii2mesh timed out'
    except subprocess.CalledProcessError as e:
        _cleanup()
        return None, f'nii2mesh failed: {(e.stderr or e.stdout or str(e)).strip()[-300:]}'

    if not out_obj.exists():
        _cleanup()
        return None, 'nii2mesh produced no output'
    return out_obj, ''


def _parse_ply_mesh(path: Path) -> tuple[np.ndarray, np.ndarray]:
    """Minimal PLY parser (ascii + binary little/big endian) for triangle meshes."""
    data = path.read_bytes()
    hdr_end = data.find(b'end_header')
    if hdr_end == -1:
        raise ValueError('PLY missing end_header')
    # include the newline after end_header
    hdr_end = data.find(b'\n', hdr_end)
    if hdr_end == -1:
        raise ValueError('PLY header not terminated')
    h_text = data[:hdr_end].decode('ascii', errors='replace')
    fmt = 'ascii' if 'format ascii' in h_text else ('binary_big_endian' if 'binary_big_endian' in h_text else 'binary_little_endian')
    import re as _re
    mv = _re.search(r'element vertex\s+(\d+)', h_text)
    mf = _re.search(r'element face\s+(\d+)', h_text)
    n_verts = int(mv.group(1)) if mv else 0
    n_faces = int(mf.group(1)) if mf else 0
    rest = data[hdr_end + 1:]
    if fmt == 'ascii':
        lines = rest.decode('ascii', errors='replace').strip().splitlines()
        verts = []
        for i in range(n_verts):
            parts = lines[i].split()
            verts.append((float(parts[0]), float(parts[1]), float(parts[2])))
        faces = []
        for i in range(n_faces):
            parts = lines[n_verts + i].split()
            if int(parts[0]) < 3:
                continue
            idx = [int(x) for x in parts[1:]]
            for k in range(1, len(idx) - 1):
                faces.append((idx[0], idx[k], idx[k + 1]))
        V = np.asarray(verts, dtype=np.float32).reshape(-1, 3)
        F = np.asarray(faces, dtype=np.uint32).reshape(-1, 3) if faces else np.zeros((0, 3), dtype=np.uint32)
        return V, F
    else:
        le = fmt == 'binary_little_endian'
        endian = '<' if le else '>'
        v_bytes = n_verts * 12
        v_arr = np.frombuffer(rest[:v_bytes], dtype=np.dtype(endian + 'f4')).reshape(n_verts, 3).astype(np.float32)
        off = v_bytes
        faces = []
        # Parse faces as little/big endian list property without relying on memoryview slicing quirks
        pos = off
        for _ in range(n_faces):
            if pos >= len(rest):
                break
            n = rest[pos]; pos += 1
            if n < 3:
                pos += n * 4
                continue
            # read n int32
            idx = np.frombuffer(rest[pos:pos + n * 4], dtype=np.dtype(endian + 'i4')).astype(np.int64).tolist()
            pos += n * 4
            for k in range(1, len(idx) - 1):
                faces.append((int(idx[0]), int(idx[k]), int(idx[k + 1])))
        F = np.asarray(faces, dtype=np.uint32).reshape(-1, 3) if faces else np.zeros((0, 3), dtype=np.uint32)
        return v_arr, F


def _parse_stl_mesh(path: Path) -> tuple[np.ndarray, np.ndarray]:
    """Minimal STL parser (binary + ascii)."""
    data = path.read_bytes()
    # ascii STL starts with solid and contains facet
    if data[:5].lower() == b'solid' and b'facet' in data[:800].lower():
        text = data.decode('ascii', errors='replace')
        verts: list[tuple[float, float, float]] = []
        vert_map: dict[tuple[float, float, float], int] = {}
        faces: list[tuple[int, int, int]] = []
        import re as _re
        # each facet has 3 vertices
        for m in _re.finditer(r'vertex\s+([^\n]+)', text, flags=_re.IGNORECASE):
            parts = m.group(1).split()
            key = (float(parts[0]), float(parts[1]), float(parts[2]))
            if key not in vert_map:
                vert_map[key] = len(verts); verts.append(key)
        # ascii facet grouping: every 3 vertices is a triangle
        vlist = list(vert_map.keys())
        # re-parse facets as triangles
        facets = _re.findall(r'facet[\s\S]*?endfacet', text, flags=_re.IGNORECASE)
        for fac in facets:
            vs = _re.findall(r'vertex\s+([^\n]+)', fac, flags=_re.IGNORECASE)
            if len(vs) != 3:
                continue
            tri = []
            for s in vs:
                p = s.split(); key = (float(p[0]), float(p[1]), float(p[2]))
                tri.append(vert_map[key])
            faces.append(tuple(tri))  # type: ignore
        V = np.asarray(vlist, dtype=np.float32).reshape(-1, 3) if vlist else np.zeros((0, 3), dtype=np.float32)
        F = np.asarray(faces, dtype=np.uint32).reshape(-1, 3) if faces else np.zeros((0, 3), dtype=np.uint32)
        return V, F
    # binary STL: 80 header + u32 count + 50*count
    if len(data) < 84:
        return np.zeros((0, 3), dtype=np.float32), np.zeros((0, 3), dtype=np.uint32)
    count = int.from_bytes(data[80:84], 'little')
    verts = []
    vert_map = {}
    faces = []
    off = 84
    for _ in range(count):
        if off + 50 > len(data):
            break
        # normal (12) + 3 verts (36) + attr (2)
        v0 = np.frombuffer(data[off + 12:off + 24], dtype='<f4').tolist()
        v1 = np.frombuffer(data[off + 24:off + 36], dtype='<f4').tolist()
        v2 = np.frombuffer(data[off + 36:off + 48], dtype='<f4').tolist()
        tri = []
        for v in (v0, v1, v2):
            key = tuple(float(x) for x in v)  # type: ignore
            if key not in vert_map:
                vert_map[key] = len(verts); verts.append(key)
            tri.append(vert_map[key])
        faces.append(tuple(tri))  # type: ignore
        off += 50
    V = np.asarray(verts, dtype=np.float32).reshape(-1, 3) if verts else np.zeros((0, 3), dtype=np.float32)
    F = np.asarray(faces, dtype=np.uint32).reshape(-1, 3) if faces else np.zeros((0, 3), dtype=np.uint32)
    return V, F


def _parse_any_mesh(path: Path) -> tuple[np.ndarray, np.ndarray]:
    low = path.suffix.lower()
    # handle .nii.gz double suffix case already excluded
    name_low = path.name.lower()
    if name_low.endswith('.ply'):
        return _parse_ply_mesh(path)
    if name_low.endswith('.stl'):
        return _parse_stl_mesh(path)
    # vtk/gii etc. fall back to obj parser attempt
    return _parse_obj_mesh(path)


def _parse_obj_mesh(path: Path) -> tuple[np.ndarray, np.ndarray]:
    """Minimal OBJ parser: vertices (N,3) float32 and triangle indices (M,3) uint32.
    Handles v/x/y/z lines, f tokens with texture/normal separators and negative ids."""
    verts: list[tuple[float, float, float]] = []
    faces: list[tuple[int, int, int]] = []
    with open(path, 'r', errors='replace') as fh:
        for line in fh:
            if line.startswith('v '):
                parts = line.split()
                try:
                    verts.append((float(parts[1]), float(parts[2]), float(parts[3])))
                except (IndexError, ValueError):
                    continue
            elif line.startswith('f '):
                parts = line.split()[1:]
                idx: list[int] = []
                nv = len(verts)
                for tok in parts:
                    head = tok.split('/')[0]
                    try:
                        i = int(head)
                    except ValueError:
                        continue
                    idx.append(i - 1 if i > 0 else nv + i)
                for k in range(1, len(idx) - 1):  # fan-triangulate polygons
                    faces.append((idx[0], idx[k], idx[k + 1]))
    V = np.asarray(verts, dtype=np.float32).reshape(-1, 3)
    F = np.asarray(faces, dtype=np.uint32).reshape(-1, 3)
    keep = (F[:, 0] != F[:, 1]) & (F[:, 1] != F[:, 2]) & (F[:, 0] != F[:, 2])
    F = F[keep]
    return V, F


def _write_stl_binary(path: Path, V: np.ndarray, F: np.ndarray) -> None:
    v = V[F]
    fn = np.cross(v[:, 1] - v[:, 0], v[:, 2] - v[:, 0])
    norm = np.linalg.norm(fn, axis=1, keepdims=True)
    norm[norm == 0] = 1.0
    fn = (fn / norm).astype('<f4')
    rec = np.zeros(F.shape[0], dtype=np.dtype([
        ('normal', '<f4', (3,)), ('a', '<f4', (3,)), ('b', '<f4', (3,)),
        ('c', '<f4', (3,)), ('attr', '<u2'),
    ]))
    rec['normal'] = fn
    rec['a'], rec['b'], rec['c'] = v[:, 0].astype('<f4'), v[:, 1].astype('<f4'), v[:, 2].astype('<f4')
    with open(path, 'wb') as fh:
        fh.write(b'\0' * 80)
        fh.write(np.uint32(F.shape[0]).tobytes())
        fh.write(rec.tobytes())


def _write_ply_binary(path: Path, V: np.ndarray, F: np.ndarray) -> None:
    header = (
        'ply\n'
        'format binary_little_endian 1.0\n'
        f'element vertex {V.shape[0]}\n'
        'property float x\nproperty float y\nproperty float z\n'
        f'element face {F.shape[0]}\n'
        'property list uchar int vertex_indices\n'
        'end_header\n'
    ).encode('ascii')
    face_dt = np.dtype([('n', 'u1'), ('idx', '<i4', (3,))])
    fa = np.empty(F.shape[0], dtype=face_dt)
    fa['n'] = 3
    fa['idx'] = F.astype('<i4')
    with open(path, 'wb') as fh:
        fh.write(header)
        fh.write(V.astype('<f4').tobytes())
        fh.write(fa.tobytes())


def _write_gltf_embedded(path: Path, V: np.ndarray, F: np.ndarray) -> None:
    """Minimal glTF 2.0 (.gltf) writer: one mesh, embedded base64 buffer with
    POSITION + smooth NORMAL + indices, unlit double-sided material."""
    import base64

    v = V.astype('<f4')
    normals = np.zeros_like(v)
    p0, p1, p2 = v[F[:, 0]], v[F[:, 1]], v[F[:, 2]]
    fn = np.cross(p1 - p0, p2 - p0)
    np.add.at(normals, F[:, 0], fn)
    np.add.at(normals, F[:, 1], fn)
    np.add.at(normals, F[:, 2], fn)
    nrm = np.linalg.norm(normals, axis=1, keepdims=True)
    nrm[nrm == 0] = 1.0
    normals = (normals / nrm).astype('<f4')

    pos_bytes = v.tobytes()
    nrm_bytes = normals.tobytes()
    pad = (-len(nrm_bytes)) % 4
    idx_bytes = F.astype('<u4').tobytes()
    buffer_bytes = pos_bytes + b'\0' * 12 + nrm_bytes + b'\0' * pad + idx_bytes
    pos_len, nrm_off = len(pos_bytes), len(pos_bytes) + 12
    nrm_len = len(nrm_bytes)
    idx_off = nrm_off + nrm_len + pad

    gltf = {
        'asset': {'version': '2.0', 'generator': 'Meridian scene export'},
        'scene': 0,
        'scenes': [{'nodes': [0]}],
        'nodes': [{'mesh': 0, 'name': path.stem}],
        'meshes': [{'primitives': [{'attributes': {'POSITION': 0, 'NORMAL': 1}, 'indices': 2, 'material': 0}]}],
        'materials': [{'doubleSided': True, 'pbrMetallicRoughness': {'baseColorFactor': [0.75, 0.78, 0.85, 1.0], 'metallicFactor': 0.0, 'roughnessFactor': 0.9}}],
        'buffers': [{'uri': 'data:application/octet-stream;base64,' + base64.b64encode(buffer_bytes).decode('ascii'), 'byteLength': len(buffer_bytes)}],
        'bufferViews': [
            {'buffer': 0, 'byteOffset': 0, 'byteLength': pos_len, 'target': 34962},
            {'buffer': 0, 'byteOffset': nrm_off, 'byteLength': nrm_len, 'target': 34962},
            {'buffer': 0, 'byteOffset': idx_off, 'byteLength': len(idx_bytes), 'target': 34963},
        ],
        'accessors': [
            {'bufferView': 0, 'componentType': 5126, 'count': int(v.shape[0]), 'type': 'VEC3',
             'min': [float(x) for x in v.min(axis=0)], 'max': [float(x) for x in v.max(axis=0)]},
            {'bufferView': 1, 'componentType': 5126, 'count': int(v.shape[0]), 'type': 'VEC3'},
            {'bufferView': 2, 'componentType': 5125, 'count': int(F.size), 'type': 'SCALAR'},
        ],
    }
    import json
    with open(path, 'w') as fh:
        json.dump(gltf, fh)


def _flip_mesh_xy(V: np.ndarray) -> np.ndarray:
    """Flip X/Y to convert between RAS (NIfTI) and LPS (mesh) conventions.

    nii2mesh emits RAS world coordinates; many mesh→NIfTI converters and
    external viewers (e.g. 3D Slicer ModelToLabelMap, Blender with LPS import)
    expect LPS. Flipping X and Y (AP and LL) while keeping Z (CC) preserves
    alignment with the original T1 preprocessed when the mesh is re-voxelised.
    """
    Vf = V.copy()
    Vf[:, 0] *= -1
    Vf[:, 1] *= -1
    return Vf


def _convert_mesh_file(obj_path: Path, fmt: str, out_path: Path) -> Path:
    """Convert a cached/fresh mesh to the requested export format. Supports obj/ply/stl sources."""
    fmt = fmt.lower()
    low_src = obj_path.name.lower()
    # Fast path: same format — still need to flip XY for correct NIfTI alignment
    if low_src.endswith(f'.{fmt}') or (fmt == 'gltf' and low_src.endswith('.gltf')):
        try:
            V, F = _parse_any_mesh(obj_path)
            if V.shape[0] > 0 and F.shape[0] > 0:
                V = _flip_mesh_xy(V)
                if fmt == 'stl':
                    _write_stl_binary(out_path, V, F)
                elif fmt == 'ply':
                    _write_ply_binary(out_path, V, F)
                elif fmt == 'gltf':
                    _write_gltf_embedded(out_path, V, F)
                elif fmt == 'obj':
                    with open(out_path, 'w') as fh:
                        for x, y, z in V:
                            fh.write(f'v {x} {y} {z}\n')
                        for a, b, c in F:
                            fh.write(f'f {a+1} {b+1} {c+1}\n')
                    return out_path
                else:
                    shutil.copy(str(obj_path), str(out_path))
                return out_path
        except Exception:
            pass
        shutil.copy(str(obj_path), str(out_path))
        return out_path
    if fmt == 'obj' and low_src.endswith('.obj'):
        try:
            V, F = _parse_any_mesh(obj_path)
            if V.shape[0] > 0 and F.shape[0] > 0:
                V = _flip_mesh_xy(V)
                with open(out_path, 'w') as fh:
                    for x, y, z in V:
                        fh.write(f'v {x} {y} {z}\n')
                    for a, b, c in F:
                        fh.write(f'f {a+1} {b+1} {c+1}\n')
                return out_path
        except Exception:
            pass
        shutil.copy(str(obj_path), str(out_path))
        return out_path
    V, F = _parse_any_mesh(obj_path)
    # Apply RAS→LPS flip before writing the target format
    V = _flip_mesh_xy(V)
    if V.shape[0] == 0 or F.shape[0] == 0:
        raise ValueError('Mesh has no geometry')
    if fmt == 'stl':
        _write_stl_binary(out_path, V, F)
    elif fmt == 'ply':
        _write_ply_binary(out_path, V, F)
    elif fmt == 'gltf':
        _write_gltf_embedded(out_path, V, F)
    elif fmt == 'obj':
        # source was ply/stl — re-emit as obj
        with open(out_path, 'w') as fh:
            for x, y, z in V:
                fh.write(f'v {x} {y} {z}\n')
            for a, b, c in F:
                fh.write(f'f {a+1} {b+1} {c+1}\n')
        return out_path
    else:
        raise ValueError(f'Unsupported mesh format: {fmt}')
    return out_path


_MESH_FORMAT_EXT = {'obj': '.obj', 'stl': '.stl', 'ply': '.ply', 'gltf': '.gltf'}


def _build_skin_mesh(sp: SubjectPaths, root: Path, rel_path: str) -> Path:
    """Generate (or reuse the cached) outer-skin surface mesh for a T1w volume.

    Extracted verbatim from the ``skin_mesh`` route handler in
    ``app/routes/main.py`` (now ``app/routes/mesh_viewer.py``): N4 bias
    correction -> Otsu head/air threshold -> largest connected component ->
    morphological closing (seals nostrils/ears) -> cavity filling, then
    nii2mesh produces a PLY. Results are cached under
    ``processed/cache/skin/``.

    Takes the already-constructed ``sp``/``root`` (exactly as the handler
    constructs them) plus the subject-relative ``rel_path``, and returns the
    mesh path instead of a ``FileResponse`` — the handler wraps it, and
    ``_layer_mesh_for_export`` (export-scene cluster, still in
    ``app/routes/main.py``) uses it directly. Raises ``HTTPException`` with
    the original status codes (400 invalid path, 404 not found, 503 nii2mesh
    missing, 500 SimpleITK/scipy/segmentation failures, 504 timeout).
    """
    root_str = str(root)
    print(f"[skin-mesh] subject_id={sp.subject_id}, path={rel_path}")
    target = str(safe_join(root_str, rel_path))
    if not any(target.endswith(ext) for ext in ('.nii', '.nii.gz')):
        raise HTTPException(status_code=400, detail='File type not allowed')
    if not os.path.isfile(target):
        raise HTTPException(status_code=404, detail='File not found')

    nii2mesh_cmd = _nii2mesh_command()
    if not nii2mesh_cmd:
        raise HTTPException(status_code=503, detail=NII2MESH_MISSING)

    try:
        import SimpleITK as sitk
    except ImportError:
        raise HTTPException(status_code=500, detail='SimpleITK not available in backend environment')

    cache_dir = sp.cache / 'skin'
    cache_dir.mkdir(parents=True, exist_ok=True)

    base_name = os.path.basename(target)
    for suffix in ('.nii.gz', '.nii'):
        if base_name.endswith(suffix):
            base_name = base_name[:-len(suffix)]
            break
    # _v4: fast pipeline (no ball closings, light N4, single directional pass)
    mask_cache_path = cache_dir / f'{base_name}_v4_head_outer_mask.nii.gz'
    mesh_cache_path = cache_dir / f'{base_name}_v4_outer_skin.ply'

    source_mtime = os.path.getmtime(target)
    if mesh_cache_path.exists() and mask_cache_path.exists():
        if os.path.getmtime(mesh_cache_path) >= source_mtime and os.path.getmtime(mask_cache_path) >= source_mtime:
            print('[skin-mesh] returning cached mesh')
            return mesh_cache_path

    def build_skin_mask(src: str, dst: str) -> None:
        img = sitk.ReadImage(src, sitk.sitkFloat32)

        # Correct low-frequency T1 intensity bias before thresholding.
        # Fast variant: the bias field is ultra-low-frequency, so estimating it
        # on a strongly shrunk copy with few iterations is visually identical
        # for head/air thresholding while keeping the request interactive.
        sizes = img.GetSize()
        factor = max(1, round(max(sizes) / 48))
        shrink = [max(1, min(factor, s // 8)) for s in sizes]
        img_shrunk = sitk.Shrink(img, shrink)
        corrector = sitk.N4BiasFieldCorrectionImageFilter()
        corrector.SetMaximumNumberOfIterations([15, 15])
        corrector.Execute(img_shrunk)
        log_bias_field = corrector.GetLogBiasFieldAsImage(img)
        corrected = sitk.Divide(img, sitk.Exp(log_bias_field))

        # Foreground: head versus external air
        mask = sitk.OtsuThreshold(corrected, 0, 1, 200)
        # Keep only the head (not table, coil artefact, detached noise)
        cc = sitk.ConnectedComponent(mask, True)
        mask = sitk.RelabelComponent(cc, sortByObjectSize=True) == 1

        try:
            from scipy import ndimage
        except ImportError:
            raise HTTPException(status_code=500, detail='scipy not available in backend environment')

        def flood_solidify(head_bool):
            """Solidify: everything not reachable from the image border is interior."""
            inv_img = sitk.GetImageFromArray((~head_bool).astype(np.uint8))
            lbl = sitk.GetArrayFromImage(sitk.ConnectedComponent(inv_img, True))
            border_labels = np.unique(np.concatenate([
                lbl[0].ravel(), lbl[-1].ravel(),
                lbl[:, 0].ravel(), lbl[:, -1].ravel(),
                lbl[:, :, 0].ravel(), lbl[:, :, -1].ravel(),
            ]))
            is_outside = np.zeros(int(lbl.max()) + 1, dtype=bool)
            is_outside[border_labels] = True
            return (~is_outside[lbl]) | head_bool  # never shrink below the head

        head_arr = sitk.GetArrayFromImage(sitk.Cast(mask, sitk.sitkUInt8)).astype(bool)

        # Solidify, then directional slice-wise filling: cavities leaking to the
        # exterior through wide openings (foramen magnum, orbits...) are almost
        # always fully enclosed in at least one orthogonal slice direction, so
        # the union of per-slice fills absorbs them without slow morphological
        # closings.
        solid_arr = flood_solidify(head_arr)
        before = int(solid_arr.sum())
        for axis in range(3):
            filled = solid_arr.copy()
            for idx in range(solid_arr.shape[axis]):
                sl: list = [slice(None)] * 3
                sl[axis] = idx
                slt = tuple(sl)
                filled[slt] = ndimage.binary_fill_holes(solid_arr[slt])
            solid_arr |= filled

        # Re-solidify only if the fills actually added voxels
        if int(solid_arr.sum()) != before:
            solid_arr = flood_solidify(solid_arr)

        solid = sitk.GetImageFromArray(solid_arr.astype(np.uint8))
        solid.CopyInformation(sitk.Cast(mask, sitk.sitkUInt8))

        # Safety net for any remaining enclosed pocket (cheap reconstruction)
        solid = sitk.BinaryFillhole(solid, True)

        if int(sitk.GetArrayFromImage(solid).sum()) == 0:
            raise ValueError('segmentation produced an empty mask — is the T1w skull-stripped?')

        sitk.WriteImage(sitk.Cast(solid, sitk.sitkUInt8), dst)

    try:
        build_skin_mask(target, str(mask_cache_path))
    except Exception as e:
        raise HTTPException(status_code=500, detail=f'Skin segmentation failed: {e}')

    try:
        # -s: a few Laplacian smoothing passes for a nicer skin surface
        cmd = [nii2mesh_cmd, str(mask_cache_path), '-i', '0.5', '-b', '1', '-l', '1', '-p', '1', '-s', '20', str(mesh_cache_path)]
        result = subprocess.run(cmd, check=True, capture_output=True, text=True, timeout=300)
        print(f'[skin-mesh] ran: {" ".join(cmd)}')
    except subprocess.TimeoutExpired:
        raise HTTPException(status_code=504, detail='nii2mesh timed out')
    except subprocess.CalledProcessError as e:
        raise HTTPException(status_code=500, detail=f'nii2mesh failed: {e.stderr or e.stdout or str(e)}')

    if not mesh_cache_path.exists():
        raise HTTPException(status_code=500, detail='nii2mesh produced no output')

    print(f'[skin-mesh] success, returning {mesh_cache_path.name}')
    return mesh_cache_path
