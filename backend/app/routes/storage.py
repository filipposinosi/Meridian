import os
import shutil
from pathlib import Path
from typing import List

from fastapi import APIRouter, HTTPException

from .. import core
from ..models import StoragePurgeRequest
from ..core import InvalidSubjectId, PROJECT_ROOT, RUNS, RUN_LOCK, SubjectPaths
from ..services.dependency_uninstall import ACTIVE_RUN_STATES
from ..services.library import require_library_root

router = APIRouter()

def _iter_subjects() -> List[SubjectPaths]:
    """SubjectPaths of every subject under the library (same filtering as list_subjects).

    Raises LibraryUnavailable (HTTP 503) when the library drive is not mounted, instead of
    reporting an empty library.
    """
    root = require_library_root(core.DATA_ROOT)
    out: List[SubjectPaths] = []
    try:
        children = sorted(
            (c for c in root.iterdir()
             if c.is_dir() and c.name != PROJECT_ROOT.name and not c.name.startswith('.')),
            key=lambda c: c.name,
        )
    except FileNotFoundError:
        return []
    for child in children:
        try:
            out.append(SubjectPaths(child.name))
        except InvalidSubjectId:
            continue
    return out


def _dir_size_bytes(path: Path) -> int:
    """Recursively sum file sizes under path; returns 0 for missing paths."""
    total = 0
    if not path.exists():
        return 0
    for root, _dirs, files in os.walk(path, followlinks=False):
        for f in files:
            try:
                total += os.lstat(os.path.join(root, f)).st_size
            except OSError:
                pass
    return total


@router.get('/storage/usage')
def storage_usage():
    """Per-subject cache/tmp disk utilization across all subjects."""
    subjects = []
    total_cache = 0
    total_tmp = 0
    for sp in _iter_subjects():
        cache_bytes = _dir_size_bytes(sp.cache)
        tmp_bytes = _dir_size_bytes(sp.tmp)
        if cache_bytes == 0 and tmp_bytes == 0:
            continue
        subjects.append({
            'subject_id': sp.subject_id,
            'cache_bytes': cache_bytes,
            'tmp_bytes': tmp_bytes,
        })
        total_cache += cache_bytes
        total_tmp += tmp_bytes
    return {
        'subjects': subjects,
        'total_cache_bytes': total_cache,
        'total_tmp_bytes': total_tmp,
    }


@router.post('/storage/purge')
def storage_purge(req: StoragePurgeRequest):
    """Delete processed/cache and/or processed/tmp across all subjects."""
    targets = [t for t in dict.fromkeys(req.targets or []) if t in ('cache', 'tmp')]
    if not targets:
        raise HTTPException(status_code=400, detail='targets must be a non-empty subset of ["cache", "tmp"]')
    with RUN_LOCK:
        run_active = any(r.get('status') in ACTIVE_RUN_STATES for r in RUNS.values())
    if run_active:
        raise HTTPException(status_code=409, detail='A pipeline run is active. Wait for it to finish before clearing cache or temporary files.')
    freed_bytes = 0
    purged_subjects = 0
    for sp in _iter_subjects():
        removed_any = False
        for target in targets:
            path = sp.cache if target == 'cache' else sp.tmp
            if not path.exists():
                continue
            freed_bytes += _dir_size_bytes(path)
            shutil.rmtree(path, ignore_errors=True)
            removed_any = True
        if removed_any:
            purged_subjects += 1
    return {'freed_bytes': freed_bytes, 'purged_subjects': purged_subjects, 'targets': targets}
