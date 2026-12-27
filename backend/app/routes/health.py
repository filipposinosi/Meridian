from importlib.metadata import PackageNotFoundError, version

from fastapi import APIRouter

router = APIRouter()


def _backend_version() -> str:
    try:
        return version("meridian-backend")
    except PackageNotFoundError:
        return "0.0.0+unknown"


BACKEND_VERSION = _backend_version()


@router.get("/health")
def health() -> dict[str, str]:
    """Token-exempt liveness probe (see main.require_loopback_token): status + version only."""
    return {"status": "ok", "version": BACKEND_VERSION}
