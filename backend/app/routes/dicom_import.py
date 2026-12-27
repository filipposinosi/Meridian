import asyncio
import os
from typing import Dict

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

from ..core import validate_subject_id, InvalidSubjectId
from ..core import (
    start_dicom_conversion, get_conversion_status, CONV_LOGS, CONV_LOG_LOCK, CONVERSIONS, CONV_LOCK, finalize_conversion,
)

router = APIRouter()

_TERMINAL_CONVERSION_STATES = {'ok', 'error', 'skipped'}

class DicomConversionRequest(BaseModel):
    subject_id: str
    dicom_path: str

@router.post('/convert/start')
def start_convert(req: DicomConversionRequest):
    if not req.subject_id.strip():
        raise HTTPException(status_code=400, detail='subject_id required')
    try:
        validate_subject_id(req.subject_id.strip())
    except InvalidSubjectId as e:
        raise HTTPException(status_code=400, detail=str(e))
    if not req.dicom_path or not os.path.isdir(req.dicom_path):
        raise HTTPException(status_code=400, detail='dicom_path must exist')
    conv_id = start_dicom_conversion(req.subject_id.strip(), req.dicom_path)
    return {"conversion_id": conv_id}

@router.get('/convert/{conv_id}')
def conversion_status(conv_id: str):
    return get_conversion_status(conv_id)

@router.get('/convert/{conv_id}/logs')
async def conversion_logs(conv_id: str, request: Request):
    async def event_generator():
        last_index = 0
        while True:
            if await request.is_disconnected():
                break
            # Read the status BEFORE the log tail so lines written just before the final
            # status change are still flushed on the last pass.
            with CONV_LOCK:
                conv = CONVERSIONS.get(conv_id)
                state = conv.get("status") if conv else None
            lines = []
            with CONV_LOG_LOCK:
                if conv_id in CONV_LOGS:
                    lines = CONV_LOGS[conv_id][last_index:]
                    last_index = len(CONV_LOGS[conv_id])
            for line in lines:
                yield f"data: {line}\n\n"
            if state is None or state in _TERMINAL_CONVERSION_STATES:
                break  # unknown or finished conversion: nothing more will ever be logged
            await asyncio.sleep(0.5)
    return StreamingResponse(event_generator(), media_type='text/event-stream')

@router.get('/convert/{conv_id}/scans')
def conversion_scans(conv_id: str):
    """Return scan list with metadata and snapshots for the review step."""
    with CONV_LOCK:
        data = CONVERSIONS.get(conv_id)
    if not data:
        raise HTTPException(status_code=404, detail='Conversion not found')
    return {
        'status': data.get('status'),
        'scans': data.get('scans', []),
    }


class FinalizeConversionRequest(BaseModel):
    assignments: Dict[str, str]  # {src_path: modality}


@router.post('/convert/{conv_id}/finalize')
def finalize_conversion_route(conv_id: str, req: FinalizeConversionRequest):
    """Organize confirmed scans into BIDS structure."""
    try:
        result = finalize_conversion(conv_id, req.assignments)
        return result
    except ValueError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))
