import json
import re
import subprocess
import threading
from datetime import datetime
from pathlib import Path
from typing import Any, Optional, cast
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel
import nibabel as nib
import numpy as np

from ..core import SubjectPaths, validate_subject_id
from ..services.derived_files import is_derived_copy
from ..services.library import require_library_root
from ..services.persistence import write_json_atomic
from ..services.subject_tracts import find_scalar_map as _find_scalar_map
from ..services.tck_matrix import (
    TCK_METHODS,
    _compute_tck_matrix,
    discover_atlas_ids,
    validate_atlas_id,
)
from ..services.tract_orientation import is_reversed, orient_resampled_tck
from ..utils import safe_join

# We import DATA_ROOT from core, but since tests monkeypatch app.core.DATA_ROOT,
# we must read it dynamically at call time rather than caching it at import time.
import app.core as _core

router = APIRouter()

# Serialises patient read-modify-write sequences (sync routes run in a thread pool).
_PATIENT_LOCK = threading.RLock()


def _data_root() -> Path:
    """Return the current DATA_ROOT (supports monkeypatching in tests)."""
    return require_library_root(_core.DATA_ROOT)


def _patients_dir() -> Path:
    return _data_root() / ".meridian" / "patients"


class TimepointEntry(BaseModel):
    subject_id: str
    date: str
    label: str


class CreatePatientRequest(BaseModel):
    patient_id: str
    timepoints: list[TimepointEntry]


class ModifyTimepointRequest(BaseModel):
    action: str  # "add" or "remove"
    timepoint: Optional[TimepointEntry] = None
    subject_id: Optional[str] = None


_BAD_PATIENT_ID = re.compile(r"[/\\:\x00-\x1f]")


def _patient_path(patient_id: str) -> Path:
    # Reject (never silently strip) separators of either OS, drive prefixes ("C:"),
    # control chars, "..", and a leading dot / trailing dot or space (Windows).
    if (
        not isinstance(patient_id, str)
        or not patient_id.strip()
        or _BAD_PATIENT_ID.search(patient_id)
        or ".." in patient_id
        or patient_id.startswith(".")
        or patient_id.endswith((".", " "))
    ):
        raise HTTPException(status_code=400, detail="Invalid patient ID")
    return _patients_dir() / f"{patient_id}.json"


def _read_patient(patient_id: str) -> dict:
    path = _patient_path(patient_id)
    if not path.exists():
        raise HTTPException(status_code=404, detail="Patient not found")
    return json.loads(path.read_text())


def _write_patient(data: dict):
    _patients_dir().mkdir(parents=True, exist_ok=True)
    path = _patient_path(data["patient_id"])
    write_json_atomic(path, data)


def _timepoint_datetime(tp: dict) -> datetime | None:
    raw = str(tp.get("date") or "").strip()
    if not raw:
        return None
    try:
        return datetime.fromisoformat(raw).replace(tzinfo=None)
    except ValueError:
        return None


def _ordered_timepoints(patient: dict) -> list[dict]:
    """Timepoints in chronological order; baseline is first, follow-up last.

    Stable sort. Timepoints with a missing or unparseable date go AFTER dated
    ones, in insertion order, so a record with no dates keeps today's behaviour
    (insertion order).
    """
    def key(tp: dict) -> tuple[bool, datetime]:
        dt = _timepoint_datetime(tp)
        return (dt is None, dt or datetime.min)

    return sorted(patient.get("timepoints", []), key=key)


def _validate_subject_exists(subject_id: str):
    validate_subject_id(subject_id)
    subject_dir = _data_root() / subject_id
    if not subject_dir.is_dir():
        raise HTTPException(
            status_code=400,
            detail=f"Subject '{subject_id}' not found in data directory",
        )


def _enrich_patient(data: dict) -> dict:
    data["timepoint_count"] = len(data.get("timepoints", []))
    return data


@router.get("/patients")
def list_patients():
    patients_dir = _patients_dir()
    if not patients_dir.exists():
        return []
    results = []
    for f in sorted(patients_dir.glob("*.json")):
        try:
            data = json.loads(f.read_text())
            results.append(_enrich_patient(data))
        except Exception:
            continue
    return results


@router.get("/patients/{patient_id}")
def get_patient(patient_id: str):
    return _enrich_patient(_read_patient(patient_id))


@router.post("/patients")
def create_patient(req: CreatePatientRequest):
    for tp in req.timepoints:
        _validate_subject_exists(tp.subject_id)
    data = {
        "patient_id": req.patient_id,
        "timepoints": [tp.model_dump() for tp in req.timepoints],
    }
    with _PATIENT_LOCK:
        _write_patient(data)
    return _enrich_patient(data)


@router.post("/patients/{patient_id}/timepoints")
def modify_timepoints(patient_id: str, req: ModifyTimepointRequest):
    with _PATIENT_LOCK:
        return _modify_timepoints_locked(patient_id, req)


def _modify_timepoints_locked(patient_id: str, req: ModifyTimepointRequest):
    data = _read_patient(patient_id)
    if req.action == "add":
        if not req.timepoint:
            raise HTTPException(status_code=400, detail="timepoint required for add")
        _validate_subject_exists(req.timepoint.subject_id)
        data["timepoints"].append(req.timepoint.model_dump())
    elif req.action == "remove":
        sid = req.subject_id
        if not sid:
            raise HTTPException(status_code=400, detail="subject_id required for remove")
        data["timepoints"] = [
            tp for tp in data["timepoints"] if tp["subject_id"] != sid
        ]
    else:
        raise HTTPException(status_code=400, detail=f"Unknown action: {req.action}")
    _write_patient(data)
    return _enrich_patient(data)


class AutoCreateOrAppendRequest(BaseModel):
    patient_id: str
    subject_id: str
    date: str
    label: str


@router.post("/patients/auto-create-or-append")
def auto_create_or_append(req: AutoCreateOrAppendRequest):
    """If patient exists, append subject as new timepoint. Otherwise create new patient."""
    _validate_subject_exists(req.subject_id)
    with _PATIENT_LOCK:
        return _auto_create_or_append_locked(req)


def _auto_create_or_append_locked(req: AutoCreateOrAppendRequest):
    path = _patient_path(req.patient_id)
    new_tp = {"subject_id": req.subject_id, "date": req.date, "label": req.label}
    if path.exists():
        data = json.loads(path.read_text())
        # Avoid duplicate subject_id in timepoints
        if any(tp.get("subject_id") == req.subject_id for tp in data.get("timepoints", [])):
            raise HTTPException(
                status_code=409,
                detail=f"Subject '{req.subject_id}' already exists in patient '{req.patient_id}'",
            )
        data["timepoints"].append(new_tp)
    else:
        data = {"patient_id": req.patient_id, "timepoints": [new_tp]}
    _write_patient(data)
    return _enrich_patient(data)


@router.delete("/patients/{patient_id}")
def delete_patient(patient_id: str):
    path = _patient_path(patient_id)
    with _PATIENT_LOCK:
        if not path.exists():
            raise HTTPException(status_code=404, detail="Patient not found")
        path.unlink()
    return {"deleted": patient_id}


# ---------------------------------------------------------------------------
# Helpers for longitudinal analysis endpoints
# ---------------------------------------------------------------------------

from ..services.freesurfer_lut import _load_freesurfer_lut as _freesurfer_lut


def _subject_volumes(subject_id: str) -> dict[int, float] | None:
    """Return {label_id: volume_mm3} for a subject's segmentation, or None."""
    sp = SubjectPaths(subject_id)
    seg_keywords = ("aseg", "aparc", "synthseg")
    candidates: list[Path] = []
    for root in (sp.segmentations, sp.freesurfer, sp.processed):
        if root.exists():
            for p in root.rglob("*"):
                name = p.name.lower()
                if (
                    name.endswith((".nii", ".nii.gz", ".mgz"))
                    and any(k in name for k in seg_keywords)
                    and not is_derived_copy(p, sp.main_folder)
                ):
                    candidates.append(p)
    if not candidates:
        return None
    candidates.sort(key=lambda p: (0 if "aseg" in p.name.lower() else 1, len(str(p)), str(p)))
    seg_file = candidates[0]
    try:
        img: Any = nib.load(str(seg_file))
        data = np.asarray(img.dataobj)
        zooms = img.header.get_zooms()[:3]
        voxel_mm3 = float(zooms[0]) * float(zooms[1]) * float(zooms[2])
    except Exception:
        return None
    label_ids, voxel_counts = np.unique(data.astype(np.int32), return_counts=True)
    volumes: dict[int, float] = {}
    for lid, cnt in zip(label_ids.tolist(), voxel_counts.tolist()):
        if lid == 0:
            continue
        volumes[lid] = round(cnt * voxel_mm3, 1)
    return volumes


def _volume_change(volumes_mm3: list[Optional[float]]) -> tuple[Optional[float], Optional[float]]:
    """(absolute mm3, percent) change between the first and last timepoint that HAVE a segmentation.
    None = not comparable: fewer than two segmentations, or no baseline volume to divide by."""
    known = [v for v in volumes_mm3 if v is not None]
    if len(known) < 2:
        return None, None
    change = known[-1] - known[0]
    return change, round(change / known[0] * 100, 2) if known[0] else None


@router.get("/patients/{patient_id}/longitudinal/volumes")
def longitudinal_volumes(patient_id: str):
    """Volume deltas for each brain structure across timepoints."""
    patient = _read_patient(patient_id)
    timepoints = _ordered_timepoints(patient)
    lut = _freesurfer_lut()

    tp_results = []
    all_volumes: list[Optional[dict[int, float]]] = []
    for tp in timepoints:
        vols = _subject_volumes(tp["subject_id"])
        all_volumes.append(vols)
        tp_results.append({
            "subject_id": tp["subject_id"],
            "date": tp["date"],
            "label": tp["label"],
            "has_segmentation": vols is not None,
        })

    # Collect all label ids across timepoints
    all_label_ids: set[int] = set()
    for v in all_volumes:
        all_label_ids.update(v or {})

    deltas = []
    for lid in sorted(all_label_ids):
        volumes_mm3 = [None if v is None else v.get(lid, 0.0) for v in all_volumes]
        name = lut.get(lid, f"label-{lid}")
        absolute_change, pct_change = _volume_change(volumes_mm3)
        deltas.append({
            "label_id": lid,
            "name": name,
            "volumes_mm3": volumes_mm3,
            "absolute_change_mm3": absolute_change,
            "percent_change": pct_change,
        })

    return {
        "patient_id": patient_id,
        "timepoints": tp_results,
        "deltas": deltas,
    }


# ---------------------------------------------------------------------------
# Task 3: Connectivity deltas
# ---------------------------------------------------------------------------

def _pad_matrix(m: np.ndarray, rows: int, cols: int) -> np.ndarray:
    padded = np.zeros((rows, cols))
    padded[: m.shape[0], : m.shape[1]] = m
    return padded


def _subject_connectivity_matrix(
    subject_id: str, atlas: str, method: str, *, cached_only: bool = False
) -> np.ndarray | None:
    """tck2connectome matrix for a subject/atlas/method, or None when unavailable.

    With ``cached_only`` nothing is ever computed: only an existing cache entry is read.
    """
    try:
        sp = SubjectPaths(subject_id)
        csv_path = _compute_tck_matrix(sp, atlas, method, cached_only=cached_only)
        if csv_path is None:
            return None
        return np.loadtxt(str(csv_path), delimiter=",", ndmin=2)
    except (HTTPException, OSError, ValueError, RuntimeError, subprocess.SubprocessError):
        return None


def _validate_atlas_method(atlas: str, method: str) -> None:
    validate_atlas_id(atlas)
    validate_atlas_id(method)
    if method not in TCK_METHODS:
        raise HTTPException(status_code=400, detail=f"Unknown method: {method}")


@router.get("/patients/{patient_id}/longitudinal/connectivity")
def longitudinal_connectivity(patient_id: str, atlas: str, method: str):
    """Connectivity matrix deltas across timepoints for a given atlas/method."""
    _validate_atlas_method(atlas, method)
    patient = _read_patient(patient_id)
    timepoints = _ordered_timepoints(patient)

    tp_results = []
    matrices: list[np.ndarray | None] = []
    for tp in timepoints:
        mat = _subject_connectivity_matrix(tp["subject_id"], atlas, method)
        matrices.append(mat)
        tp_results.append({
            "subject_id": tp["subject_id"],
            "date": tp["date"],
            "label": tp["label"],
            "has_matrix": mat is not None,
        })

    available = [m for m in matrices if m is not None]
    if len(available) < 2:
        return {
            "patient_id": patient_id,
            "atlas": atlas,
            "method": method,
            "timepoints": tp_results,
            "available_timepoints": len(available),
            "delta_matrix": None,
            "matrices": [m.tolist() if m is not None else None for m in matrices],
        }

    # Compute delta between last and first available matrices
    first = available[0]
    last = available[-1]
    # Ensure same shape — pad with zeros if needed
    max_rows = max(first.shape[0], last.shape[0])
    max_cols = max(first.shape[1], last.shape[1])

    first_padded = _pad_matrix(first, max_rows, max_cols)
    last_padded = _pad_matrix(last, max_rows, max_cols)
    delta = last_padded - first_padded

    return {
        "patient_id": patient_id,
        "atlas": atlas,
        "method": method,
        "timepoints": tp_results,
        "available_timepoints": len(available),
        "delta_matrix": delta.tolist(),
        "matrices": [m.tolist() if m is not None else None for m in matrices],
    }


# ---------------------------------------------------------------------------
# Task 4: Tractometry deltas
# ---------------------------------------------------------------------------

def _compute_tractometry(
    subject_id: str, tract: str, metric: str = "fa", n_points: int = 100
) -> dict:
    """Compute along-tract statistics using MRtrix3 tools.

    This is the real implementation that requires MRtrix3 CLI tools.
    In tests it is mocked via ``unittest.mock.patch``.
    """
    import subprocess

    sp = SubjectPaths(subject_id)
    tract_path = safe_join(sp.main_folder, tract)
    if not tract_path.exists():
        raise FileNotFoundError(f"Tract file not found: {tract_path}")

    # Same scalar-map convention as routes/tractometry.py (scalar_<metric>.nii.gz).
    metric_file = _find_scalar_map(sp, metric.lower())
    if metric_file is None:
        raise FileNotFoundError(f"No {metric} map found for {subject_id}")

    # Use tckresample + tckstats / tcksample
    import tempfile

    with tempfile.TemporaryDirectory() as tmpdir:
        resampled = Path(tmpdir) / "resampled.tck"
        sampled = Path(tmpdir) / "sampled.txt"

        subprocess.run(
            ["tckresample", str(tract_path), str(resampled), "-num_points", str(n_points)],
            check=True, capture_output=True,
        )
        centroid = orient_resampled_tck(resampled)
        subprocess.run(
            ["tcksample", str(resampled), str(metric_file), str(sampled), "-force"],
            check=True, capture_output=True,
        )

        values = np.loadtxt(str(sampled))
        if values.ndim == 1:
            values = values.reshape(1, -1)
        # Streamlines leaving the scalar volume yield non-finite samples; drop those rows so
        # NaN never reaches the JSON response.
        values = values[np.isfinite(values).all(axis=1)]
        if values.shape[0] == 0:
            raise ValueError("tcksample produced no finite samples")

        means = values.mean(axis=0).tolist()
        stds = values.std(axis=0).tolist()
        streamline_count = values.shape[0]

    return {
        "subject_id": subject_id,
        "tract": tract,
        "metric": metric,
        "n_points": n_points,
        "mean": means,
        "std": stds,
        "streamline_count": streamline_count,
        "centroid": centroid,
    }


@router.get("/patients/{patient_id}/longitudinal/tractometry")
def longitudinal_tractometry(
    patient_id: str,
    tract: str,
    metric: str = "fa",
    n_points: int = 100,
):
    """Along-tract metric deltas across timepoints."""
    safe_join(_data_root(), tract)  # reject absolute / traversing tract paths up front (400)
    patient = _read_patient(patient_id)
    timepoints = _ordered_timepoints(patient)

    tp_results = []
    profiles: list[dict | None] = []
    for tp in timepoints:
        try:
            profile = _compute_tractometry(
                tp["subject_id"], tract, metric=metric, n_points=n_points
            )
            profiles.append(profile)
            tp_results.append({
                "subject_id": tp["subject_id"],
                "date": tp["date"],
                "label": tp["label"],
                "has_tractometry": True,
                "streamline_count": profile["streamline_count"],
            })
        except Exception:
            profiles.append(None)
            tp_results.append({
                "subject_id": tp["subject_id"],
                "date": tp["date"],
                "label": tp["label"],
                "has_tractometry": False,
                "streamline_count": 0,
            })

    available = [p for p in profiles if p is not None]
    for p in available[1:]:
        if is_reversed(p.get("centroid"), available[0].get("centroid")):
            p["mean"], p["std"] = p["mean"][::-1], p["std"][::-1]

    if len(available) >= 2:
        first_mean = np.array(available[0]["mean"])
        last_mean = np.array(available[-1]["mean"])
        delta_mean = (last_mean - first_mean).tolist()
    else:
        delta_mean = []

    return {
        "patient_id": patient_id,
        "tract": tract,
        "metric": metric,
        "n_points": n_points,
        "timepoints": tp_results,
        "profiles": [
            {"mean": p["mean"], "std": p["std"]} if p else None
            for p in profiles
        ],
        "delta_mean": delta_mean,
    }


# ---------------------------------------------------------------------------
# Task 5: Longitudinal summary
# ---------------------------------------------------------------------------

def _discover_connectivity_atlases(subject_id: str) -> list[str]:
    """Atlas ids with a parcellation available for a subject."""
    return discover_atlas_ids(SubjectPaths(subject_id))


@router.get("/patients/{patient_id}/longitudinal/summary")
def longitudinal_summary(patient_id: str):
    """Aggregated summary of volume and connectivity changes across timepoints."""
    patient = _read_patient(patient_id)
    timepoints = _ordered_timepoints(patient)
    lut = _freesurfer_lut()

    # --- Volume changes ---
    all_volumes: list[Optional[dict[int, float]]] = []
    for tp in timepoints:
        vols = _subject_volumes(tp["subject_id"])
        all_volumes.append(vols)

    all_label_ids: set[int] = set()
    for v in all_volumes:
        all_label_ids.update(v or {})

    volume_changes = []
    segmented = [v for v in all_volumes if v is not None]
    # Without two segmentations there is nothing to compare.
    for lid in sorted(all_label_ids) if len(segmented) >= 2 else []:
        volumes_mm3 = [v.get(lid, 0.0) for v in segmented]
        absolute_change, pct_change = _volume_change(list(volumes_mm3))
        volume_changes.append({
            "label_id": lid,
            "name": lut.get(lid, f"label-{lid}"),
            "first_volume_mm3": volumes_mm3[0],
            "last_volume_mm3": volumes_mm3[-1],
            "absolute_change_mm3": absolute_change,
            "percent_change": pct_change,
        })
    # Sort by absolute magnitude of change (largest first)
    volume_changes.sort(key=lambda v: abs(cast(float, v["absolute_change_mm3"])), reverse=True)

    # --- Connectivity summary (on-demand matrices, canonical `count` method) ---
    all_atlases: set[str] = set()
    for tp in timepoints:
        all_atlases.update(_discover_connectivity_atlases(tp["subject_id"]))

    connectivity_summary = []
    headline: dict[str, Any] | None = None
    for atlas in sorted(all_atlases):
        method = "count"
        # The summary is a GET on patient open: never run tck2connectome here. Matrices come from
        # the cache; the per-atlas /longitudinal/connectivity endpoint computes them on demand.
        matrices = [
            _subject_connectivity_matrix(tp["subject_id"], atlas, method, cached_only=True)
            for tp in timepoints
        ]
        available = [m for m in matrices if m is not None]
        increased = decreased = 0
        mean_delta = mean_change = max_change = 0.0
        if len(available) >= 2:
            first = available[0]
            last = available[-1]
            rows = max(first.shape[0], last.shape[0])
            cols = max(first.shape[1], last.shape[1])
            delta = _pad_matrix(last, rows, cols) - _pad_matrix(first, rows, cols)
            edges = delta[np.triu_indices(min(rows, cols), k=1)] if rows == cols else delta.ravel()
            increased = int((edges > 0).sum())
            decreased = int((edges < 0).sum())
            mean_delta = float(edges.mean()) if edges.size else 0.0
            mean_change = float(np.mean(np.abs(delta)))
            max_change = float(np.max(np.abs(delta)))
        entry = {
            "atlas": atlas,
            "method": method,
            "available_timepoints": len(available),
            "mean_absolute_change": round(mean_change, 4),
            "max_absolute_change": round(max_change, 4),
            "increased": increased,
            "decreased": decreased,
            "mean_delta": round(mean_delta, 4),
            "pending": len(available) < len(timepoints),
        }
        connectivity_summary.append(entry)
        if len(available) >= 2 and headline is None:
            headline = entry

    # Shape consumed by LongitudinalView: edges up/down and mean signed delta for the first atlas
    # with at least two comparable timepoints.
    connectivity = {
        "increased": headline["increased"] if headline else 0,
        "decreased": headline["decreased"] if headline else 0,
        "mean_delta": headline["mean_delta"] if headline else 0.0,
        **({"atlas": headline["atlas"]} if headline else {}),
    }

    return {
        "patient_id": patient_id,
        "timepoint_count": len(timepoints),
        "timepoints": [
            {"subject_id": tp["subject_id"], "date": tp["date"], "label": tp["label"]}
            for tp in timepoints
        ],
        "volume_changes": volume_changes,
        "connectivity_summary": connectivity_summary,
        "connectivity": connectivity,
    }
