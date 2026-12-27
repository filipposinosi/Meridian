import asyncio
import json

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel
from typing import Any, cast

from ..core import (
    get_all_optional_dependencies,
    is_dependency_installable,
    OPTIONAL_DEPENDENCIES, check_optional_dependency,
)
from ..services.dependency_install import (
    DEP_INSTALL_LOCK,
    DEP_INSTALL_STATUS,
    _install_dependency_thread,
    _start_docker_thread,
)

from ..services.dependency_uninstall import UninstallError, uninstall_dependency

router = APIRouter()

# -------------------------------------------------------------
# Optional dependencies endpoints
# -------------------------------------------------------------

@router.get("/dependencies")
def get_dependencies():
    """Get status of all optional dependencies."""
    return get_all_optional_dependencies()

@router.get("/dependencies/{dep_key}")
def get_dependency_status(dep_key: str):
    """Get status of a specific optional dependency."""
    if dep_key not in OPTIONAL_DEPENDENCIES:
        raise HTTPException(status_code=404, detail=f"Dependency '{dep_key}' not found")
    status = check_optional_dependency(dep_key)
    dep = cast("dict[str, Any]", OPTIONAL_DEPENDENCIES[dep_key])
    return {
        "key": dep_key,
        "name": dep["name"],
        "description": dep["description"],
        "installed": status["installed"],
        "version": status.get("version"),
        "error": status.get("error"),
        "installable": is_dependency_installable(dep),
        "install_instructions": dep.get("install_instructions"),
        "install_command": dep.get("install_command")
    }

def _run_install_safely(dep_key: str) -> None:
    """Run the installer; any escaped exception becomes an error status, never a stuck "installing"."""
    try:
        _install_dependency_thread(dep_key)
    except BaseException as exc:  # noqa: BLE001 - last line of defence for a background thread
        with DEP_INSTALL_LOCK:
            status = DEP_INSTALL_STATUS.setdefault(dep_key, {"progress": 0, "logs": []})
            status["status"] = "error"
            status["error_msg"] = f"Installation failed unexpectedly: {exc}"
            status.setdefault("logs", []).append(f"ERROR: {exc}")


class InstallRequest(BaseModel):
    dep_key: str

@router.post("/dependencies/install")
def install_dependency(req: InstallRequest):
    """Start installation of an optional dependency."""
    dep_key = req.dep_key
    if dep_key not in OPTIONAL_DEPENDENCIES:
        raise HTTPException(status_code=404, detail=f"Dependency '{dep_key}' not found")

    dep = cast("dict[str, Any]", OPTIONAL_DEPENDENCIES[dep_key])
    if not is_dependency_installable(dep):
        raise HTTPException(status_code=400, detail=f"Dependency '{dep_key}' is not installable via this interface")

    with DEP_INSTALL_LOCK:
        # Check if already installing
        if dep_key in DEP_INSTALL_STATUS and DEP_INSTALL_STATUS[dep_key]["status"] in ["installing"]:
            raise HTTPException(status_code=400, detail=f"Dependency '{dep_key}' is already being installed")

        # Initialize installation status
        DEP_INSTALL_STATUS[dep_key] = {
            "status": "installing",
            "progress": 0,
            "error_msg": None,
            "logs": [f"Starting installation of {dep['name']}..."]
        }

    # Start installation in background
    import threading
    threading.Thread(target=_run_install_safely, args=(dep_key,), daemon=True).start()

    return {"status": "started", "dep_key": dep_key}

@router.post("/dependencies/{dep_key}/uninstall")
def uninstall_dependency_route(dep_key: str):
    """Remove what Meridian installed for a dependency (managed dirs, images, config keys)."""
    try:
        return uninstall_dependency(dep_key)
    except KeyError:
        raise HTTPException(status_code=404, detail=f"Dependency '{dep_key}' not found")
    except UninstallError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.post("/dependencies/docker/start")
def start_docker():
    """Launch an installed Docker Desktop and wait for its daemon (progress on the docker status stream)."""
    with DEP_INSTALL_LOCK:
        if DEP_INSTALL_STATUS.get("docker", {}).get("status") == "installing":
            raise HTTPException(status_code=400, detail="Docker is already being installed or started")
        DEP_INSTALL_STATUS["docker"] = {"status": "installing", "progress": 0, "error_msg": None,
                                        "logs": ["Starting Docker Desktop..."]}
    import threading
    threading.Thread(target=_start_docker_thread, daemon=True).start()
    return {"status": "started", "dep_key": "docker"}


@router.get("/dependencies/{dep_key}/status")
def get_install_status(dep_key: str):
    """Get installation status for a dependency."""
    with DEP_INSTALL_LOCK:
        if dep_key not in DEP_INSTALL_STATUS:
            return {"status": "idle", "progress": 0, "error_msg": None, "logs": []}
        status = DEP_INSTALL_STATUS[dep_key]
        return {**status, "logs": list(status.get("logs") or [])}

STREAM_LOG_TAIL = 400  # lines per event; the full log stays available on /status


@router.get("/dependencies/{dep_key}/stream")
async def stream_install_status(dep_key: str, request: Request):
    """Stream installation status via SSE."""
    async def event_stream():
        last_status = None
        while True:
            if await request.is_disconnected():
                break
            with DEP_INSTALL_LOCK:
                if dep_key not in DEP_INSTALL_STATUS:
                    yield f"data: {json.dumps({'status': 'idle', 'progress': 0})}\n\n"
                    break
                raw = DEP_INSTALL_STATUS[dep_key]
                # Snapshot the log list: the installer thread keeps appending to the shared one.
                current_status = {**raw, "logs": list(raw.get("logs") or [])[-STREAM_LOG_TAIL:]}

            # Only send if status changed
            if current_status != last_status:
                yield f"data: {json.dumps(current_status)}\n\n"
                last_status = current_status

            # Stop if completed or error
            if current_status.get("status") in ["completed", "error"]:
                break

            await asyncio.sleep(0.5)

    return StreamingResponse(event_stream(), media_type="text/event-stream")
