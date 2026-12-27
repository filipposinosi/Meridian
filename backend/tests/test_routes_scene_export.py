"""HTTP-level tests for app/routes/scene_export.py (nii2mesh / mrcalc / Slicer faked).

The tool emulation (mesh_emulation.py) does real work on generated NIfTI data:
meshes are the bounding box of the non-zero voxels, mrcalc builds real binary
masks, Slicer writes one .dcm per job. Exported zips are opened and their
contents (names, geometry, voxel data, report) checked.

NOTE: avoid the words "cache"/"processed" in test names (route code inspects
path strings and pytest tmp paths embed the test name).
"""
import base64
import io
import json
import os
import tempfile
import time
import zipfile
from pathlib import Path

import nibabel as nib
import numpy as np
import pytest

from . import mesh_emulation as em

SID = "subj-001"
BASE = f"/api/subjects/{SID}"
EXPORT = f"{BASE}/export-scene"
JOBS = f"{EXPORT}/jobs"
N = 16
LAYER = "processed/segmentations/lesion.nii.gz"
LO, HI = (2, 3, 4), (5, 7, 9)
# nii2mesh output is RAS; export flips X and Y -> LPS
FLIPPED_MIN, FLIPPED_MAX = [-5, -7, 4], [-2, -3, 9]


@pytest.fixture(autouse=True)
def _clean_jobs():
    from app.routes import scene_export as se
    se._EXPORT_SCENE_JOBS.clear()
    yield
    se._EXPORT_SCENE_JOBS.clear()


@pytest.fixture
def tools(fake_exec, monkeypatch):
    return em.install(fake_exec, monkeypatch)


def _head(subj):
    g = np.indices((N, N, N)).transpose(1, 2, 3, 0) - (N - 1) / 2
    data = np.where((g ** 2).sum(-1) <= 5.5 ** 2, 100.0, 2.0).astype(np.float32)
    return subj.add_nifti(f"processed/preprocessing/sub-{SID}_desc-preproc_T1w.nii.gz", shape=(N, N, N), data=data)


@pytest.fixture
def sub(fake_subject, tools):
    """fake_subject + preprocessed (structural reference) T1w on the 16^3 grid."""
    _head(fake_subject)
    return fake_subject


def _vol(subj, rel=LAYER, lo=LO, hi=HI, label=1):
    data = np.zeros((N, N, N), np.int16)
    data[lo[0]:hi[0], lo[1]:hi[1], lo[2]:hi[2]] = label
    return subj.add_nifti(rel, shape=(N, N, N), data=data)


def _atlas(subj):
    data = np.zeros((N, N, N), np.int16)
    data[1:3, 1:3, 1:3] = 1
    data[4:6, 1:3, 1:3] = 2
    data[8:10, 8:10, 8:10] = 3
    subj.add_nifti("processed/atlases/atlas-Tiny_dseg.nii.gz", shape=(N, N, N), data=data)
    (subj.root / "processed/atlases/atlas-Tiny_dseg.tsv").write_text(
        "index\tlabel\tnetwork_label\tnetwork_label_17network\n"
        "1\tA\tVis\tVisA\n2\tB\tVis\tVisB\n3\tC\tDefault\tDefA\n")
    return "processed/atlases/atlas-Tiny_dseg.nii.gz"


ATLAS_REL = "processed/atlases/atlas-Tiny_dseg.nii.gz"
TRACT = "processed/tracts/whole.tck"


def _body(**kw):
    return {"subject_id": SID, **kw}


def _layer(path=LAYER, **kw):
    kw.setdefault("name", "lesion" if path == LAYER else "")
    return {"kind": "layer", "path": path, **kw}


def _network(name="Vis", ntype="7networks", path=ATLAS_REL, **kw):
    return {"kind": "network", "path": path, "network_type": ntype, "network_name": name, **kw}


def _zip(r):
    assert r.status_code == 200, r.text
    assert r.headers["content-type"] == "application/zip"
    return zipfile.ZipFile(io.BytesIO(r.content))


def _report(z):
    return z.read("export_report.txt").decode()


def _read_stl(data):
    rec = np.dtype([("n", "<f4", 3), ("v", "<f4", (3, 3)), ("a", "<u2")])
    arr = np.frombuffer(data[84:], dtype=rec)
    assert int.from_bytes(data[80:84], "little") == len(arr)
    return np.unique(arr["v"].reshape(-1, 3), axis=0), len(arr)


def _geometry(z, name):
    """(unique vertices, n_faces) of an exported mesh, any supported format."""
    data = z.read(name)
    if name.endswith(".stl"):
        return _read_stl(data)
    if name.endswith(".obj"):
        V, F = em.parse_obj(data.decode())
        return np.unique(V, axis=0), len(F)
    if name.endswith(".ply"):
        from app.services.mesh import _parse_ply_mesh
        with tempfile.NamedTemporaryFile(suffix=".ply") as fh:
            fh.write(data)
            fh.flush()
            V, F = _parse_ply_mesh(Path(fh.name))
        return np.unique(V, axis=0), len(F)
    if name.endswith(".gltf"):
        g = json.loads(data)
        buf = base64.b64decode(g["buffers"][0]["uri"].split(",", 1)[1])
        n = g["accessors"][0]["count"]
        V = np.frombuffer(buf[:n * 12], dtype="<f4").reshape(n, 3)
        return np.unique(V, axis=0), g["accessors"][2]["count"] // 3
    raise AssertionError(name)


def _exports_dir_clean(subj):
    d = subj.root / "processed/exports"
    return not d.exists() or list(d.iterdir()) == []


# ------------------------------------------------------------------- jobs
def _wait(client, eid, final=("completed", "error", "cancelled"), timeout=20):
    end = time.time() + timeout
    while time.time() < end:
        j = client.get(f"{JOBS}/{eid}").json()
        if j["status"] in final:
            return j
        time.sleep(0.05)
    raise AssertionError(f"job did not finish: {j}")


def _create(client, **kw):
    r = client.post(JOBS, json=_body(**kw))
    assert r.status_code == 200, r.text
    return r.json()


def test_job_mesh_export_completes_and_zip_downloads(client, sub, tools):
    _vol(sub)
    body = _create(client, meshes=[_layer()], tract_paths=[], formats=[])
    assert body["status"] == "queued" and body["total"] == 1 and len(body["export_id"]) == 12
    job = _wait(client, body["export_id"])
    assert job["status"] == "completed" and job["has_result"] is True
    assert job["done"] == job["total"] == 1 and job["message"].startswith("Export ready")
    assert job["module_progress"][0]["name"] == "lesion"
    assert job["module_progress"][0]["status"] == "completed" and job["module_progress"][0]["progress"] == 100
    assert any("layers/lesion.stl" in ln for ln in job["logs"]) and "starting" in job["logs"][0]
    r = client.get(f"{JOBS}/{body['export_id']}/download")
    z = _zip(r)
    assert sorted(z.namelist()) == ["export_report.txt", "layers/lesion.stl"]
    V, nf = _geometry(z, "layers/lesion.stl")
    assert V.min(axis=0).tolist() == FLIPPED_MIN and nf == 12
    # cleanup after sending: job dropped and archive removed
    assert client.get(f"{JOBS}/{body['export_id']}").status_code == 404
    assert _exports_dir_clean(sub)


def test_job_tract_and_nifti_layer_progress_units(client, sub, tools):
    t = sub.add_tck(TRACT)
    src = _vol(sub)
    eid = _create(client, tract_paths=[TRACT], formats=["tck"], volume_mode="nifti",
                  meshes=[_layer()])["export_id"]
    job = _wait(client, eid)
    assert job["status"] == "completed" and job["total"] == 2 and job["done"] == 2
    assert [m["name"] for m in job["module_progress"]] == ["whole", "lesion"]
    assert all(m["status"] == "completed" for m in job["module_progress"])
    z = _zip(client.get(f"{JOBS}/{eid}/download"))
    assert z.read("whole/whole.tck") == t.read_bytes()
    assert z.read("layers/lesion.nii.gz") == src.read_bytes()
    assert "[OK] tract/whole: 1 file(s)" in _report(z)
    assert "[OK] reference: 1 file(s)" in _report(z)
    assert "reference/reference.nii.gz" in z.namelist()


def test_job_network_nifti_and_dicom_modes(client, sub, tools, monkeypatch):
    em.enable_slicer(monkeypatch)
    _atlas(sub)
    _vol(sub)
    eid = _create(client, volume_mode="dicom",
                  meshes=[_layer(name="lesion"), {**_network(), "name": "vis"}])["export_id"]
    job = _wait(client, eid)
    assert job["status"] == "completed"
    z = _zip(client.get(f"{JOBS}/{eid}/download"))
    assert {"layers/lesion/lesion.dcm", "networks/vis/vis.dcm"} <= set(z.namelist())
    eid = _create(client, volume_mode="nifti", meshes=[{**_network(), "name": "vis"}])["export_id"]
    assert _wait(client, eid)["status"] == "completed"
    z = _zip(client.get(f"{JOBS}/{eid}/download"))
    assert "networks/vis.nii.gz" in z.namelist()


@pytest.mark.parametrize("labels", [[17, 53], None])
def test_multi_label_mesh_input_is_binary(sub, tmp_path, monkeypatch, labels):
    from app.routes import scene_export as se
    data = np.zeros((N, N, N), np.int16)
    data[1:3], data[5:7] = 17, 53
    sub.add_nifti("processed/segmentations/aseg.nii.gz", shape=(N, N, N), data=data)
    seen = []
    monkeypatch.setattr(se, "_run_nii2mesh_obj",
                        lambda src, _w: (seen.append(np.asarray(nib.load(src).dataobj)), (src, ""))[1])
    se._layer_mesh_for_export(sub.paths, sub.paths.subject_id, "s", "processed/segmentations/aseg.nii.gz", tmp_path, labels)
    assert np.array_equal(seen[0], data > 0)  # nii2mesh thresholds on intensity, so no label may weigh less


def test_job_label_split_in_nifti_mode(client, sub, tools):
    _vol(sub, label=2)
    eid = _create(client, volume_mode="nifti", meshes=[_layer(labels=[2])])["export_id"]
    assert _wait(client, eid)["status"] == "completed"
    z = _zip(client.get(f"{JOBS}/{eid}/download"))
    assert {"layers/lesion_labels.nii.gz", "layers/lesion_label-2.nii.gz"} <= set(z.namelist())


def test_job_item_failure_marked_error_others_complete(client, sub, tools):
    _vol(sub)
    eid = _create(client, meshes=[_layer(), _layer("ghost.nii.gz", name="ghost")])["export_id"]
    job = _wait(client, eid)
    assert job["status"] == "completed" and job["done"] == job["total"] == 2
    assert [(m["name"], m["status"]) for m in job["module_progress"]] == [("lesion", "completed"), ("ghost", "error")]
    z = _zip(client.get(f"{JOBS}/{eid}/download"))
    assert "[FAILED] layers/ghost: File not found" in _report(z)


def test_job_nothing_exported_ends_in_error_without_archive(client, sub, tools):
    eid = _create(client, meshes=[_layer("ghost.nii.gz")])["export_id"]
    job = _wait(client, eid)
    assert job["status"] == "error" and job["message"] == "Nothing could be exported"
    assert job["has_result"] is False and job["zip_path"] is None
    assert client.get(f"{JOBS}/{eid}/download").status_code == 409
    assert _exports_dir_clean(sub)


def test_job_no_structural_skips_tracts_with_log(client, fake_subject, tools):
    (fake_subject.root / f"sub-{SID}/anat/sub-{SID}_T1w.nii.gz").unlink()
    fake_subject.add_tck(TRACT)
    em.write_box_mesh(fake_subject.root / "m.obj", LO, HI)
    eid = _create(client, tract_paths=[TRACT], formats=["tck"], meshes=[_layer("m.obj", name="s")])["export_id"]
    job = _wait(client, eid)
    assert job["status"] == "completed"
    assert any("Cannot locate structural image" in ln for ln in job["logs"])
    assert "layers/s.stl" in _zip(client.get(f"{JOBS}/{eid}/download")).namelist()


def test_job_invalid_options_fall_back_to_defaults(client, sub, tools):
    # unlike the synchronous route (400), the worker normalises bad options
    _vol(sub)
    eid = _create(client, meshes=[_layer()], volume_mode="voxel", mesh_format="fbx")["export_id"]
    assert _wait(client, eid)["status"] == "completed"
    assert "layers/lesion.stl" in _zip(client.get(f"{JOBS}/{eid}/download")).namelist()


def test_job_total_is_at_least_one_for_empty_request(client, sub, tools):
    body = _create(client)
    assert body["total"] == 1
    assert _wait(client, body["export_id"])["status"] == "error"


def test_job_create_unknown_subject_404_and_invalid_body_422(client, data_root, tools):
    r = client.post("/api/subjects/ghost/export-scene/jobs", json={"subject_id": "ghost"})
    assert r.status_code == 404 and r.json()["detail"] == "Subject ghost not found"
    assert client.post(JOBS, json={}).status_code == 422
    assert client.post(JOBS, json=_body(meshes=[{"path": "x"}])).status_code == 422
    from app.routes import scene_export as se
    assert se._EXPORT_SCENE_JOBS == {}


def _inject(**kw):
    from app.routes import scene_export as se
    job = {"export_id": "abc123", "subject_id": SID, "status": "running", "message": "", "total": 1, "done": 0,
           "logs": [], "module_progress": [], "zip_path": None, "error": None, **kw}
    se._EXPORT_SCENE_JOBS["abc123"] = job
    return job


def test_job_get_unknown_or_other_subject_404(client, sub, data_root):
    assert client.get(f"{JOBS}/nope").json()["detail"] == "Export job not found"
    _inject()
    assert client.get(f"{JOBS}/abc123").status_code == 200
    assert client.get("/api/subjects/subj-002/export-scene/jobs/abc123").status_code == 404


def test_job_download_states(client, sub, tmp_path):
    assert client.get(f"{JOBS}/nope/download").status_code == 404
    _inject(status="running")
    r = client.get(f"{JOBS}/abc123/download")
    assert r.status_code == 409 and "status=running" in r.json()["detail"]
    _inject(status="completed", zip_path=str(tmp_path / "gone.zip"))
    r = client.get(f"{JOBS}/abc123/download")
    assert r.status_code == 404 and "expired" in r.json()["detail"]
    _inject(status="completed", zip_path=None)
    assert client.get(f"{JOBS}/abc123/download").status_code == 404
    z = tmp_path / "ok.zip"
    with zipfile.ZipFile(z, "w") as zf:
        zf.writestr("a.txt", "hi")
    _inject(status="completed", zip_path=str(z))
    assert client.get("/api/subjects/subj-002/export-scene/jobs/abc123/download").status_code == 404
    r = client.get(f"{JOBS}/abc123/download")
    assert r.status_code == 200 and zipfile.ZipFile(io.BytesIO(r.content)).read("a.txt") == b"hi"
    assert f"{SID}_scene.zip" in r.headers["content-disposition"]
    assert not z.exists() and client.get(f"{JOBS}/abc123").status_code == 404


def test_job_get_reports_has_result_flag(client, sub, tmp_path):
    z = tmp_path / "r.zip"
    z.write_bytes(b"x")
    _inject(status="completed", zip_path=str(z))
    assert client.get(f"{JOBS}/abc123").json()["has_result"] is True
    z.unlink()
    assert client.get(f"{JOBS}/abc123").json()["has_result"] is False


def test_job_cancel_states(client, sub):
    assert client.post(f"{JOBS}/nope/cancel").status_code == 404
    job = _inject(status="running")
    assert client.post("/api/subjects/subj-002/export-scene/jobs/abc123/cancel").status_code == 404
    assert "cancel_requested" not in job
    assert client.post(f"{JOBS}/abc123/cancel").json() == {"status": "cancelling"}
    assert job["cancel_requested"] is True and job["message"] == "Cancelling…"
    assert client.post(f"{JOBS}/abc123/cancel").json() == {"status": "cancelling"}  # idempotent
    for final in ("completed", "error", "cancelled"):
        job = _inject(status=final)
        assert client.post(f"{JOBS}/abc123/cancel").json() == {"status": final}
        assert "cancel_requested" not in job


def _run_worker_bounded(monkeypatch, payload, timeout=0.3):
    """Run the worker in a daemon thread with a private lock; False if it never returns.

    (A private lock keeps a deadlocked worker from wedging the other tests.)
    """
    import threading
    from app.routes import scene_export as se
    monkeypatch.setattr(se, "_EXPORT_SCENE_LOCK", threading.RLock())
    t = threading.Thread(target=se._export_scene_worker, args=("abc123", SID, payload), daemon=True)
    t.start()
    t.join(timeout)
    return not t.is_alive()


@pytest.mark.parametrize("mode", ["mesh", "nifti", "dicom"])
def test_worker_honours_cancel_request_and_cleans_up(client, sub, tools, monkeypatch, mode):
    from app.routes import scene_export as se
    _vol(sub)
    _inject(status="queued", cancel_requested=True)
    assert _run_worker_bounded(monkeypatch, {"meshes": [_layer()], "volume_mode": mode})
    job = se._EXPORT_SCENE_JOBS["abc123"]
    assert job["status"] == "cancelled" and job["message"] == "Cancelled"
    assert job["zip_path"] is None
    assert _exports_dir_clean(sub)
    tools.assert_not_called("/usr/bin/nii2mesh ")


def test_worker_cancel_before_first_tract(client, sub, tools, monkeypatch):
    from app.routes import scene_export as se
    sub.add_tck(TRACT)
    _inject(status="queued", cancel_requested=True)
    assert _run_worker_bounded(monkeypatch, {"tract_paths": [TRACT], "formats": ["tck"]})
    assert se._EXPORT_SCENE_JOBS["abc123"]["status"] == "cancelled"
    assert _exports_dir_clean(sub)


def test_cancel_endpoint_then_worker_ends_cancelled(client, sub, tools, monkeypatch):
    from app.routes import scene_export as se
    _vol(sub)
    _inject(status="queued")
    assert client.post(f"{JOBS}/abc123/cancel").json() == {"status": "cancelling"}
    assert _run_worker_bounded(monkeypatch, {"meshes": [_layer()]})
    assert se._EXPORT_SCENE_JOBS["abc123"]["status"] == "cancelled"


def test_worker_without_cancel_request_runs_to_completion(client, sub, tools, monkeypatch):
    from app.routes import scene_export as se
    _vol(sub)
    _inject(status="queued")
    assert _run_worker_bounded(monkeypatch, {"meshes": [_layer()]}, timeout=15)
    job = se._EXPORT_SCENE_JOBS["abc123"]
    assert job["status"] == "completed" and os.path.isfile(job["zip_path"])
    assert job["message"].startswith("Export ready")


def test_worker_logs_are_bounded(client, sub):
    from app.routes import scene_export as se
    _inject(status="running")
    se._update_export_job("abc123", logs=[f"l{i}" for i in range(1000)])
    logs = se._EXPORT_SCENE_JOBS["abc123"]["logs"]
    assert len(logs) == 600 and logs[0] == "l400" and logs[-1] == "l999"
    se._update_export_job("missing-id", status="x")  # silently ignored


# --------------------------------------------- shared helpers, via the job flow
def _job_zip(client, **kw):
    eid = _create(client, **kw)["export_id"]
    job = _wait(client, eid)
    assert job["status"] == "completed", job
    return _zip(client.get(f"{JOBS}/{eid}/download"))


@pytest.mark.parametrize("fmt", ["obj", "stl", "ply", "gltf"])
def test_job_mesh_every_format_has_same_geometry(client, sub, tools, fmt):
    _vol(sub)
    z = _job_zip(client, meshes=[_layer()], mesh_format=fmt)
    V, nf = _geometry(z, f"layers/lesion.{fmt}")
    assert len(V) == 8 and nf == 12
    assert V.min(axis=0).tolist() == FLIPPED_MIN and V.max(axis=0).tolist() == FLIPPED_MAX


def test_job_mesh_duplicate_and_unsafe_names_made_unique(client, sub, tools):
    _vol(sub)
    z = _job_zip(client, meshes=[_layer(name="my layer"), _layer(name="my layer"), _layer(name="a/b?c")])
    assert sorted(n for n in z.namelist() if n.startswith("layers/")) == [
        "layers/a_b_c.stl", "layers/my_layer.stl", "layers/my_layer_2.stl"]


def test_job_tck_tract_copied_with_reference_and_temp_cleaned(client, sub, tools):
    t = sub.add_tck(TRACT)
    z = _job_zip(client, tract_paths=[TRACT], formats=["tck"])
    assert sorted(z.namelist()) == ["export_report.txt", "reference/reference.nii.gz", "whole/whole.tck"]
    assert z.read("whole/whole.tck") == t.read_bytes()
    assert z.read("reference/reference.nii.gz") == sub.paths.structural_preproc.read_bytes()
    assert _exports_dir_clean(sub)


def test_job_tract_reference_falls_back_to_native_t1(client, fake_subject, tools):
    fake_subject.add_tck(TRACT)
    z = _job_zip(client, tract_paths=[TRACT], formats=["tck"])
    native = fake_subject.root / f"sub-{SID}/anat/sub-{SID}_T1w.nii.gz"
    assert z.read("reference/reference.nii.gz") == native.read_bytes()


def test_job_trk_from_tck_uses_converter_and_moves_result(client, sub, tools, monkeypatch):
    from app.services import tract_export as te

    sub.add_tck(TRACT)
    tools.which_missing.discard("nib-tck2trk")
    seen = []

    def fake_convert(argv, source, work_dir, ext, dest):
        seen.append((argv[0], ext))
        dest.write_bytes(b"TRK")
        return True

    monkeypatch.setattr(te, "_nib_convert", fake_convert)
    z = _job_zip(client, tract_paths=[TRACT], formats=["trk"])
    assert z.read("whole/whole.trk") == b"TRK" and seen == [("nib-tck2trk", "trk")]
    assert not (sub.root / "processed/tracts/whole.trk").exists()


def test_job_trk_converter_missing_skips_format(client, sub, tools):
    sub.add_tck(TRACT)
    tools.which_missing.add("nib-tck2trk")
    z = _job_zip(client, tract_paths=[TRACT], formats=["trk"])
    assert not any(n.endswith(".trk") for n in z.namelist())
    assert "reference/reference.nii.gz" in z.namelist()


def test_job_vtk_and_nii_tract_formats_use_converters(client, sub, tools):
    sub.add_tck(TRACT)
    z = _job_zip(client, tract_paths=[TRACT], formats=["vtk", "nii"])
    assert {"whole/whole.vtk", "whole/whole.nii.gz"} <= set(z.namelist())
    tools.assert_called("tckconvert ")
    assert "--binary" in tools.assert_called("scil_tractogram_to_volume.py ").line


def test_job_tract_dicom_via_slicer_includes_reference(client, sub, tools, monkeypatch):
    em.enable_slicer(monkeypatch)
    sub.add_tck(TRACT)
    z = _job_zip(client, tract_paths=[TRACT], formats=["dicom"])
    names = set(z.namelist())
    assert {"whole/whole.dcm", "reference/dicom/reference.dcm"} <= names
    assert "reference/reference.nii.gz" not in names  # DICOM-only selection


def test_job_reference_in_all_selected_formats(client, sub, tools, monkeypatch):
    em.enable_slicer(monkeypatch)
    sub.add_tck(TRACT)
    names = set(_job_zip(client, tract_paths=[TRACT], formats=["tck", "dicom"]).namelist())
    assert {"reference/reference.nii.gz", "reference/dicom/reference.dcm"} <= names
    assert not any(n.endswith("_temp.nii.gz") for n in names)


def test_job_missing_tract_with_a_mesh_is_ignored(client, sub, tools):
    _vol(sub)
    z = _job_zip(client, tract_paths=["processed/tracts/ghost.tck"], formats=["tck"], meshes=[_layer()])
    assert not any(n.endswith(".tck") for n in z.namelist())
    assert "layers/lesion.stl" in z.namelist()


def test_job_tract_without_any_structural_nothing_to_export(client, fake_subject, tools):
    (fake_subject.root / f"sub-{SID}/anat/sub-{SID}_T1w.nii.gz").unlink()
    fake_subject.add_tck(TRACT)
    eid = _create(client, tract_paths=[TRACT], formats=["tck"])["export_id"]
    job = _wait(client, eid)
    assert job["status"] == "error" and job["message"] == "Nothing could be exported"
    assert _exports_dir_clean(fake_subject)
