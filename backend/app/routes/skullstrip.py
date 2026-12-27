"""Standalone SynthStrip skull-strip of one viewer volume (background job + status)."""
from typing import Optional

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from pathlib import Path

from ..core import check_optional_dependency
from ..modules.params import load_module_defaults, resolve_params
from ..services import synthstrip
from ..services.dependency_install import docker_cli, docker_daemon_probe
from ..utils import _safe_subject_root, safe_join

router = APIRouter()


class SkullStripRequest(BaseModel):
    source_path: str
    no_csf: Optional[bool] = None
    paediatric: Optional[bool] = None
    border: Optional[float] = Field(default=None, ge=0, le=10)


def _public(job: dict) -> dict:
    return {k: job[k] for k in ("id", "status", "log", "outputs", "error")}


@router.post('/subjects/{subject_id}/skullstrip-file')
def skullstrip_file(subject_id: str, req: SkullStripRequest):
    root = Path(_safe_subject_root(subject_id))
    src = safe_join(root, req.source_path)
    if not src.is_file():
        raise HTTPException(status_code=404, detail='Source file not found')
    if not src.name.lower().endswith(('.nii', '.nii.gz')):
        raise HTTPException(status_code=400, detail='Only NIfTI volumes can be skull-stripped')
    docker = docker_cli()
    ok, msg = docker_daemon_probe(docker)
    if not ok or docker is None:
        raise HTTPException(status_code=409, detail=f'Docker is not available ({msg or "not running"}). Check Settings > Dependencies.')
    if not check_optional_dependency('synthstrip').get('installed'):
        raise HTTPException(status_code=409, detail='SynthStrip is not installed. Install it in Settings > Dependencies.')
    explicit = {k: v for k, v in (('no_csf', req.no_csf), ('paediatric', req.paediatric), ('border', req.border)) if v is not None}
    params = resolve_params('synthstrip', {'params': explicit}, load_module_defaults('synthstrip')).values
    job = synthstrip.start_job(subject_id, root, src, docker=docker, no_csf=bool(params['no_csf']),
                               paediatric=bool(params['paediatric']), border=float(params['border']))
    return _public(job)


@router.get('/subjects/{subject_id}/skullstrip-jobs/{job_id}')
def skullstrip_job(subject_id: str, job_id: str):
    _safe_subject_root(subject_id)
    job = synthstrip.get_job(job_id)
    if not job or job['subject_id'] != subject_id:
        raise HTTPException(status_code=404, detail='Job not found')
    return _public(job)
