"""Edge/error-path tests for app/routes/longitudinal.py (uses the shared conftest fixtures)."""
import json
import shutil
import subprocess
from types import SimpleNamespace

import nibabel as nib
import numpy as np
import pytest

from app.routes import longitudinal as lg

P = "/api/patients"

pytestmark = pytest.mark.usefixtures("legacy_matrix_files")


def _make(client, pid="pat", sids=("subj-001", "subj-002")):
    tps = [{"subject_id": s, "date": f"2025-0{i + 1}-01", "label": f"t{i}"} for i, s in enumerate(sids)]
    r = client.post(P, json={"patient_id": pid, "timepoints": tps})
    assert r.status_code == 200
    return r.json()


def _seg(tmp_root, sid, labels, zooms=(1.0, 1.0, 2.0), name="aseg.nii.gz", sub="processed/segmentations"):
    data = np.zeros((4, 4, 4), dtype=np.int32)
    for i, (lab, n) in enumerate(labels.items()):
        flat = data.reshape(-1)
        start = i * 8
        flat[start:start + n] = lab
    p = tmp_root / sid / sub / name
    p.parent.mkdir(parents=True, exist_ok=True)
    nib.save(nib.Nifti1Image(data, np.diag([*zooms, 1.0])), str(p))
    return p


# --------------------------------------------------------------- manifests

def test_patient_id_validation_and_traversal(client, fake_subject):
    r = client.post(P, json={"patient_id": "/", "timepoints": []})
    assert r.status_code == 400
    r = client.post(P, json={"patient_id": "..", "timepoints": []})
    assert r.status_code == 400
    r = client.post(P, json={"patient_id": "../../evil", "timepoints": []})
    assert r.status_code == 400  # rejected, never silently rewritten
    assert not (fake_subject.root.parent.parent / "evil.json").exists()
    assert not (fake_subject.root.parent / ".meridian" / "patients" / "evil.json").exists()


def test_list_patients_skips_corrupt_manifest(client, fake_subject):
    _make(client)
    (fake_subject.root.parent / ".meridian" / "patients" / "bad.json").write_text("{nope")
    out = client.get(P).json()
    assert [p["patient_id"] for p in out] == ["pat"] and out[0]["timepoint_count"] == 2


def test_modify_timepoints_validation(client, fake_subject):
    _make(client)
    url = f"{P}/pat/timepoints"
    assert client.post(url, json={"action": "add"}).status_code == 400
    assert client.post(url, json={"action": "remove"}).status_code == 400
    assert client.post(url, json={"action": "explode"}).status_code == 400
    bad = {"action": "add", "timepoint": {"subject_id": "ghost", "date": "d", "label": "l"}}
    assert client.post(url, json=bad).status_code == 400
    assert client.post(f"{P}/missing/timepoints", json={"action": "remove", "subject_id": "x"}).status_code == 404
    r = client.post(url, json={"action": "remove", "subject_id": "subj-001"})
    assert r.json()["timepoint_count"] == 1


def test_auto_create_or_append(client, fake_subject):
    body = {"patient_id": "auto", "subject_id": "subj-001", "date": "2025-01-01", "label": "pre"}
    r = client.post(f"{P}/auto-create-or-append", json=body)
    assert r.status_code == 200 and r.json()["timepoint_count"] == 1
    r = client.post(f"{P}/auto-create-or-append", json={**body, "subject_id": "subj-002"})
    assert r.json()["timepoint_count"] == 2
    assert client.post(f"{P}/auto-create-or-append", json=body).status_code == 409
    assert client.post(f"{P}/auto-create-or-append", json={**body, "subject_id": "ghost"}).status_code == 400


def test_delete_patient_not_found_and_invalid(client, fake_subject):
    assert client.delete(f"{P}/nobody").status_code == 404
    assert client.delete(f"{P}/%2E%2E").status_code in (400, 404)


# ----------------------------------------------------------------- volumes

def test_subject_volumes_picks_aseg_and_scales_by_voxel_size(fake_subject):
    root = fake_subject.root.parent
    assert lg._subject_volumes("subj-001") is None
    _seg(root, "subj-001", {3: 8, 5: 4}, zooms=(1.0, 2.0, 2.0), name="aseg.nii.gz")
    _seg(root, "subj-001", {9: 2}, name="synthseg_parc.nii.gz")
    vols = lg._subject_volumes("subj-001")
    assert vols == {3: 32.0, 5: 16.0}  # aseg preferred; background label 0 excluded


def test_subject_volumes_unreadable_file(fake_subject):
    p = fake_subject.root / "processed" / "segmentations" / "aseg.nii.gz"
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(b"not a nifti")
    assert lg._subject_volumes("subj-001") is None


def test_longitudinal_volumes_deltas(client, fake_subject):
    root = fake_subject.root.parent
    _make(client)
    _seg(root, "subj-001", {3: 10, 5: 0}, zooms=(1, 1, 1))
    _seg(root, "subj-002", {3: 5, 7: 4}, zooms=(1, 1, 1))
    body = client.get(f"{P}/pat/longitudinal/volumes").json()
    assert [t["has_segmentation"] for t in body["timepoints"]] == [True, True]
    d = {x["label_id"]: x for x in body["deltas"]}
    assert d[3]["absolute_change_mm3"] == -5.0 and d[3]["percent_change"] == -50.0
    assert d[7]["volumes_mm3"] == [0.0, 4.0] and d[7]["percent_change"] is None  # no baseline to divide by
    assert client.get(f"{P}/ghost/longitudinal/volumes").status_code == 404


def test_longitudinal_volumes_single_timepoint(client, fake_subject):
    _make(client, sids=("subj-001",))
    _seg(fake_subject.root.parent, "subj-001", {3: 4}, zooms=(1, 1, 1))
    d = client.get(f"{P}/pat/longitudinal/volumes").json()["deltas"][0]
    assert d["absolute_change_mm3"] is None and d["percent_change"] is None


def test_missing_segmentation_is_not_a_volume_loss(client, fake_subject):
    _make(client)
    _seg(fake_subject.root.parent, "subj-001", {3: 10}, zooms=(1, 1, 1))
    d = client.get(f"{P}/pat/longitudinal/volumes").json()["deltas"][0]
    assert d["volumes_mm3"] == [10.0, None] and d["percent_change"] is None
    assert client.get(f"{P}/pat/longitudinal/summary").json()["volume_changes"] == []


def test_longitudinal_profiles_share_a_direction(client, fake_subject, monkeypatch):
    _make(client)
    line = [[0.0, float(y), 0.0] for y in range(3)]
    monkeypatch.setattr(lg, "_compute_tractometry", lambda sid, *a, **k: {
        "mean": [1.0, 2.0, 3.0] if sid == "subj-001" else [3.0, 2.0, 1.0], "std": [0.0] * 3,
        "streamline_count": 1, "centroid": line if sid == "subj-001" else line[::-1]})
    r = client.get(f"{P}/pat/longitudinal/tractometry", params={"tract": "t.tck"}).json()
    assert r["delta_mean"] == [0.0, 0.0, 0.0]


# ------------------------------------------------------------ connectivity

def _matrix(root, sid, mat, atlas="Yeo", method="count"):
    p = root / sid / "processed" / "connectivity" / atlas / method / "matrix.csv"
    p.parent.mkdir(parents=True, exist_ok=True)
    np.savetxt(p, mat, delimiter=",")


def test_connectivity_delta_pads_mismatched_shapes(client, fake_subject):
    root = fake_subject.root.parent
    _make(client)
    _matrix(root, "subj-001", np.ones((2, 2)))
    _matrix(root, "subj-002", np.ones((3, 3)) * 3)
    r = client.get(f"{P}/pat/longitudinal/connectivity", params={"atlas": "Yeo", "method": "count"}).json()
    assert r["available_timepoints"] == 2
    assert r["delta_matrix"] == [[2, 2, 3], [2, 2, 3], [3, 3, 3]]


def test_connectivity_single_matrix_has_no_delta(client, fake_subject):
    _make(client)
    _matrix(fake_subject.root.parent, "subj-001", np.ones((2, 2)))
    r = client.get(f"{P}/pat/longitudinal/connectivity", params={"atlas": "Yeo", "method": "count"}).json()
    assert r["delta_matrix"] is None and r["matrices"][1] is None


def test_connectivity_unreadable_matrix_treated_as_missing(client, fake_subject):
    _make(client)
    p = fake_subject.root / "processed" / "connectivity" / "Yeo" / "count" / "matrix.csv"
    p.parent.mkdir(parents=True)
    p.write_text("a,b\nc,d\n")
    r = client.get(f"{P}/pat/longitudinal/connectivity", params={"atlas": "Yeo", "method": "count"}).json()
    assert r["timepoints"][0]["has_matrix"] is False
    assert client.get(f"{P}/pat/longitudinal/connectivity").status_code == 422


# ------------------------------------------------------------- tractometry

def test_compute_tractometry_missing_inputs(fake_subject):
    with pytest.raises(FileNotFoundError, match="Tract file not found"):
        lg._compute_tractometry("subj-001", "processed/tracts/none.tck")
    fake_subject.add_tck("processed/tracts/tck/af.tck")
    with pytest.raises(FileNotFoundError, match="No fa map"):
        lg._compute_tractometry("subj-001", "processed/tracts/tck/af.tck")


def test_compute_tractometry_runs_mrtrix_tools(fake_subject, monkeypatch):
    fake_subject.add_tck("processed/tracts/tck/af.tck")
    fa = fake_subject.add_nifti("processed/dwi/scalar_fa.nii.gz")
    calls = []

    def run(argv, **kw):
        calls.append([str(a) for a in argv])
        if argv[0] == "tckresample":
            shutil.copy(argv[1], argv[2])
        if argv[0] == "tcksample":
            np.savetxt(argv[3], np.array([[1.0, 2.0, np.nan], [3.0, 4.0, 6.0], [5.0, 6.0, 8.0]]))
        return SimpleNamespace(returncode=0)
    monkeypatch.setattr(subprocess, "run", run)
    out = lg._compute_tractometry("subj-001", "processed/tracts/tck/af.tck", metric="fa", n_points=3)
    assert calls[0][0] == "tckresample" and calls[0][-2:] == ["-num_points", "3"]
    # per-node profiles: no -stat_tck (that collapses each streamline to one scalar)
    assert calls[1][2] == str(fa) and "-stat_tck" not in calls[1]
    # the streamline with a non-finite sample is dropped
    assert out["mean"] == [4.0, 5.0, 7.0] and out["streamline_count"] == 2
    assert out["std"] == [1.0, 1.0, 1.0]


def test_compute_tractometry_single_streamline_and_custom_metric(fake_subject, monkeypatch):
    fake_subject.add_tck("processed/tracts/tck/af.tck")
    fake_subject.add_nifti("processed/dwi/scalar_kurt.nii.gz")

    def run(argv, **kw):
        if argv[0] == "tckresample":
            shutil.copy(argv[1], argv[2])
        if argv[0] == "tcksample":
            np.savetxt(argv[3], np.array([1.0, 2.0]))
        return SimpleNamespace(returncode=0)
    monkeypatch.setattr(subprocess, "run", run)
    out = lg._compute_tractometry("subj-001", "processed/tracts/tck/af.tck", metric="kurt", n_points=2)
    assert out["streamline_count"] == 1 and out["mean"] == [1.0, 2.0]


def test_compute_tractometry_tool_failure_propagates(fake_subject, monkeypatch):
    fake_subject.add_tck("processed/tracts/tck/af.tck")
    fake_subject.add_nifti("processed/dwi/scalar_fa.nii.gz")

    def run(argv, **kw):
        raise subprocess.CalledProcessError(1, argv)
    monkeypatch.setattr(subprocess, "run", run)
    with pytest.raises(subprocess.CalledProcessError):
        lg._compute_tractometry("subj-001", "processed/tracts/tck/af.tck")


def test_tractometry_endpoint_handles_partial_failures(client, fake_subject, monkeypatch):
    _make(client)

    def fake(sid, tract, metric="fa", n_points=100):
        if sid == "subj-002":
            raise FileNotFoundError("no map")
        return {"mean": [1.0], "std": [0.1], "streamline_count": 7}
    monkeypatch.setattr(lg, "_compute_tractometry", fake)
    r = client.get(f"{P}/pat/longitudinal/tractometry", params={"tract": "t.tck", "n_points": 1}).json()
    assert r["delta_mean"] == [] and r["profiles"][1] is None
    assert r["timepoints"][0]["streamline_count"] == 7 and r["timepoints"][1]["has_tractometry"] is False
    monkeypatch.setattr(lg, "_compute_tractometry",
                        lambda sid, *a, **k: {"mean": [1.0 if sid == "subj-001" else 4.0], "std": [0], "streamline_count": 1})
    assert client.get(f"{P}/pat/longitudinal/tractometry", params={"tract": "t.tck"}).json()["delta_mean"] == [3.0]


# ----------------------------------------------------------------- summary

def test_discover_connectivity_atlases(fake_subject):
    assert lg._discover_connectivity_atlases("subj-001") == []
    base = fake_subject.root / "processed" / "connectivity"
    (base / "Yeo" / "count").mkdir(parents=True)
    (base / "Yeo" / "count" / "matrix.csv").touch()
    (base / "Yeo" / "empty").mkdir()
    (base / "stray.txt").write_text("x")
    (base / "Yeo" / "file.txt").write_text("x")
    assert lg._discover_connectivity_atlases("subj-001") == ["Yeo"]


def test_longitudinal_summary_aggregates_and_sorts(client, fake_subject):
    root = fake_subject.root.parent
    _make(client)
    _seg(root, "subj-001", {3: 4, 5: 8}, zooms=(1, 1, 1))
    _seg(root, "subj-002", {3: 6, 5: 8}, zooms=(1, 1, 1))
    _matrix(root, "subj-001", np.zeros((2, 2)))
    _matrix(root, "subj-002", np.array([[0, 4], [4, 0.0]]))
    _matrix(root, "subj-001", np.zeros((2, 2)), atlas="Solo")
    body = client.get(f"{P}/pat/longitudinal/summary").json()
    json.dumps(body)
    assert body["volume_changes"][0]["label_id"] == 3
    assert body["volume_changes"][0]["absolute_change_mm3"] == 2.0
    conn = {(c["atlas"], c["method"]): c for c in body["connectivity_summary"]}
    assert conn[("Yeo", "count")]["max_absolute_change"] == 4.0
    assert conn[("Solo", "count")]["max_absolute_change"] == 0.0
    # keys consumed by LongitudinalView.tsx
    assert body["connectivity"] == {"increased": 1, "decreased": 0, "mean_delta": 4.0, "atlas": "Yeo"}
    assert client.get(f"{P}/ghost/longitudinal/summary").status_code == 404


def test_longitudinal_summary_empty_patient(client, fake_subject):
    client.post(P, json={"patient_id": "empty", "timepoints": []})
    body = client.get(f"{P}/empty/longitudinal/summary").json()
    assert body["volume_changes"] == [] and body["connectivity_summary"] == []


def test_longitudinal_summary_mismatched_matrix_shapes(client, fake_subject):
    root = fake_subject.root.parent
    _make(client)
    _matrix(root, "subj-001", np.ones((2, 2)))
    _matrix(root, "subj-002", np.ones((3, 3)))
    assert client.get(f"{P}/pat/longitudinal/summary").status_code == 200


# ------------------------------------------------------------ path safety

@pytest.mark.parametrize("atlas,method", [
    ("../../..", "count"), ("Yeo", "/tmp/target"), ("Yeo", "../x"), ("a/b", "count"), ("Yeo", "nope"),
])
def test_connectivity_rejects_malicious_atlas_method(client, fake_subject, atlas, method):
    _make(client)
    r = client.get(f"{P}/pat/longitudinal/connectivity", params={"atlas": atlas, "method": method})
    assert r.status_code == 400
