"""JSON persistence that preserves the previous file on failed writes."""
import json
import os
from pathlib import Path
import tempfile


class StateFileError(RuntimeError):
    pass


def read_json_object(path: Path) -> dict:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(value, dict):
            raise ValueError("Expected a JSON object")
        return value
    except (OSError, ValueError) as exc:
        raise StateFileError(f"Cannot read Meridian state file: {path}") from exc


def write_json_atomic(path: Path, value: dict) -> None:
    temporary = None
    try:
        payload = json.dumps(value, indent=2, ensure_ascii=False, allow_nan=False) + "\n"
        path.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, prefix=f".{path.name}.", delete=False) as stream:
            temporary = Path(stream.name)
            stream.write(payload)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    except (OSError, ValueError, TypeError) as exc:
        raise StateFileError(f"Cannot save Meridian state file: {path}") from exc
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
