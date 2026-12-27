from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from ..modules.params import validate_module_options
from ..services.settings import PipelineNotFound, settings_store

router = APIRouter()


class PipelineRequest(BaseModel):
    name: str
    modules: list[str]
    module_settings: dict = Field(default_factory=dict)


def _validate(req: PipelineRequest):
    try:
        validate_module_options(req.module_settings)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


def _change(pipeline_id: str, **kwargs):
    try:
        return settings_store.change_pipeline(pipeline_id, **kwargs)
    except PipelineNotFound as exc:
        raise HTTPException(status_code=404, detail=f"Pipeline '{pipeline_id}' not found") from exc


@router.post("/pipelines")
def save_pipeline(req: PipelineRequest):
    _validate(req)
    return {"status": "ok", "pipeline": settings_store.create_pipeline(**req.model_dump())}


@router.get("/pipelines")
def list_pipelines():
    return settings_store.pipelines()


@router.delete("/pipelines/{pipeline_id}")
def delete_pipeline(pipeline_id: str):
    _change(pipeline_id, delete=True)
    return {"status": "ok"}


@router.put("/pipelines/{pipeline_id}")
def update_pipeline(pipeline_id: str, req: PipelineRequest):
    _validate(req)
    return {"status": "ok", "pipeline": _change(pipeline_id, replacement=req.model_dump())}


@router.put("/pipelines/{pipeline_id}/set-default")
def set_default_pipeline(pipeline_id: str):
    _change(pipeline_id)
    return {"status": "ok", "default_pipeline_id": pipeline_id}
