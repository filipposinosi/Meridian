"""Regression tests for the pre-release audit fixes (security, ordering, atomicity, cleanup)."""
import json
import shutil
import threading
import time

import nibabel as nib
import numpy as np
import pytest
from fastapi import HTTPException

from app.routes import longitudinal as lg

P = "/api/patients"
SID = "subj-001"
BASE = f"/api/subjects/{SID}"


# ------------------------------------------------------------ 1. packaged token

def test_packaged_build_without_token_refuses_to_start():
    from app.main import enforce_packaged_token
    with pytest.raises(RuntimeError, match="LOOPBACK_TOKEN"):
        enforce_packaged_token(True, "")
    enforce_packaged_token(True, "tok")
    enforce_packaged_token(False, "")  # hand-started dev mode keeps working


def test_packaged_import_fails_closed(monkeypatch):
    import subprocess
    import sys
    env = {"MERIDIAN_PACKAGED": "1", "PATH": "/usr/bin:/bin", "MERIDIAN_LOOPBACK_TOKEN": ""}
    out = subprocess.run([sys.executable, "-c", "import app.main"], env=env, capture_output=True, text=True,
                         cwd=str(__import__("pathlib").Path(__file__).resolve().parents[1]))
    assert out.returncode != 0 and "MERIDIAN_LOOPBACK_TOKEN" in out.stderr


# ------------------------------------------------- 2/3/4/5 longitudinal

@pytest.mark.parametrize("bad", ["..\\evil", "C:evil", "a\\b", "a/b", "/abs", ".hidden", "x.", "a:b"])
def test_patient_id_rejects_separators_and_drive_prefixes(bad):
    with pytest.raises(HTTPException) as e:
        lg._patient_path(bad)
    assert e.value.status_code == 400


def test_timepoint_subject_id_is_validated(client, fake_subject):
    r = client.post(P, json={"patient_id": "p", "timepoints": [{"subject_id": "..", "date": "2025-01-01", "label": "x"}]})
    assert r.status_code == 400
    r = client.post(P, json={"patient_id": "p", "timepoints": [{"subject_id": "a/b", "date": "2025-01-01", "label": "x"}]})
    assert r.status_code == 400


def test_compute_tractometry_rejects_escaping_tract(fake_subject):
    for bad in ("/etc/passwd", "../../x.tck", "..\\x.tck"):
        with pytest.raises(HTTPException) as e:
            lg._compute_tractometry(SID, bad)
        assert e.value.status_code == 400


def test_tractometry_endpoint_rejects_escaping_tract(client, fake_subject):
    client.post(P, json={"patient_id": "p", "timepoints": [{"subject_id": SID, "date": "2025-01-01", "label": "x"}]})
    r = client.get(f"{P}/p/longitudinal/tractometry", params={"tract": "../../etc/passwd"})
    assert r.status_code == 400


def _seg(root, sid, labels, name="aseg.nii.gz", sub="processed/segmentations"):
    data = np.zeros((4, 4, 4), dtype=np.int32)
    flat = data.reshape(-1)
    pos = 0
    for lab, n in labels.items():
        flat[pos:pos + n] = lab
        pos += n
    p = root / sid / sub / name
    p.parent.mkdir(parents=True, exist_ok=True)
    nib.save(nib.Nifti1Image(data, np.eye(4)), str(p))
    return p


def test_deltas_use_chronological_order_not_insertion_order(client, data_root):
    for sid in ("subj-pre", "subj-post"):
        (data_root / sid / f"sub-{sid}").mkdir(parents=True)
    _seg(data_root, "subj-pre", {3: 10})
    _seg(data_root, "subj-post", {3: 4})
    # follow-up inserted first, baseline appended later
    client.post(P, json={"patient_id": "ooo", "timepoints": [
        {"subject_id": "subj-post", "date": "2025-06-01", "label": "post"}]})
    r = client.post(f"{P}/ooo/timepoints", json={"action": "add", "timepoint": {
        "subject_id": "subj-pre", "date": "2025-01-01", "label": "pre"}})
    assert r.status_code == 200
    body = client.get(f"{P}/ooo/longitudinal/volumes").json()
    assert [t["label"] for t in body["timepoints"]] == ["pre", "post"]
    d = body["deltas"][0]
    assert d["volumes_mm3"] == [10.0, 4.0] and d["absolute_change_mm3"] == -6.0
    summ = client.get(f"{P}/ooo/longitudinal/summary").json()["volume_changes"][0]
    assert summ["first_volume_mm3"] == 10.0 and summ["absolute_change_mm3"] == -6.0


def test_undated_timepoints_keep_insertion_order_and_go_last():
    p = {"timepoints": [{"date": "", "label": "u1"}, {"date": "2025-02-01", "label": "b"},
                        {"date": "2025-01-01", "label": "a"}, {"date": "garbage", "label": "u2"}]}
    assert [t["label"] for t in lg._ordered_timepoints(p)] == ["a", "b", "u1", "u2"]
    p = {"timepoints": [{"date": "", "label": "x"}, {"date": "", "label": "y"}]}
    assert [t["label"] for t in lg._ordered_timepoints(p)] == ["x", "y"]


def test_metric_map_is_exact_scalar_name_not_substring(fake_subject, monkeypatch):
    import subprocess
    from types import SimpleNamespace
    fake_subject.add_tck("processed/tracts/tck/af.tck")
    fake_subject.add_nifti("processed/dwi/dilated_mask.nii.gz")  # matches '*ad*' / '*fa*'-style globs
    fake_subject.add_nifti("processed/a_fat.nii.gz")
    ad = fake_subject.add_nifti("processed/recon/scalar_ad.nii.gz")
    seen = []

    def run(argv, **kw):
        seen.append([str(a) for a in argv])
        if argv[0] == "tckresample":
            shutil.copy(argv[1], argv[2])
        if argv[0] == "tcksample":
            np.savetxt(argv[3], np.array([[1.0, 2.0]]))
        return SimpleNamespace(returncode=0)
    monkeypatch.setattr(subprocess, "run", run)
    lg._compute_tractometry(SID, "processed/tracts/tck/af.tck", metric="ad", n_points=2)
    assert [a for a in seen if a[0] == "tcksample"][0][2] == str(ad)
    with pytest.raises(FileNotFoundError):
        lg._compute_tractometry(SID, "processed/tracts/tck/af.tck", metric="fa")


def test_patient_write_is_atomic_and_concurrent_adds_keep_all(client, data_root, monkeypatch):
    for i in range(6):
        (data_root / f"s{i}" / f"sub-s{i}").mkdir(parents=True)
    client.post(P, json={"patient_id": "cc", "timepoints": []})
    real = lg._write_patient

    def slow(data):
        time.sleep(0.02)
        real(data)
    monkeypatch.setattr(lg, "_write_patient", slow)
    errs = []

    def add(i):
        r = client.post(f"{P}/cc/timepoints", json={"action": "add", "timepoint": {
            "subject_id": f"s{i}", "date": f"2025-01-0{i + 1}", "label": str(i)}})
        errs.append(r.status_code)
    ts = [threading.Thread(target=add, args=(i,)) for i in range(6)]
    [t.start() for t in ts]
    [t.join() for t in ts]
    assert errs == [200] * 6
    assert len(client.get(f"{P}/cc").json()["timepoints"]) == 6
    pdir = data_root / ".meridian" / "patients"
    assert [f.name for f in pdir.iterdir()] == ["cc.json"]  # no stray temp files


def test_patient_and_clinical_use_atomic_writer(client, fake_subject, monkeypatch):
    calls = []
    import app.services.persistence as per
    real = per.write_json_atomic
    import app.routes.clinical as clin
    monkeypatch.setattr(clin, "write_json_atomic", lambda p, v: (calls.append(p), real(p, v)))
    assert client.put(f"{BASE}/clinical", json={"clinical": {"age": 5, "junk": 1}}).status_code == 200
    assert calls and calls[0].name == "clinical.json"
    assert json.loads(calls[0].read_text()) == {"age": 5}


# ------------------------------------------------------- 6. lesion / aseg decoys

def _nii(path, voxels, zooms=(1, 1, 1)):
    arr = np.zeros((10, 10, 10), dtype=np.float32)
    arr.reshape(-1)[:voxels] = 1
    path.parent.mkdir(parents=True, exist_ok=True)
    nib.save(nib.Nifti1Image(arr, np.diag([*zooms, 1.0])), str(path))


def test_lesion_volume_ignores_decoys(client, fake_subject):
    r = fake_subject.root / "processed"
    _nii(r / "lesion.nii.gz", 500)                                    # shortest-path decoy would win
    _nii(r / "cache/lesion_t1.nii.gz", 600)
    _nii(r / "session_temps/s1/lesion_warped.nii.gz", 700)
    _nii(r / "registered/sub-x_lesion_space-mni.nii.gz", 800)
    _nii(r / "inpaint/lesion_inpainted_T1w.nii.gz", 900)
    _nii(r / "segmentations/lesion/sub-subj-001_space-qsiprep_desc-gliomoda_lesion.nii.gz", 50)
    (r / "lesion.nii.gz").unlink()  # keep only decoys + the real mask; real one must be chosen
    (r / "cache/lesion_t1.nii.gz").touch()
    body = client.get(f"{BASE}/lesion-volume").json()
    assert body["found"] is True and body["voxel_count"] == 50
    assert "desc-gliomoda" in body["path"]


def test_lesion_volume_only_decoys_means_not_found(client, fake_subject):
    r = fake_subject.root / "processed"
    _nii(r / "cache/lesion.nii.gz", 10)
    _nii(r / "session_temps/s/lesion.nii.gz", 10)
    _nii(r / "x_lesion_space-mni.nii.gz", 10)
    assert client.get(f"{BASE}/lesion-volume").json()["found"] is False


def test_aseg_selection_skips_cache_and_warped_copies(client, fake_subject, data_root):
    root = data_root
    _seg(root, SID, {3: 9}, name="aseg.nii.gz", sub="processed/segmentations/fs")
    _seg(root, SID, {3: 1}, name="aseg_no24.nii.gz", sub="processed/cache/aseg")
    _seg(root, SID, {3: 2}, name="aseg_space-mni.nii.gz", sub="processed/segmentations")
    _seg(root, SID, {3: 3}, name="aseg.nii.gz", sub="processed/session_temps/s1")
    body = client.get(f"{BASE}/segmentation-stats").json()
    assert body["path"].endswith("fs/aseg.nii.gz") and body["structures"][0]["voxel_count"] == 9
    assert lg._subject_volumes(SID) == {3: 9.0}


# ---------------------------------------------------------- 7. tractometry cache

def test_tractometry_cache_ignores_cache_in_library_path_and_keys_on_scalar_mtime(fake_subject, monkeypatch):
    import os
    import subprocess
    from types import SimpleNamespace
    from app.routes import tractometry as tm

    # a library living under a '.../cache/...' dir must not hide lesion masks
    from types import SimpleNamespace as NS
    subj = fake_subject.root.parent / "cache" / "lib" / "s"
    mask = subj / "processed" / "segmentations" / "lesion.nii.gz"
    mask.parent.mkdir(parents=True)
    mask.touch()
    (subj / "processed" / "cache").mkdir()
    (subj / "processed" / "cache" / "lesion_copy.nii.gz").touch()
    assert tm._find_lesion_mask(NS(main_folder=subj)) == mask

    fake_subject.add_tck("processed/tracts/a/af.tck")
    fake_subject.add_tck("processed/tracts/b/af.tck")
    scalar = fake_subject.add_nifti("processed/recon/scalar_fa.nii.gz")
    runs = []

    def run(argv, **kw):
        runs.append(argv[0])
        if argv[0] == "tckresample":
            shutil.copy(argv[-2], argv[-1])
        if argv[0] == "tcksample":
            np.savetxt(argv[-1], np.ones((2, 10)))
        return SimpleNamespace(returncode=0)
    monkeypatch.setattr(subprocess, "run", run)
    monkeypatch.setattr(tm.shutil, "which", lambda n: "/x/" + n)
    tm._compute_subject_tractometry(SID, "processed/tracts/a/af.tck", "fa", 10)
    n = len(runs)
    tm._compute_subject_tractometry(SID, "processed/tracts/a/af.tck", "fa", 10)
    assert len(runs) == n  # cached
    tm._compute_subject_tractometry(SID, "processed/tracts/b/af.tck", "fa", 10)
    assert len(runs) == 2 * n  # same basename, other folder: own cache entry
    later = time.time() + 50
    os.utime(scalar, (later, later))
    tm._compute_subject_tractometry(SID, "processed/tracts/a/af.tck", "fa", 10)
    assert len(runs) == 3 * n  # recomputed scalar map invalidates


# ---------------------------------------------------------------- 8. logs SSE

def test_logs_sse_ends_when_run_finished_and_drained(client, monkeypatch):
    import asyncio
    from app import core
    from app.routes import runs as runs_routes

    async def nosleep(s):
        return None
    monkeypatch.setattr(runs_routes.asyncio, "sleep", nosleep)
    core.append_log("done-run", "line one")
    path = core._run_log_path("done-run")
    with open(path, "ab") as f:
        f.write(b"partial tail without newline")
    with core.RUN_LOCK:
        core.RUNS["done-run"] = {"status": "completed"}

    class Req:
        async def is_disconnected(self):
            return False  # client never leaves: the server must end the stream itself

    resp = asyncio.run(runs_routes.stream_logs("done-run", Req()))

    async def go():
        return [c async for c in resp.body_iterator]
    chunks = asyncio.run(asyncio.wait_for(go(), 5))
    with core.RUN_LOCK:
        core.RUNS.pop("done-run", None)
    assert any("line one" in c for c in chunks) and chunks[-1].startswith("data: partial tail")


# ----------------------------------------------------------- 10. dependencies

def test_install_thread_is_daemon_and_exception_sets_error(client, monkeypatch):
    import app.routes.dependencies as dr
    from app.services.dependency_install import DEP_INSTALL_STATUS
    started = {}

    def boom(key):
        raise RuntimeError("kaboom")
    monkeypatch.setattr(dr, "_install_dependency_thread", boom)
    real_thread = threading.Thread

    class T(real_thread):
        def __init__(self, *a, **k):
            started["daemon"] = k.get("daemon")
            super().__init__(*a, **k)
    monkeypatch.setattr(threading, "Thread", T)
    key = next(k for k, v in dr.OPTIONAL_DEPENDENCIES.items() if dr.is_dependency_installable(v))
    DEP_INSTALL_STATUS.pop(key, None)
    assert client.post("/api/dependencies/install", json={"dep_key": key}).status_code == 200
    for _ in range(100):
        if DEP_INSTALL_STATUS[key]["status"] == "error":
            break
        time.sleep(0.02)
    assert started["daemon"] is True
    assert DEP_INSTALL_STATUS[key]["status"] == "error" and "kaboom" in DEP_INSTALL_STATUS[key]["error_msg"]
    snap = client.get(f"/api/dependencies/{key}/status").json()
    assert snap["status"] == "error"
    DEP_INSTALL_STATUS[key]["logs"].append("later")
    assert "later" not in snap["logs"]  # a copy, not the live dict
    DEP_INSTALL_STATUS.pop(key, None)


# ---------------------------------------------------------- 11. uninstall states

def test_uninstall_blocked_for_every_active_run_state(monkeypatch):
    from app import core
    from app.services import dependency_uninstall as du
    key = next(k for k, v in core.OPTIONAL_DEPENDENCIES.items()
               if v.get("install_type") not in ("installer",) and k not in du.MANUAL_HINTS)
    assert {"starting", "waiting", "cancelling"} <= du.ACTIVE_RUN_STATES
    for state in ("starting", "queued", "running", "cancelling", "waiting"):
        monkeypatch.setitem(core.RUNS, "r1", {"status": state})
        with pytest.raises(du.UninstallError, match="run is active"):
            du.uninstall_dependency(key)


# ---------------------------------------------------------------- 12. library

def test_corrupt_library_json_falls_back_and_is_reported(isolated_app_state):
    from app.services.library import LibraryService
    paths = isolated_app_state
    paths.library_file.parent.mkdir(parents=True, exist_ok=True)
    paths.library_file.write_text("{not json")
    before = paths.library_file.read_bytes()
    svc = LibraryService(paths)  # must not raise
    assert svc.active_root == paths.default_library
    st = svc.status()
    assert st["config_error"] and "library" in st["config_error"].lower() or st["config_error"]
    assert paths.library_file.read_bytes() == before  # never overwritten or deleted
    paths.library_file.write_text(json.dumps({"schema_version": 2, "root": "x"}))
    assert LibraryService(paths).status()["config_error"]


def test_healthy_library_reports_no_config_error(isolated_app_state):
    from app.services.library import LibraryService
    assert LibraryService(isolated_app_state).status()["config_error"] is None


# ------------------------------------------------------------ 13. DSI trk cache

def test_trk_cache_name_differs_for_same_stem_in_different_folders(fake_subject, tmp_path):
    from app.routes import external_tools as et
    a = fake_subject.add_tck("processed/tracts/a/af.tck")
    b = fake_subject.add_tck("processed/tracts/b/af.tck")
    ref = fake_subject.root / f"sub-{SID}/anat/sub-{SID}_T1w.nii.gz"
    out = tmp_path / "trk"
    ta = et.convert_tract_to_trk(a, ref, out, fake_subject.root)
    tb = et.convert_tract_to_trk(b, ref, out, fake_subject.root)
    assert ta != tb and ta.stem.startswith("af_") and tb.stem.startswith("af_")
    assert et.convert_tract_to_trk(a, ref, out, fake_subject.root) == ta


# ------------------------------------------------------------ 14. scene export

def test_scene_export_worker_exception_sets_error_and_cleans_temp(client, fake_subject, monkeypatch):
    from app.routes import scene_export as se
    se._EXPORT_SCENE_JOBS["j1"] = {"export_id": "j1", "subject_id": SID, "status": "running", "logs": []}
    fake_subject.add_tck("processed/tracts/a.tck")

    def fake_core(temp_path, *a, **k):
        (temp_path / "tracts").mkdir(exist_ok=True)
        (temp_path / "tracts" / "out.tck").write_bytes(b"x")  # real content so the worker reaches packing
        return []
    monkeypatch.setattr(se, "_convert_tracts_core", fake_core)
    import zipfile

    def boom(*a, **k):
        raise RuntimeError("converter exploded")
    monkeypatch.setattr(zipfile, "ZipFile", boom)
    se._export_scene_worker("j1", SID, {"tract_paths": ["processed/tracts/a.tck"], "formats": ["tck"]})
    job = se._EXPORT_SCENE_JOBS.pop("j1")
    assert job["status"] == "error" and "converter exploded" in job["message"]
    exports = fake_subject.root / "processed" / "exports"
    assert not [p for p in exports.iterdir() if p.name.startswith("tmp_")]


# ---------------------------------------------------------------- 15. purge

def test_storage_purge_refused_while_run_active(client, fake_subject, monkeypatch):
    from app import core
    cache = fake_subject.root / "processed" / "cache"
    cache.mkdir(parents=True, exist_ok=True)
    (cache / "x.bin").write_bytes(b"1234")
    monkeypatch.setitem(core.RUNS, "r1", {"status": "waiting"})
    r = client.post("/api/storage/purge", json={"targets": ["cache"]})
    assert r.status_code == 409 and "run is active" in r.json()["detail"]
    assert (cache / "x.bin").exists()
    monkeypatch.setitem(core.RUNS, "r1", {"status": "completed"})
    r = client.post("/api/storage/purge", json={"targets": ["cache"]})
    assert r.status_code == 200 and not cache.exists()
