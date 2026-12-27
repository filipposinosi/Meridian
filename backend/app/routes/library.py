from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from ..services.library import library_service

router = APIRouter()


class LibrarySelection(BaseModel):
    path: str


@router.get("/library")
def get_library():
    return library_service.status()


@router.put("/library")
def select_library(req: LibrarySelection):
    try:
        return library_service.stage(req.path)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
