"""Import user files (layers, tracts, meshes, DICOM folders) into a subject.

The app is local and the backend is loopback-token protected; ``paths`` come from
the native file dialog. Files are always copied, never moved.
"""
import os
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel

from ..core import SubjectPaths
from ..utils import _safe_subject_root, safe_join

router = APIRouter()

Kind = Literal['layer', 'tract', 'mesh', 'dicom']

EXTENSIONS: dict[str, tuple[str, ...]] = {
    'layer': ('.nii.gz', '.nii', '.mgz'),
    'tract': ('.tck', '.trk'),
    'mesh': ('.obj', '.stl', '.gii', '.vtk', '.mz3', '.ply', '.off'),
}
DICOM_TIMEOUT_S = 1800
MAX_PATHS = 200


class ImportBody(BaseModel):
    paths: list[str]
    kind: Kind


def _ext_of(name: str, kind: str) -> str | None:
    lower = name.lower()
    return next((e for e in EXTENSIONS[kind] if lower.endswith(e)), None)


def _unique_dest(directory: Path, name: str) -> Path:
    """directory/name, or name_2 / name_3 ... before the (compound) extension."""
    target = directory / name
    if not target.exists():
        return target
    ext = '.nii.gz' if name.lower().endswith('.nii.gz') else Path(name).suffix
    stem = name[: len(name) - len(ext)] if ext else name
    n = 2
    while (directory / f'{stem}_{n}{ext}').exists():
        n += 1
    return directory / f'{stem}_{n}{ext}'


def _dest_dir(root: str, kind: str) -> Path:
    sp = SubjectPaths(Path(root).name)
    d = {'layer': sp.imported / 'layers', 'tract': sp.tracts / 'imported', 'mesh': sp.imported / 'meshes'}[kind]
    d.mkdir(parents=True, exist_ok=True)
    return d


def _rel(root: str, p: Path) -> str:
    return p.relative_to(Path(root)).as_posix()


def _convert_dicom(root: str, src: Path, imported: list, errors: list) -> None:
    exe = shutil.which('dcm2niix')
    if not exe:
        errors.append({'path': str(src), 'error': 'dcm2niix is not installed'})
        return
    dest = _dest_dir(root, 'layer')
    with tempfile.TemporaryDirectory(prefix='meridian_import_dcm_') as tmp:
        argv = [exe, '-z', 'y', '-b', 'n', '-f', '%d_%s', '-o', tmp, str(src)]
        try:
            proc = subprocess.run(
                argv, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                timeout=DICOM_TIMEOUT_S, check=False,
            )
        except subprocess.TimeoutExpired:
            errors.append({'path': str(src), 'error': 'dcm2niix timed out'})
            return
        except OSError as e:
            errors.append({'path': str(src), 'error': f'dcm2niix failed to start: {e}'})
            return
        files = sorted(Path(tmp).glob('*.nii.gz'))
        if proc.returncode != 0 and not files:
            tail = (proc.stdout or '').strip().splitlines()[-3:]
            errors.append({'path': str(src), 'error': f'dcm2niix failed (exit {proc.returncode}): {" ".join(tail)[:300]}'})
            return
        if not files:
            errors.append({'path': str(src), 'error': 'No DICOM series found'})
            return
        for f in files:
            target = _unique_dest(dest, f.name)
            shutil.copy2(f, target)
            imported.append({'path': _rel(root, target), 'kind': 'layer'})


@router.post('/subjects/{subject_id}/import-files')
def import_files(subject_id: str, body: ImportBody):
    root = _safe_subject_root(subject_id)
    if not body.paths:
        raise HTTPException(status_code=400, detail='No paths given')
    if len(body.paths) > MAX_PATHS:
        raise HTTPException(status_code=400, detail=f'Too many paths (max {MAX_PATHS})')
    imported: list[dict] = []
    errors: list[dict] = []
    for raw in body.paths:
        if '\x00' in raw or not os.path.isabs(raw) or '..' in Path(raw).parts:
            errors.append({'path': raw, 'error': 'Path must be absolute and free of ".."'})
            continue
        src = Path(raw)
        if body.kind == 'dicom':
            if not src.is_dir():
                errors.append({'path': raw, 'error': 'Not a directory'})
                continue
            _convert_dicom(root, src, imported, errors)
            continue
        if not src.is_file():
            errors.append({'path': raw, 'error': 'File not found'})
            continue
        if not _ext_of(src.name, body.kind):
            errors.append({'path': raw, 'error': f'Unsupported file type (expected {", ".join(EXTENSIONS[body.kind])})'})
            continue
        try:
            target = _unique_dest(_dest_dir(root, body.kind), src.name)
            shutil.copy2(src, target)
        except OSError as e:
            errors.append({'path': raw, 'error': f'Copy failed: {e}'})
            continue
        imported.append({'path': _rel(root, target), 'kind': body.kind})
    return {'imported': imported, 'errors': errors}


@router.post('/subjects/{subject_id}/import-upload')
def import_upload(subject_id: str, kind: Kind = Form(...), files: list[UploadFile] = File(...)):
    """Browser fallback: same as import-files but with uploaded bytes (no DICOM)."""
    root = _safe_subject_root(subject_id)
    if kind == 'dicom':
        raise HTTPException(status_code=400, detail='DICOM folders cannot be uploaded')
    imported: list[dict] = []
    errors: list[dict] = []
    for up in files:
        name = os.path.basename((up.filename or '').replace('\\', '/'))
        if not name or name.startswith('.'):
            errors.append({'path': up.filename or '', 'error': 'Invalid file name'})
            continue
        if not _ext_of(name, kind):
            errors.append({'path': name, 'error': f'Unsupported file type (expected {", ".join(EXTENSIONS[kind])})'})
            continue
        target = _unique_dest(_dest_dir(root, kind), name)
        try:
            with open(target, 'wb') as out:
                shutil.copyfileobj(up.file, out, 1024 * 1024)
        except OSError as e:
            target.unlink(missing_ok=True)
            errors.append({'path': name, 'error': f'Write failed: {e}'})
            continue
        imported.append({'path': _rel(root, target), 'kind': kind})
    return {'imported': imported, 'errors': errors}


@router.get('/subjects/{subject_id}/imported-mesh')
def imported_mesh(subject_id: str, path: str):
    """Serve an imported mesh so the viewer can load it (nifti-file only serves volumes/tracts)."""
    root = _safe_subject_root(subject_id)
    target = safe_join(root, path)
    base = (SubjectPaths(subject_id).imported / 'meshes').resolve()
    if not _ext_of(target.name, 'mesh') or not Path(os.path.normpath(target)).is_relative_to(base):
        raise HTTPException(status_code=400, detail='Not an imported mesh')
    if not target.is_file():
        raise HTTPException(status_code=404, detail='File not found')
    return FileResponse(str(target), media_type='application/octet-stream', headers={'Cache-Control': 'no-store'})
