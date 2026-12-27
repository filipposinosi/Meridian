import json
import pytest
import numpy as np
import nibabel as nib
from fastapi.testclient import TestClient

@pytest.fixture
def data_root(tmp_path, monkeypatch):
    """Set DATA_ROOT to a temp dir with fake subjects."""
    monkeypatch.setattr("app.core.DATA_ROOT", tmp_path)
    for sid in ("subj-baseline", "subj-3mo"):
        d = tmp_path / sid / f"sub-{sid}"
        d.mkdir(parents=True)
    return tmp_path

@pytest.fixture
def client(data_root):
    from app.main import app
    return TestClient(app, base_url="http://127.0.0.1")

pytestmark = pytest.mark.usefixtures('legacy_matrix_files')

def test_list_patients_empty(client, data_root):
    r = client.get("/api/patients")
    assert r.status_code == 200
    assert r.json() == []

def test_create_patient(client, data_root):
    payload = {
        "patient_id": "pat-001",
        "timepoints": [
            {"subject_id": "subj-baseline", "date": "2025-01-15", "label": "Pre-surgery"},
            {"subject_id": "subj-3mo", "date": "2025-04-15", "label": "3-month"},
        ]
    }
    r = client.post("/api/patients", json=payload)
    assert r.status_code == 200
    body = r.json()
    assert body["patient_id"] == "pat-001"
    assert len(body["timepoints"]) == 2
    manifest = data_root / ".meridian" / "patients" / "pat-001.json"
    assert manifest.exists()
    assert json.loads(manifest.read_text())["patient_id"] == "pat-001"

def test_get_patient(client, data_root):
    payload = {
        "patient_id": "pat-001",
        "timepoints": [
            {"subject_id": "subj-baseline", "date": "2025-01-15", "label": "Pre-surgery"},
        ]
    }
    client.post("/api/patients", json=payload)
    r = client.get("/api/patients/pat-001")
    assert r.status_code == 200
    assert r.json()["patient_id"] == "pat-001"

def test_get_patient_not_found(client):
    r = client.get("/api/patients/nonexistent")
    assert r.status_code == 404

def test_list_patients(client, data_root):
    for pid in ("pat-001", "pat-002"):
        client.post("/api/patients", json={
            "patient_id": pid,
            "timepoints": [{"subject_id": "subj-baseline", "date": "2025-01-15", "label": "Baseline"}]
        })
    r = client.get("/api/patients")
    assert r.status_code == 200
    ids = [p["patient_id"] for p in r.json()]
    assert "pat-001" in ids
    assert "pat-002" in ids

def test_create_patient_invalid_subject(client):
    r = client.post("/api/patients", json={
        "patient_id": "pat-bad",
        "timepoints": [{"subject_id": "nonexistent", "date": "2025-01-01", "label": "X"}]
    })
    assert r.status_code == 400

def test_add_timepoint(client, data_root):
    client.post("/api/patients", json={
        "patient_id": "pat-001",
        "timepoints": [{"subject_id": "subj-baseline", "date": "2025-01-15", "label": "Baseline"}]
    })
    r = client.post("/api/patients/pat-001/timepoints", json={
        "action": "add",
        "timepoint": {"subject_id": "subj-3mo", "date": "2025-04-15", "label": "3-month"}
    })
    assert r.status_code == 200
    assert len(r.json()["timepoints"]) == 2

def test_remove_timepoint(client, data_root):
    client.post("/api/patients", json={
        "patient_id": "pat-001",
        "timepoints": [
            {"subject_id": "subj-baseline", "date": "2025-01-15", "label": "Baseline"},
            {"subject_id": "subj-3mo", "date": "2025-04-15", "label": "3-month"},
        ]
    })
    r = client.post("/api/patients/pat-001/timepoints", json={
        "action": "remove",
        "subject_id": "subj-3mo"
    })
    assert r.status_code == 200
    assert len(r.json()["timepoints"]) == 1

def test_delete_patient(client, data_root):
    client.post("/api/patients", json={
        "patient_id": "pat-001",
        "timepoints": [{"subject_id": "subj-baseline", "date": "2025-01-15", "label": "Baseline"}]
    })
    r = client.delete("/api/patients/pat-001")
    assert r.status_code == 200
    assert not (data_root / ".meridian" / "patients" / "pat-001.json").exists()


# ---------------------------------------------------------------------------
# Helpers for volume / connectivity / tractometry tests
# ---------------------------------------------------------------------------

def _create_fake_segmentation(subject_dir, label_ids, voxel_counts):
    seg_dir = subject_dir / "processed" / "segmentations"
    seg_dir.mkdir(parents=True, exist_ok=True)
    total_voxels = sum(voxel_counts)
    side = int(np.ceil(total_voxels ** (1/3))) + 1
    data = np.zeros((side, side, side), dtype=np.int32)
    idx = 0
    for label_id, count in zip(label_ids, voxel_counts):
        for _ in range(count):
            z = idx // (side * side)
            y = (idx % (side * side)) // side
            x = idx % side
            if z < side:
                data[x, y, z] = label_id
            idx += 1
    affine = np.eye(4)
    img = nib.Nifti1Image(data, affine)
    nib.save(img, str(seg_dir / "synthseg_parc.nii.gz"))


# ---------------------------------------------------------------------------
# Task 2: Longitudinal volume deltas
# ---------------------------------------------------------------------------

def test_longitudinal_volumes(client, data_root):
    _create_fake_segmentation(data_root / "subj-baseline", [2, 3], [100, 200])
    _create_fake_segmentation(data_root / "subj-3mo", [2, 3], [90, 220])
    client.post("/api/patients", json={
        "patient_id": "pat-vol",
        "timepoints": [
            {"subject_id": "subj-baseline", "date": "2025-01-15", "label": "Baseline"},
            {"subject_id": "subj-3mo", "date": "2025-04-15", "label": "3-month"},
        ]
    })
    r = client.get("/api/patients/pat-vol/longitudinal/volumes")
    assert r.status_code == 200
    body = r.json()
    assert body["patient_id"] == "pat-vol"
    assert len(body["timepoints"]) == 2
    assert "deltas" in body
    label2_delta = next(d for d in body["deltas"] if d["label_id"] == 2)
    assert label2_delta["volumes_mm3"][0] == 100.0
    assert label2_delta["volumes_mm3"][1] == 90.0
    assert label2_delta["absolute_change_mm3"] == -10.0


def test_longitudinal_volumes_no_segmentation(client, data_root):
    client.post("/api/patients", json={
        "patient_id": "pat-noseg",
        "timepoints": [
            {"subject_id": "subj-baseline", "date": "2025-01-15", "label": "Baseline"},
        ]
    })
    r = client.get("/api/patients/pat-noseg/longitudinal/volumes")
    assert r.status_code == 200
    body = r.json()
    assert body["patient_id"] == "pat-noseg"


# ---------------------------------------------------------------------------
# Task 3: Longitudinal connectivity deltas
# ---------------------------------------------------------------------------

def _create_fake_connectivity(subject_dir, atlas, method, matrix):
    conn_dir = subject_dir / "processed" / "connectivity" / atlas / method
    conn_dir.mkdir(parents=True, exist_ok=True)
    mat = np.array(matrix)
    np.savetxt(str(conn_dir / "matrix.csv"), mat, delimiter=",")


def test_longitudinal_connectivity(client, data_root):
    mat_baseline = [[0, 10, 5], [10, 0, 8], [5, 8, 0]]
    mat_3mo = [[0, 12, 4], [12, 0, 9], [4, 9, 0]]
    _create_fake_connectivity(data_root / "subj-baseline", "desikan", "count", mat_baseline)
    _create_fake_connectivity(data_root / "subj-3mo", "desikan", "count", mat_3mo)
    client.post("/api/patients", json={
        "patient_id": "pat-conn",
        "timepoints": [
            {"subject_id": "subj-baseline", "date": "2025-01-15", "label": "Baseline"},
            {"subject_id": "subj-3mo", "date": "2025-04-15", "label": "3-month"},
        ]
    })
    r = client.get("/api/patients/pat-conn/longitudinal/connectivity?atlas=desikan&method=count")
    assert r.status_code == 200
    body = r.json()
    assert body["patient_id"] == "pat-conn"
    assert len(body["timepoints"]) == 2
    delta_matrix = body["delta_matrix"]
    assert delta_matrix[0][1] == 2.0
    assert delta_matrix[0][2] == -1.0


def test_longitudinal_connectivity_missing_atlas(client, data_root):
    client.post("/api/patients", json={
        "patient_id": "pat-noconn",
        "timepoints": [
            {"subject_id": "subj-baseline", "date": "2025-01-15", "label": "Baseline"},
        ]
    })
    r = client.get("/api/patients/pat-noconn/longitudinal/connectivity?atlas=desikan&method=count")
    assert r.status_code == 200
    body = r.json()
    assert body["available_timepoints"] == 0


# ---------------------------------------------------------------------------
# Task 4: Longitudinal tractometry deltas
# ---------------------------------------------------------------------------
from unittest.mock import patch


def _fake_tractometry(subject_id, tract, metric='fa', n_points=100):
    if subject_id == "subj-baseline":
        means = [0.4 + i * 0.001 for i in range(n_points)]
    elif subject_id == "subj-3mo":
        means = [0.45 + i * 0.001 for i in range(n_points)]
    else:
        raise Exception("not found")
    return {
        "subject_id": subject_id,
        "tract": tract,
        "metric": metric,
        "n_points": n_points,
        "mean": means,
        "std": [0.05] * n_points,
        "streamline_count": 500,
    }


@patch("app.routes.longitudinal._compute_tractometry", side_effect=_fake_tractometry)
def test_longitudinal_tractometry(mock_tract, client, data_root):
    client.post("/api/patients", json={
        "patient_id": "pat-tract",
        "timepoints": [
            {"subject_id": "subj-baseline", "date": "2025-01-15", "label": "Baseline"},
            {"subject_id": "subj-3mo", "date": "2025-04-15", "label": "3-month"},
        ]
    })
    r = client.get("/api/patients/pat-tract/longitudinal/tractometry?tract=processed/tracts/cst_left.tck&metric=fa")
    assert r.status_code == 200
    body = r.json()
    assert body["patient_id"] == "pat-tract"
    assert len(body["timepoints"]) == 2
    assert len(body["delta_mean"]) == 100
    assert abs(body["delta_mean"][0] - 0.05) < 0.001


# ---------------------------------------------------------------------------
# Task 5: Longitudinal summary
# ---------------------------------------------------------------------------

def test_longitudinal_summary(client, data_root):
    _create_fake_segmentation(data_root / "subj-baseline", [2, 3], [100, 200])
    _create_fake_segmentation(data_root / "subj-3mo", [2, 3], [90, 220])
    _create_fake_connectivity(data_root / "subj-baseline", "desikan", "count",
                              [[0, 10, 5], [10, 0, 8], [5, 8, 0]])
    _create_fake_connectivity(data_root / "subj-3mo", "desikan", "count",
                              [[0, 12, 4], [12, 0, 9], [4, 9, 0]])
    client.post("/api/patients", json={
        "patient_id": "pat-summary",
        "timepoints": [
            {"subject_id": "subj-baseline", "date": "2025-01-15", "label": "Baseline"},
            {"subject_id": "subj-3mo", "date": "2025-04-15", "label": "3-month"},
        ]
    })
    r = client.get("/api/patients/pat-summary/longitudinal/summary")
    assert r.status_code == 200
    body = r.json()
    assert body["patient_id"] == "pat-summary"
    assert "volume_changes" in body
    assert "connectivity_summary" in body
    assert len(body["volume_changes"]) > 0


# ---------------------------------------------------------------------------
# Task 10: Integration test — full longitudinal flow
# ---------------------------------------------------------------------------

def test_full_longitudinal_flow(client, data_root):
    """Integration test: create patient -> add data -> query all endpoints."""
    # Setup fake data for both subjects
    _create_fake_segmentation(data_root / "subj-baseline", [2, 3, 4], [500, 300, 100])
    _create_fake_segmentation(data_root / "subj-3mo", [2, 3, 4], [480, 320, 95])
    _create_fake_connectivity(
        data_root / "subj-baseline", "desikan", "count",
        [[0, 50, 30], [50, 0, 20], [30, 20, 0]]
    )
    _create_fake_connectivity(
        data_root / "subj-3mo", "desikan", "count",
        [[0, 55, 28], [55, 0, 22], [28, 22, 0]]
    )

    # Create patient
    r = client.post("/api/patients", json={
        "patient_id": "integration-pat",
        "timepoints": [
            {"subject_id": "subj-baseline", "date": "2025-01-15", "label": "Pre-surgery"},
            {"subject_id": "subj-3mo", "date": "2025-04-15", "label": "3-month follow-up"},
        ]
    })
    assert r.status_code == 200

    # List patients
    r = client.get("/api/patients")
    assert any(p["patient_id"] == "integration-pat" for p in r.json())

    # Get patient detail
    r = client.get("/api/patients/integration-pat")
    assert r.status_code == 200
    assert len(r.json()["timepoints"]) == 2

    # Volume deltas
    r = client.get("/api/patients/integration-pat/longitudinal/volumes")
    assert r.status_code == 200
    assert len(r.json()["deltas"]) == 3

    # Connectivity deltas
    r = client.get("/api/patients/integration-pat/longitudinal/connectivity?atlas=desikan&method=count")
    assert r.status_code == 200
    assert r.json()["delta_matrix"] is not None

    # Summary
    r = client.get("/api/patients/integration-pat/longitudinal/summary")
    assert r.status_code == 200
    body = r.json()
    assert body["timepoint_count"] == 2
    assert len(body["volume_changes"]) > 0
    assert body["connectivity_summary"] is not None

    # Add timepoint (need third subject)
    third = data_root / "subj-12mo" / "sub-subj-12mo"
    third.mkdir(parents=True)
    r = client.post("/api/patients/integration-pat/timepoints", json={
        "action": "add",
        "timepoint": {"subject_id": "subj-12mo", "date": "2026-01-15", "label": "12-month"}
    })
    assert r.status_code == 200
    assert len(r.json()["timepoints"]) == 3

    # Remove timepoint
    r = client.post("/api/patients/integration-pat/timepoints", json={
        "action": "remove",
        "subject_id": "subj-12mo"
    })
    assert r.status_code == 200
    assert len(r.json()["timepoints"]) == 2

    # Delete patient
    r = client.delete("/api/patients/integration-pat")
    assert r.status_code == 200
    r = client.get("/api/patients/integration-pat")
    assert r.status_code == 404
