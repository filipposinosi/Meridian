"""Subject-list route.

Extracted verbatim from ``app/routes/main.py``: GET /subjects.
"""
from fastapi import APIRouter

from ..core import list_subjects

router = APIRouter()


@router.get("/subjects")
def subjects():
    return {"subjects": list_subjects()}
