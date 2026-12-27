import json
from pathlib import Path
from typing import Any, Dict

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from ..core import SubjectPaths
from ..services.persistence import write_json_atomic

router = APIRouter()

CLINICAL_FIELDS = [
    "indication", "age", "sex", "eloquent", "surgeon", "surgery_date", "notes",
]


def _clinical_path(sp: SubjectPaths) -> Path:
    return sp.processed / "clinical.json"


@router.get("/subjects/{subject_id}/clinical")
def get_clinical(subject_id: str):
    """Return stored clinical metadata for a subject (empty dict if none)."""
    sp = SubjectPaths(subject_id)
    if not sp.main_folder.exists():
        raise HTTPException(status_code=404, detail="Subject not found")
    path = _clinical_path(sp)
    if not path.exists():
        return {"subject_id": subject_id, "clinical": {}}
    try:
        with open(path) as f:
            data = json.load(f)
    except Exception:
        data = {}
    return {"subject_id": subject_id, "clinical": data}


class ClinicalRequest(BaseModel):
    clinical: Dict[str, Any]


@router.put("/subjects/{subject_id}/clinical")
def put_clinical(subject_id: str, req: ClinicalRequest):
    """Persist clinical metadata for a subject to processed/clinical.json."""
    sp = SubjectPaths(subject_id)
    if not sp.main_folder.exists():
        raise HTTPException(status_code=404, detail="Subject not found")
    sp.processed.mkdir(parents=True, exist_ok=True)
    cleaned = {k: v for k, v in req.clinical.items() if k in CLINICAL_FIELDS}
    write_json_atomic(_clinical_path(sp), cleaned)
    return {"subject_id": subject_id, "clinical": cleaned}
