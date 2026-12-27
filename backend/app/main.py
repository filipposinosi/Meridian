# Meridian — Copyright © 2026 Filippo Sinosi. GPL-3.0-or-later with the section 7(b) term in ATTRIBUTION.txt.
from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from contextlib import asynccontextmanager
import os
from .routes.health import router as health_router
from .routes.longitudinal import router as longitudinal_router
from .routes.settings import router as settings_router
from .routes.pipelines import router as pipelines_router
from .routes.library import router as library_router
from .routes.runs import router as runs_router
from .routes.dependencies import router as dependencies_router
from .routes.external_tools import router as external_tools_router
from .routes.storage import router as storage_router
from .routes.subject_files import router as subject_files_router
from .routes.subject_import import router as subject_import_router
from .routes.dicom_import import router as dicom_import_router
from .routes.clinical import router as clinical_router
from .routes.segmentation import router as segmentation_router
from .routes.registration import router as registration_router
from .routes.skullstrip import router as skullstrip_router
from .routes.tractometry import router as tractometry_router
from .routes.tracts_rois import router as tracts_rois_router
from .routes.parcellation import router as parcellation_router
from .routes.mesh_viewer import router as mesh_viewer_router
from .routes.resection import router as resection_router
from .routes.subjects import router as subjects_router
from .routes.scene_export import router as scene_export_router
from .routes.connectivity import router as connectivity_router
from .services.library import LibraryUnavailable
from .services.persistence import StateFileError

import hmac
import logging
import re
import shutil
import subprocess

from fastapi.exceptions import RequestValidationError
from starlette.exceptions import HTTPException as StarletteHTTPException

from .core import InvalidSubjectId
from .errors import ToolUnavailable, scrub_paths

logger = logging.getLogger("meridian")


class _TokenScrubFilter(logging.Filter):
    """Never let the per-launch loopback token reach a log file."""

    _PATTERN = re.compile(r"([?&]token=)[^&\s\"']+")

    def filter(self, record: logging.LogRecord) -> bool:
        try:
            message = record.getMessage()
        except Exception:
            return True
        scrubbed = self._PATTERN.sub(r"\1[redacted]", message)
        token = os.environ.get("MERIDIAN_LOOPBACK_TOKEN")
        if token:
            scrubbed = scrubbed.replace(token, "[redacted]")
        if scrubbed != message:
            record.msg, record.args = scrubbed, ()
        return True


def setup_logging() -> None:
    """Route app + uvicorn logs to stdout and a rotating <state>/logs/backend.log."""
    from logging.handlers import RotatingFileHandler

    level = getattr(logging, os.environ.get("MERIDIAN_LOG_LEVEL", "INFO").upper(), logging.INFO)
    fmt = logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s")
    root = logging.getLogger()
    if any(getattr(h, "_meridian", False) for h in root.handlers):
        return
    handlers: list[logging.Handler] = [logging.StreamHandler()]
    try:
        from .paths import APP_PATHS

        log_dir = APP_PATHS.state / "logs"
        log_dir.mkdir(parents=True, exist_ok=True)
        handlers.append(RotatingFileHandler(log_dir / "backend.log", maxBytes=5 * 1024 * 1024, backupCount=5, encoding="utf-8"))
    except OSError:
        pass
    for handler in handlers:
        handler._meridian = True  # type: ignore[attr-defined]
        handler.setFormatter(fmt)
        handler.addFilter(_TokenScrubFilter())
        root.addHandler(handler)
    root.setLevel(level)
    # uvicorn installs its own handlers; let its records propagate to ours instead.
    for name in ("uvicorn", "uvicorn.error"):
        uv = logging.getLogger(name)
        uv.handlers.clear()
        uv.propagate = True


setup_logging()


@asynccontextmanager
async def lifespan(app: FastAPI):
    from .parent_watchdog import start_parent_watchdog
    from .services.dependency_install import _ensure_docker_on_path
    # Modules launch the literal `docker` argv; a Docker.app CLI missing from PATH would fail them.
    _ensure_docker_on_path()
    start_parent_watchdog()  # no-op unless Electron set MERIDIAN_PARENT_PID
    yield
    # App shutdown: make sure no pipeline child process or Docker container outlives us.
    try:
        from .core import shutdown_all_processes
        shutdown_all_processes()
    except Exception:
        logger.exception("Failed to terminate child processes on shutdown")
    logger.info("Backend shutting down...")

app = FastAPI(title="Meridian API", lifespan=lifespan)

# Loopback lockdown for the packaged app. The Electron main process mints a
# random token per launch (MERIDIAN_LOOPBACK_TOKEN) and the UI sends it with
# every API call (X-Meridian-Token header, or ?token= for EventSource/Niivue
# URLs that cannot set headers); requests without it are rejected so a foreign
# web page can never drive the local backend. Unset when the backend is started
# by hand (plain browser dev), where enforcement stays off.
IS_PACKAGED = os.environ.get("MERIDIAN_PACKAGED") == "1"


def enforce_packaged_token(packaged: bool, token: str) -> None:
    """Fail closed: a packaged build must never run with token enforcement off."""
    if packaged and not token:
        raise RuntimeError(
            "MERIDIAN_PACKAGED=1 but MERIDIAN_LOOPBACK_TOKEN is empty; refusing to start "
            "without loopback authentication."
        )


enforce_packaged_token(IS_PACKAGED, os.environ.get("MERIDIAN_LOOPBACK_TOKEN") or "")
LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "[::1]", "::1"}

# CORS is restricted to the app's own origins: the Vite dev server in
# development, plus the opaque `null` origin of the packaged file:// UI.
DEV_ORIGINS = ["http://127.0.0.1:5173", "http://localhost:5173"]
ALLOWED_ORIGINS = DEV_ORIGINS + (["null"] if IS_PACKAGED else [])


# Token-exempt liveness probe. It reveals only status + version (nothing about
# subjects, paths or config); the Host allowlist below still applies to it.
HEALTH_PATH = "/api/health"


def _loopback_token() -> str:
    return os.environ.get("MERIDIAN_LOOPBACK_TOKEN") or ""


def _host_only(host_header: str) -> str:
    if host_header.startswith("["):
        return host_header.split("]")[0] + "]"
    return host_header.rsplit(":", 1)[0] if ":" in host_header else host_header


def _json_error(status: int, detail: str, code: str, **extra) -> JSONResponse:
    return JSONResponse(status_code=status, content={"detail": scrub_paths(detail), "code": code, **extra})


@app.middleware("http")
async def require_loopback_token(request: Request, call_next):
    # CORS preflights carry no credentials; CORSMiddleware (outermost) answers them first.
    host = _host_only(request.headers.get("host") or "")
    if host and host not in LOOPBACK_HOSTS:
        # Defeats DNS-rebinding: a rebound hostname still resolves to 127.0.0.1 but keeps its own Host.
        return _json_error(400, "Invalid Host header.", "invalid_host")
    token = _loopback_token()
    if token and not (request.method == "GET" and request.url.path == HEALTH_PATH):
        provided = request.headers.get("x-meridian-token") or request.query_params.get("token") or ""
        if not hmac.compare_digest(provided.encode(), token.encode()):
            return _json_error(403, "Missing or invalid loopback token.", "invalid_token")
    try:
        return await call_next(request)
    except Exception as exc:
        # Raised inside CORS so the renderer still gets a readable JSON error.
        return _exception_response(request, exc)


# Added last so it is the outermost middleware (answers preflights, decorates every error).
app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_credentials=True,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allow_headers=["Content-Type", "X-Meridian-Token", "Authorization"],
)

app.include_router(health_router, prefix="/api")
app.include_router(longitudinal_router, prefix="/api")
app.include_router(settings_router, prefix="/api")
app.include_router(pipelines_router, prefix="/api")
app.include_router(library_router, prefix="/api")
app.include_router(runs_router, prefix="/api")
app.include_router(dependencies_router, prefix="/api")
app.include_router(external_tools_router, prefix="/api")
app.include_router(storage_router, prefix="/api")
app.include_router(subject_files_router, prefix="/api")
app.include_router(subject_import_router, prefix="/api")
app.include_router(dicom_import_router, prefix="/api")
app.include_router(clinical_router, prefix="/api")
app.include_router(segmentation_router, prefix="/api")
app.include_router(registration_router, prefix="/api")
app.include_router(skullstrip_router, prefix="/api")
app.include_router(tractometry_router, prefix="/api")
app.include_router(tracts_rois_router, prefix="/api")
app.include_router(parcellation_router, prefix="/api")
app.include_router(mesh_viewer_router, prefix="/api")
app.include_router(resection_router, prefix="/api")
app.include_router(subjects_router, prefix="/api")
app.include_router(scene_export_router, prefix="/api")
app.include_router(connectivity_router, prefix="/api")


def _exception_response(request: Request, exc: Exception) -> JSONResponse:
    if isinstance(exc, ToolUnavailable):
        return _json_error(exc.status_code, exc.detail, exc.code)
    if isinstance(exc, InvalidSubjectId):
        return _json_error(400, str(exc), "invalid_subject_id")
    if isinstance(exc, subprocess.TimeoutExpired):
        return _json_error(504, "An external tool took too long to respond.", "tool_timeout")
    if isinstance(exc, FileNotFoundError):
        name = getattr(exc, "filename", None)
        if name and isinstance(name, str) and "/" not in name and "\\" not in name and shutil.which(name) is None:
            return _json_error(
                503,
                f"Required tool '{name}' was not found. Install it from Settings > Dependencies or set its path in Settings.",
                "tool_missing",
            )
        return _json_error(404, "File not found.", "file_not_found")
    logger.error("Unhandled error on %s %s", request.method, request.url.path, exc_info=exc)
    return _json_error(500, "Internal server error. See the Meridian log for details.", "internal_error")


@app.exception_handler(LibraryUnavailable)
async def library_unavailable(request, exc):
    return _json_error(503, str(exc), "library_unavailable")


@app.exception_handler(StateFileError)
async def state_file_error(request, exc):
    return _json_error(500, str(exc), "state_file_error")


@app.exception_handler(StarletteHTTPException)
async def http_exception(request, exc: StarletteHTTPException):
    detail = exc.detail if isinstance(exc.detail, str) else str(exc.detail)
    code = f"http_{exc.status_code}"
    return JSONResponse(status_code=exc.status_code, content={"detail": scrub_paths(detail), "code": code},
                        headers=getattr(exc, "headers", None))


@app.exception_handler(RequestValidationError)
async def validation_error(request, exc: RequestValidationError):
    errors = [{"loc": [str(p) for p in e.get("loc", ())], "msg": e.get("msg", "")} for e in exc.errors()]
    return JSONResponse(status_code=422, content={"detail": "Invalid request.", "code": "validation_error", "errors": errors})


for _exc_type in (ToolUnavailable, InvalidSubjectId, subprocess.TimeoutExpired, FileNotFoundError):
    app.add_exception_handler(_exc_type, lambda request, exc: _exception_response(request, exc))


@app.exception_handler(Exception)
async def unhandled_error(request, exc):
    return _exception_response(request, exc)

@app.get("/")
async def root():
    return {"message": "Meridian backend running"}
