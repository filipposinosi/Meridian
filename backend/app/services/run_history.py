"""Append-only run history (runs.jsonl in the app state dir)."""
import json
import logging
import os
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

from ..paths import APP_PATHS

log = logging.getLogger(__name__)
_FINAL = {"completed", "error", "cancelled", "skipped"}
MAX_BYTES = 5 * 1024 * 1024
_CHUNK = 64 * 1024


def history_file() -> Path:
    return APP_PATHS.state / "runs.jsonl"


def _rotate_if_needed(p: Path) -> None:
    """Keep a single rotation: runs.jsonl -> runs.jsonl.1 once it exceeds MAX_BYTES."""
    try:
        if p.stat().st_size > MAX_BYTES:
            os.replace(p, p.with_name(p.name + ".1"))
    except FileNotFoundError:
        pass
    except OSError as e:
        log.warning("Failed to rotate run history: %s", e)


def record_run(run: Dict[str, Any], path: Optional[Path] = None) -> None:
    """Append one finished run. Never raises."""
    try:
        now = time.time()
        started = run.get("started") or now
        status = run.get("status") or "error"
        entry = {
            "run_id": run.get("run_id"),
            "subject_id": run.get("subject"),
            "modules": list(run.get("modules") or []),
            "status": status,
            "started_at": started,
            "finished_at": now,
            "duration_s": round(max(0.0, now - started), 2),
        }
        if status == "error" and run.get("message"):
            entry["error"] = str(run["message"])[:300]
        p = path or history_file()
        p.parent.mkdir(parents=True, exist_ok=True)
        _rotate_if_needed(p)
        with open(p, "a", encoding="utf-8") as f:
            f.write(json.dumps(entry) + "\n")
    except Exception as e:  # history must never break a run
        log.warning("Failed to record run history: %s", e)


def _tail_lines(p: Path):
    """Yield raw lines of ``p`` newest-first, reading backwards in chunks."""
    with open(p, "rb") as f:
        pos = f.seek(0, os.SEEK_END)
        buf = b""
        while pos > 0:
            step = min(_CHUNK, pos)
            pos -= step
            f.seek(pos)
            buf = f.read(step) + buf
            parts = buf.split(b"\n")
            buf = parts[0]  # possibly incomplete until more is read
            for line in reversed(parts[1:]):
                yield line
        yield buf


def read_history(limit: int = 50, path: Optional[Path] = None) -> List[Dict[str, Any]]:
    """Newest first, corrupt/non-object lines skipped. Reads from the file end."""
    p = path or history_file()
    limit = max(0, limit)
    out: List[Dict[str, Any]] = []
    for candidate in (p, p.with_name(p.name + ".1")):
        if len(out) >= limit:
            break
        try:
            for raw in _tail_lines(candidate):
                if not raw.strip():
                    continue
                try:
                    obj = json.loads(raw.decode("utf-8"))
                except ValueError:
                    continue
                if isinstance(obj, dict):
                    out.append(obj)
                    if len(out) >= limit:
                        break
        except FileNotFoundError:
            continue
        except OSError as e:
            log.warning("Failed to read run history: %s", e)
            break
    return out
