import asyncio
import json
import time
from typing import List, Optional

from fastapi import APIRouter, HTTPException, Query, Request
from ..services.run_history import read_history
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

from ..models import StartRunRequest, MultiSubjectRunRequest
from ..core import (
    MENU, start_run, get_run_status,
    get_module_options, RUN_LOGS, LOG_LOCK,
    cancel_run, skip_module, start_multi_subject_run,
    get_module_options_multi_subject, system_dependency_status, _run_log_path,
    RUNS, RUN_LOCK, get_module_time_averages, CONVERSIONS,
)
from ..modules import MODULE_EXECUTORS
from ..errors import ensure_docker_for_modules
from ..services.dependency_uninstall import ACTIVE_RUN_STATES
from ..modules.params import validate_module_options


def _validate_options(module_options):
    try:
        validate_module_options(module_options)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


router = APIRouter()

@router.get("/menu")
def menu():
    items = []
    for i, (label, mods) in enumerate(MENU):
        # A group is available only if all underlying modules have executors
        availability = [m in MODULE_EXECUTORS for m in mods]
        items.append({
            "index": i + 1,
            "label": label,
            "modules": mods,
            "available": all(availability),
            "available_modules": {m: (m in MODULE_EXECUTORS) for m in mods},
        })
    return {"menu": items}

@router.post("/run")
def run(req: StartRunRequest):
    _validate_options(req.selection.module_options)
    ensure_docker_for_modules(req.selection.modules)
    run_id = start_run(
        req.selection.subject_id,
        req.selection.modules,
        req.selection.algorithm,
        req.selection.module_options or {},
    )
    return {"run_id": run_id}

@router.get("/run/{run_id}")
def run_status(run_id: str):
    return get_run_status(run_id)

class RunStatusBatchRequest(BaseModel):
    run_ids: List[str]

@router.post("/runs/status")
def run_status_batch(req: RunStatusBatchRequest):
    """Return statuses for multiple tracked runs in one request."""
    statuses = []
    seen = set()
    for run_id in req.run_ids:
        if not run_id or run_id in seen:
            continue
        seen.add(run_id)
        data = get_run_status(run_id)
        statuses.append(data)
    return {"runs": statuses}

@router.get("/runs/history")
def runs_history(limit: int = Query(50, ge=1, le=500)):
    """Finished runs (done/failed/cancelled) across subjects, newest first."""
    return {"runs": read_history(limit)}

@router.get("/runs/active")
def active_runs():
    """Get all active runs (running + queued) for persistence across page refreshes."""
    active = []

    with RUN_LOCK:
        for run_id, run_data in RUNS.items():
            status = run_data.get('status')
            if status in ('queued', 'running'):
                run_info = {
                    'run_id': run_id,
                    'status': status,
                    'subject': run_data.get('subject'),
                    'modules': run_data.get('modules', []),
                    'algorithm': run_data.get('algorithm'),
                    'module_progress': run_data.get('module_progress', [])
                }

                # Add queue position for queued runs
                if status == 'queued':
                    position = 0
                    for rid, rdata in RUNS.items():
                        if rdata.get('status') == 'queued':
                            if rid == run_id:
                                break
                            position += 1
                    run_info['queue_position'] = position + 1

                # Add elapsed time for running runs
                if status == 'running' and 'started' in run_data:
                    run_info['elapsed'] = time.time() - run_data['started']

                run_info['module_time_averages'] = get_module_time_averages()

                active.append(run_info)

    return {'active_runs': active}

@router.post('/run/{run_id}/cancel')
def run_cancel(run_id: str):
    ok = cancel_run(run_id)
    if not ok:
        raise HTTPException(status_code=400, detail='Cannot cancel run (not found or not running)')
    return {"status": "cancelling"}

@router.post('/run/{run_id}/module/{module_name}/skip')
def run_module_skip(run_id: str, module_name: str):
    """Skip a single module within a run without affecting sibling modules."""
    ok = skip_module(run_id, module_name)
    if not ok:
        raise HTTPException(status_code=400, detail='Cannot skip module (run/module not found or not active)')
    return {"status": "skipping"}

# "review" (DICOM import awaiting confirmation) is non-terminal: a later "completed" must still stream
_RUN_ACTIVE_STATUSES = ACTIVE_RUN_STATES | {"review"}

@router.get('/runs/stream')
async def stream_runs(request: Request):
    """Push run-status updates over SSE instead of making the frontend poll on an interval.

    A run is reported every tick until it reaches a terminal status, at which point it is
    reported exactly once more and then excluded from all further payloads on this
    connection. This guarantees a run that goes terminal faster than the tick interval
    (e.g. a module fails instantly on a missing tool binary) is still reported at least
    once, while a run the client has already seen finish and dismissed doesn't reappear.
    """
    async def event_generator():
        # Seed with runs already terminal before this connection opened, so old history
        # from earlier in the session isn't re-announced (only genuinely active runs
        # should "restore" on a fresh connection).
        with RUN_LOCK:
            reported_terminal = {
                rid for rid, rdata in RUNS.items()
                if rdata.get('status') not in _RUN_ACTIVE_STATUSES
            }
        last_payload: Optional[str] = None
        while True:
            if await request.is_disconnected():
                break
            with RUN_LOCK:
                pending_ids = [rid for rid in RUNS.keys() if rid not in reported_terminal]
            payload = []
            for rid in pending_ids:
                data = get_run_status(rid)
                payload.append(data)
                if data.get('status') not in _RUN_ACTIVE_STATUSES:
                    reported_terminal.add(rid)
            payload_str = json.dumps(payload, default=str, sort_keys=True)
            if payload_str != last_payload:
                last_payload = payload_str
                yield f"data: {payload_str}\n\n"
            await asyncio.sleep(0.5)
    return StreamingResponse(event_generator(), media_type='text/event-stream')

@router.get('/module/{module}/options')
def module_options(module: str, subject_id: str | None = None):
    return get_module_options(module, subject_id)

@router.get('/module/{module}/options-multi-subject')
def module_options_multi_subject(module: str):
    """Get module options filtered for multi-subject mode."""
    return get_module_options_multi_subject(module)

@router.get('/system/dependencies')
def system_dependencies():
    """Report system/tool dependencies and which modules are locked (no installs)."""
    return system_dependency_status()

@router.post("/multi-run")
def multi_subject_run(req: MultiSubjectRunRequest):
    """Start runs for multiple subjects with the same modules."""
    if not req.subject_ids:
        raise HTTPException(status_code=400, detail="At least one subject ID required")
    if not req.modules:
        raise HTTPException(status_code=400, detail="At least one module required")

    _validate_options(req.module_options)
    ensure_docker_for_modules(req.modules)
    result = start_multi_subject_run(req.subject_ids, req.modules, req.algorithm, req.module_options)
    run_ids = result.get("run_ids", [])
    auto_added_modules = result.get("auto_added_modules", {})

    if not run_ids:
        raise HTTPException(status_code=500, detail="Failed to start any runs")

    return {
        "run_ids": run_ids,
        "started_count": len(run_ids),
        "requested_count": len(req.subject_ids),
        "auto_added_modules": auto_added_modules
    }

@router.get('/run/{run_id}/logs')
async def stream_logs(run_id: str, request: Request):
    path = _run_log_path(run_id)

    async def event_generator():
        last_index = 0  # list index for conversions (in-memory), byte offset for runs (logfile)
        while True:
            # client disconnected
            if await request.is_disconnected():
                break
            # Decide "finished" BEFORE draining so lines written just before the
            # run ended are still sent. DICOM conversions (in-memory logs) keep
            # streaming until the client leaves.
            with RUN_LOCK:
                run_data = RUNS.get(run_id)
                finished = (
                    run_id not in CONVERSIONS
                    and (run_data is None or run_data.get('status') not in _RUN_ACTIVE_STATUSES)
                )
            lines = []
            with LOG_LOCK:
                in_mem = run_id in RUN_LOGS  # DICOM conversions only
                if in_mem:
                    lines = RUN_LOGS[run_id][last_index:]
                    last_index = len(RUN_LOGS[run_id])
            if not in_mem and path.exists():
                with open(path, 'rb') as f:
                    f.seek(last_index)
                    chunk = f.read()
                # Only emit whole lines while running; a partial tail is re-read next tick.
                # Once finished nothing more will be appended, so flush the tail too.
                if not finished:
                    chunk = chunk[:chunk.rfind(b'\n') + 1]
                last_index += len(chunk)
                lines = chunk.decode('utf-8', errors='replace').splitlines()
            for line in lines:
                yield f"data: {line}\n\n"
            if finished and not in_mem:
                # Terminal run, log fully drained: end the stream. The UI's EventSource
                # then fires onerror, but only reconnects while the run looks active.
                break
            await asyncio.sleep(0.5)
    return StreamingResponse(event_generator(), media_type='text/event-stream')

