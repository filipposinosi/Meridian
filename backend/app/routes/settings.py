from typing import Any

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from ..modules.params import sanitize_settings_updates
from ..services.settings import settings_store, validate_settings_updates

router = APIRouter()

class SettingsUpdate(BaseModel):
    category: str
    key: str
    value: Any


@router.get("/settings")
def get_settings():
    return settings_store.load()


@router.get("/settings/freesurfer-license")
def freesurfer_license_status():
    """Report the user-supplied FreeSurfer license (never bundled).

    Returns the configured path and whether it currently resolves to a file.
    Registered before `/settings/{category}` so the concrete path is not
    shadowed by the generic category route.
    """
    from pathlib import Path

    configured = (settings_store.load().get("general") or {}).get("freesurfer_license_path")
    path = str(configured) if configured else None
    exists = Path(path).expanduser().is_file() if path else False
    return {"path": path, "configured": path is not None, "exists": exists}


@router.get("/settings/{category}")
def get_settings_category(category: str):
    settings = settings_store.load()
    if category not in settings:
        raise HTTPException(status_code=404, detail=f"Category '{category}' not found")
    return settings[category]


@router.put("/settings")
def update_settings(req: SettingsUpdate):
    try:
        updates = {req.category: {req.key: req.value}}
        validate_settings_updates(updates)
        updates = sanitize_settings_updates(updates)
        settings_store.update(updates)
        req.value = updates[req.category][req.key]
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return {"status": "ok", "category": req.category, "key": req.key, "value": req.value}


@router.put("/settings/batch")
def update_settings_batch(req: dict):
    try:
        validate_settings_updates(req)
        req = sanitize_settings_updates(req)
        settings_store.update(req)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return {"status": "ok", "updated": req}
