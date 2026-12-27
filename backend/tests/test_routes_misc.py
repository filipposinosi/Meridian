"""HTTP-level tests for the small routes: pipelines, dicom_import, convert, storage,
subjects, external_tools and dependencies.

Already covered elsewhere (not repeated): health (test_hardening), the basic pipeline CRUD
contract (test_settings), token/host handling of /subjects (test_hardening, test_library),
installer internals (test_dependency_install).
"""
import json
import time

import pytest

SID = "subj-001"


def _real(items, key="id"):
    """Drop the resources/library dirs that list_subjects() sees under the tmp DATA_ROOT."""
    return [i for i in items if i[key].startswith("subj-")]


@pytest.fixture(autouse=True)
def no_network(monkeypatch):
    def boom(*a, **k):
        raise AssertionError("network access attempted")

    import socket
    import urllib.request
    monkeypatch.setattr(urllib.request, "urlopen", boom)
    monkeypatch.setattr(socket, "create_connection", boom)
    try:
        import requests
        monkeypatch.setattr(requests.sessions.Session, "request", boom)
    except ImportError:
        pass


@pytest.fixture
def storage_root(data_root, monkeypatch):
    """storage.py reads core.DATA_ROOT at call time (data_root already points it at the tmp root)."""
    return data_root


# ------------------------------------------------------------------ pipelines
def test_pipeline_create_requires_name_and_modules(client):
    assert client.post("/api/pipelines", json={"modules": ["a"]}).status_code == 422
    assert client.post("/api/pipelines", json={"name": "x"}).status_code == 422
    assert client.post("/api/pipelines", json={"name": "x", "modules": "notalist"}).status_code == 422
    assert client.get("/api/pipelines").json() == []


def test_pipeline_defaults_module_settings_and_lists_in_order(client):
    a = client.post("/api/pipelines", json={"name": "A", "modules": ["m1"]}).json()["pipeline"]
    b = client.post("/api/pipelines", json={"name": "B", "modules": ["m2", "m3"]}).json()["pipeline"]
    assert a["module_settings"] == {} and a["id"] != b["id"]
    listed = client.get("/api/pipelines").json()
    assert [p["name"] for p in listed] == ["A", "B"]
    assert listed[1]["modules"] == ["m2", "m3"]


def test_pipeline_update_replaces_fields_and_persists(client):
    pid = client.post("/api/pipelines", json={"name": "A", "modules": ["m1"]}).json()["pipeline"]["id"]
    body = {"name": "A2", "modules": ["m2"], "module_settings": {"m2": {"k": 1}}}
    r = client.put(f"/api/pipelines/{pid}", json=body)
    assert r.status_code == 200 and r.json()["status"] == "ok"
    stored = client.get("/api/pipelines").json()[0]
    assert stored["id"] == pid and stored["name"] == "A2"
    assert stored["modules"] == ["m2"] and stored["module_settings"] == {"m2": {"k": 1}}
    assert "created_at" in stored
    assert client.put(f"/api/pipelines/{pid}", json={"name": "x"}).status_code == 422
    assert client.put("/api/pipelines/nope", json=body).status_code == 404


def test_pipeline_delete_only_clears_default_when_it_was_the_default(client):
    a = client.post("/api/pipelines", json={"name": "A", "modules": []}).json()["pipeline"]["id"]
    b = client.post("/api/pipelines", json={"name": "B", "modules": []}).json()["pipeline"]["id"]
    client.put(f"/api/pipelines/{a}/set-default")
    assert client.delete(f"/api/pipelines/{b}").status_code == 200
    assert client.get("/api/settings/user_preferences").json()["default_pipeline_id"] == a
    client.delete(f"/api/pipelines/{a}")
    assert client.get("/api/settings/user_preferences").json()["default_pipeline_id"] is None
    assert client.get("/api/pipelines").json() == []


def test_pipeline_set_default_switches_between_pipelines(client):
    a = client.post("/api/pipelines", json={"name": "A", "modules": []}).json()["pipeline"]["id"]
    b = client.post("/api/pipelines", json={"name": "B", "modules": []}).json()["pipeline"]["id"]
    client.put(f"/api/pipelines/{a}/set-default")
    r = client.put(f"/api/pipelines/{b}/set-default")
    assert r.json() == {"status": "ok", "default_pipeline_id": b}
    assert client.get("/api/settings/user_preferences").json()["default_pipeline_id"] == b


# ------------------------------------------------------------------- subjects
def test_subjects_lists_subjects_with_status_and_skips_invalid_names(client, fake_subject, data_root):
    (data_root / ".hidden").mkdir()
    (data_root / "bad name!").mkdir()
    (data_root / "stray.txt").write_text("x")
    r = client.get("/api/subjects")
    assert r.status_code == 200
    subs = _real(r.json()["subjects"])
    assert [s["id"] for s in subs] == ["subj-001", "subj-002"]
    s1 = subs[0]
    assert s1["has_preprocessed"] is False and isinstance(s1["modules"], dict)
    assert s1["created_at"] and s1["modified_at"]
    ids = {s["id"] for s in r.json()["subjects"]}
    assert ".hidden" not in ids and "bad name!" not in ids and "stray.txt" not in ids


def test_subjects_has_preprocessed_flips_with_preproc_t1(client, fake_subject):
    fake_subject.add_nifti("processed/preprocessing/sub-subj-001_desc-preproc_T1w.nii.gz")
    subs = {s["id"]: s for s in client.get("/api/subjects").json()["subjects"]}
    assert subs["subj-001"]["has_preprocessed"] is True
    assert subs["subj-002"]["has_preprocessed"] is False


# -------------------------------------------------------------------- storage
def _fill(root, sid, target, size):
    d = root / sid / "processed" / target / "nested"
    d.mkdir(parents=True, exist_ok=True)
    (d / "blob.bin").write_bytes(b"x" * size)


def test_storage_usage_empty_returns_zero_totals(client, storage_root):
    r = client.get("/api/storage/usage")
    assert r.status_code == 200
    assert r.json() == {"subjects": [], "total_cache_bytes": 0, "total_tmp_bytes": 0}


def test_storage_usage_sums_per_subject_and_skips_clean_ones(client, storage_root):
    _fill(storage_root, "subj-001", "cache", 100)
    _fill(storage_root, "subj-001", "tmp", 30)
    _fill(storage_root, "subj-002", "tmp", 7)
    body = client.get("/api/storage/usage").json()
    assert body["subjects"] == [
        {"subject_id": "subj-001", "cache_bytes": 100, "tmp_bytes": 30},
        {"subject_id": "subj-002", "cache_bytes": 0, "tmp_bytes": 7},
    ]
    assert body["total_cache_bytes"] == 100 and body["total_tmp_bytes"] == 37


def test_storage_usage_does_not_follow_symlinks(client, storage_root, tmp_path_factory):
    outside = tmp_path_factory.mktemp("outside")
    (outside / "big.bin").write_bytes(b"x" * 5000)
    _fill(storage_root, "subj-001", "tmp", 10)
    (storage_root / "subj-001" / "processed" / "tmp" / "link").symlink_to(outside, target_is_directory=True)
    assert client.get("/api/storage/usage").json()["total_tmp_bytes"] == 10


def test_storage_purge_default_removes_cache_only(client, storage_root):
    _fill(storage_root, "subj-001", "cache", 100)
    _fill(storage_root, "subj-001", "tmp", 30)
    _fill(storage_root, "subj-002", "cache", 11)
    r = client.post("/api/storage/purge", json={})
    assert r.status_code == 200
    assert r.json() == {"freed_bytes": 111, "purged_subjects": 2, "targets": ["cache"]}
    assert not (storage_root / "subj-001" / "processed" / "cache").exists()
    assert (storage_root / "subj-001" / "processed" / "tmp" / "nested" / "blob.bin").exists()


def test_storage_purge_both_targets_dedupes_and_leaves_other_data(client, storage_root):
    _fill(storage_root, "subj-001", "cache", 100)
    _fill(storage_root, "subj-001", "tmp", 30)
    keep = storage_root / "subj-001" / "processed" / "tracts" / "keep.tck"
    keep.parent.mkdir(parents=True)
    keep.write_bytes(b"k")
    r = client.post("/api/storage/purge", json={"targets": ["tmp", "cache", "tmp"]})
    assert r.json() == {"freed_bytes": 130, "purged_subjects": 1, "targets": ["tmp", "cache"]}
    assert keep.exists()
    assert client.get("/api/storage/usage").json()["subjects"] == []
    again = client.post("/api/storage/purge", json={"targets": ["cache", "tmp"]}).json()
    assert again["freed_bytes"] == 0 and again["purged_subjects"] == 0


def test_storage_purge_rejects_bad_targets_and_touches_nothing(client, storage_root):
    _fill(storage_root, "subj-001", "cache", 100)
    assert client.post("/api/storage/purge", json={"targets": ["tracts"]}).status_code == 422
    assert client.post("/api/storage/purge", json={"targets": ["../.."]}).status_code == 422
    r = client.post("/api/storage/purge", json={"targets": []})
    assert r.status_code == 400 and "non-empty" in r.json()["detail"]
    assert (storage_root / "subj-001" / "processed" / "cache" / "nested" / "blob.bin").exists()


# --------------------------------------------------------------- dicom_import
@pytest.fixture
def dicom_dir(tmp_path):
    d = tmp_path / "dicoms"
    d.mkdir()
    (d / "1.dcm").write_bytes(b"x")
    return d


@pytest.fixture(autouse=True)
def clean_conversions():
    import app.core as core
    with core.CONV_LOCK:
        core.CONVERSIONS.clear()
    core.CONV_LOGS.clear()
    keys = [k for k in core.RUNS if k.startswith("conv-")]
    yield
    with core.CONV_LOCK:
        core.CONVERSIONS.clear()
    core.CONV_LOGS.clear()
    for k in [k for k in core.RUNS if k.startswith("conv-")] + keys:
        core.RUNS.pop(k, None)


@pytest.mark.parametrize("route", ["/api/convert/start"])
def test_convert_validates_subject_and_dicom_path(client, fake_exec, dicom_dir, tmp_path, route):
    ok_dir = str(dicom_dir)
    assert client.post(route, json={"subject_id": "s"}).status_code == 422
    assert client.post(route, json={"subject_id": "  ", "dicom_path": ok_dir}).status_code == 400
    r = client.post(route, json={"subject_id": "../evil", "dicom_path": ok_dir})
    assert r.status_code == 400
    assert client.post(route, json={"subject_id": "new-subj", "dicom_path": ""}).status_code == 400
    r = client.post(route, json={"subject_id": "new-subj", "dicom_path": str(tmp_path / "missing")})
    assert r.status_code == 400 and "dicom_path" in r.json()["detail"]
    r = client.post(route, json={"subject_id": "new-subj", "dicom_path": str(dicom_dir / "1.dcm")})
    assert r.status_code == 400  # a file, not a directory
    assert fake_exec.calls == []


def _wait_conv(client, cid, want, timeout=5):
    end = time.time() + timeout
    st = {}
    while time.time() < end:
        st = client.get(f"/api/convert/{cid}").json()
        if st.get("status") in want:
            return st
        time.sleep(0.02)
    raise AssertionError(f"conversion {cid} never reached {want}; last={st}")


def test_convert_start_review_and_finalize_flow(client, data_root, fake_exec, dicom_dir, tmp_path, monkeypatch):
    import nibabel as nib
    import numpy as np
    import app.core as core
    out_dir = tmp_path / "dcm_out"
    out_dir.mkdir()
    monkeypatch.setattr("tempfile.mkdtemp", lambda prefix="": str(out_dir))
    monkeypatch.setattr(core, "_generate_snapshot", lambda p: "data:image/png;base64,AAAA")
    t1 = out_dir / "T1_MPRAGE_3.nii.gz"
    nib.save(nib.Nifti1Image(np.zeros((6, 6, 6), dtype=np.float32), np.eye(4)), str(t1))
    (out_dir / "T1_MPRAGE_3.json").write_text(json.dumps({"SeriesDescription": "t1_mprage"}))
    dwi = out_dir / "DTI_5.nii.gz"
    nib.save(nib.Nifti1Image(np.zeros((6, 6, 6, 3), dtype=np.float32), np.eye(4)), str(dwi))
    (out_dir / "DTI_5.json").write_text(json.dumps(
        {"SeriesDescription": "ep2d_diff", "EstimatedTotalReadoutTime": 0.05, "PhaseEncodingAxis": "j"}))
    (out_dir / "DTI_5.bval").write_text("0 1000 1000\n")
    (out_dir / "DTI_5.bvec").write_text("0 1 0\n0 0 1\n0 0 0\n")
    thin = out_dir / "thin_9.nii.gz"
    nib.save(nib.Nifti1Image(np.zeros((6, 6, 2), dtype=np.float32), np.eye(4)), str(thin))
    fake_exec.script("dcm2niix", stdout="Convert 3 DICOM\n")

    r = client.post("/api/convert/start", json={"subject_id": "new-subj", "dicom_path": str(dicom_dir)})
    assert r.status_code == 200
    cid = r.json()["conversion_id"]
    assert cid.startswith("conv-new-subj-")
    st = _wait_conv(client, cid, {"review", "error"})
    assert st["status"] == "review", st
    fake_exec.assert_called("dcm2niix -z y -b y")

    scans = client.get(f"/api/convert/{cid}/scans").json()
    assert scans["status"] == "review"
    by_name = {s["filename"]: s for s in scans["scans"]}
    assert set(by_name) == {"T1_MPRAGE_3.nii.gz", "DTI_5.nii.gz"}  # 2-slice scan dropped
    assert by_name["T1_MPRAGE_3.nii.gz"]["inferred_modality"] == "T1w"
    assert by_name["DTI_5.nii.gz"]["inferred_modality"] == "dwi"
    assert by_name["DTI_5.nii.gz"]["dimensions"] == "6×6×6×3"
    # the run is tracked for the floating run status
    assert core.RUNS[cid]["status"] == "review"

    assignments = {str(t1): "T1w", str(dwi): "dwi", str(thin): "skip"}
    fin = client.post(f"/api/convert/{cid}/finalize", json={"assignments": assignments})
    assert fin.status_code == 200 and fin.json()["status"] == "ok"
    root = data_root / "new-subj" / "sub-new-subj"
    assert (root / "anat" / "sub-new-subj_T1w.nii.gz").exists()
    assert (root / "dwi" / "sub-new-subj_dwi.nii.gz").exists()
    assert (root / "dwi" / "sub-new-subj_dwi.bval").exists()
    patched = json.loads((root / "dwi" / "sub-new-subj_dwi.json").read_text())
    assert patched["TotalReadoutTime"] == 0.05 and patched["PhaseEncodingDirection"] == "j"
    fake_exec.assert_called("dcm2bids_scaffold")
    assert client.get(f"/api/convert/{cid}").json()["status"] == "ok"
    assert core.RUNS[cid]["status"] == "completed"


def test_convert_start_tool_failure_marks_error(client, data_root, fake_exec, dicom_dir, monkeypatch):
    import app.core as core
    fake_exec.script("dcm2niix", returncode=2)
    cid = client.post("/api/convert/start", json={"subject_id": "new-subj", "dicom_path": str(dicom_dir)}).json()["conversion_id"]
    st = _wait_conv(client, cid, {"error"})
    assert "dcm2niix failed" in st["message"]
    assert core.RUNS[cid]["status"] == "error"


def test_convert_start_skips_subject_with_existing_t1(client, fake_subject, fake_exec, dicom_dir):
    fake_exec.strict = True
    cid = client.post("/api/convert/start", json={"subject_id": SID, "dicom_path": str(dicom_dir)}).json()["conversion_id"]
    st = _wait_conv(client, cid, {"skipped"})
    assert st["message"] == "Subject already converted"
    assert fake_exec.calls == []


def test_convert_unknown_conversion_id(client):
    assert client.get("/api/convert/ghost").json() == {"status": "unknown", "message": "Conversion not found"}
    assert client.get("/api/convert/ghost/scans").status_code == 404
    r = client.post("/api/convert/ghost/finalize", json={"assignments": {}})
    assert r.status_code == 404 and "not found" in r.json()["detail"]
    assert client.post("/api/convert/ghost/finalize", json={}).status_code == 422


def test_finalize_missing_source_is_warned_not_fatal_and_scaffold_failure_tolerated(client, data_root, fake_exec):
    import app.core as core
    with core.CONV_LOCK:
        core.CONVERSIONS["conv-x-1"] = {"status": "review", "subject": "x-subj", "scans": [], "temp_dir": None}
    fake_exec.script("dcm2bids_scaffold", returncode=1)
    r = client.post("/api/convert/conv-x-1/finalize", json={"assignments": {"/nope/a.nii.gz": "T1w"}})
    assert r.status_code == 200
    logs = r.json()["logs"]
    assert any("Source missing" in line for line in logs) and any("dcm2bids_scaffold exited 1" in line for line in logs)
    assert not (data_root / "x-subj" / "sub-x-subj" / "anat").exists()


def test_conversion_logs_stream_emits_lines(client):
    import asyncio
    import app.core as core
    from app.routes import dicom_import

    core.CONV_LOGS["c1"] = ["first", "second"]

    class Req:
        n = 2

        async def is_disconnected(self):
            self.n -= 1
            return self.n < 0

    async def drain():
        resp = await dicom_import.conversion_logs("c1", Req())
        assert resp.media_type == "text/event-stream"
        return [c async for c in resp.body_iterator]

    real_sleep = asyncio.sleep

    async def fast_sleep(_s):
        await real_sleep(0)

    dicom_import.asyncio.sleep = fast_sleep
    try:
        chunks = asyncio.run(drain())
    finally:
        dicom_import.asyncio.sleep = real_sleep
    assert chunks == ["data: first\n\n", "data: second\n\n"]


# --------------------------------------------------------------- external_tools
@pytest.fixture
def dsi(monkeypatch):
    from app.routes import external_tools
    state = {"installed": True}
    monkeypatch.setattr(external_tools, "check_optional_dependency",
                        lambda key: {"installed": state["installed"], "error": "gone"})
    monkeypatch.setattr("platform.system", lambda: "Linux")
    created = []
    real_ntf = __import__("tempfile").NamedTemporaryFile

    def ntf(*a, **k):
        f = real_ntf(*a, **k)
        created.append(f.name)
        return f

    monkeypatch.setattr("tempfile.NamedTemporaryFile", ntf)
    yield state
    import os
    for p in created:
        if os.path.exists(p):
            os.unlink(p)


def test_dsi_studio_open_writes_csv_and_launches(client, fake_subject, fake_exec, dsi):
    fake_exec.strict = True
    fake_exec.script("dsi_studio")
    fake_subject.root.joinpath("processed", "tracts", "trk").mkdir(parents=True)
    for n in ("b.trk", "a.trk"):
        fake_subject.root.joinpath("processed", "tracts", "trk", n).write_bytes(b"t")
    r = client.post("/api/dsi-studio/open", json={"subject_id": SID})
    assert r.status_code == 200 and r.json()["status"] == "success"
    csv = open(r.json()["csv_path"]).read().splitlines()
    assert csv[0].startswith("open_fib,") and csv[0].endswith("sub-subj-001_T1w.nii.gz,,")
    assert [line.split(",")[1].rsplit("/", 1)[1] for line in csv[1:]] == ["a.trk", "b.trk"]  # sorted
    call = fake_exec.assert_called("dsi_studio")
    assert call.cmd == ["dsi_studio", r.json()["csv_path"]]


def test_dsi_studio_prefers_preprocessed_t1(client, fake_subject, fake_exec, dsi):
    fake_subject.add_nifti("processed/preprocessing/sub-subj-001_desc-preproc_T1w.nii.gz")
    r = client.post("/api/dsi-studio/open", json={"subject_id": SID})
    first = open(r.json()["csv_path"]).read().splitlines()[0]
    assert "desc-preproc_T1w" in first


def test_dsi_studio_not_installed_is_400_without_launch(client, fake_subject, fake_exec, dsi):
    dsi["installed"] = False
    r = client.post("/api/dsi-studio/open", json={"subject_id": SID})
    assert r.status_code == 400 and "not installed" in r.json()["detail"] and "gone" in r.json()["detail"]
    assert fake_exec.calls == []


def test_dsi_studio_no_anatomical_is_404(client, fake_subject, fake_exec, dsi):
    (fake_subject.root / "sub-subj-001" / "anat" / "sub-subj-001_T1w.nii.gz").unlink()
    r = client.post("/api/dsi-studio/open", json={"subject_id": SID})
    assert r.status_code == 404 and "No anatomical" in r.json()["detail"]
    assert client.post("/api/dsi-studio/open", json={}).status_code == 422
    assert fake_exec.calls == []


def test_dsi_studio_unsupported_platform_and_launch_failure(client, fake_subject, fake_exec, dsi, monkeypatch):
    monkeypatch.setattr("platform.system", lambda: "Windows")
    r = client.post("/api/dsi-studio/open", json={"subject_id": SID})
    assert r.status_code == 500 and "not supported" in r.json()["detail"]  # HTTPException re-wrapped
    monkeypatch.setattr("platform.system", lambda: "Darwin")
    fake_exec.script("dsi_studio.app", returncode=0)
    assert client.post("/api/dsi-studio/open", json={"subject_id": SID}).status_code == 200
    fake_exec.assert_called("/Applications/dsi_studio.app/Contents/MacOS/dsi_studio")


def test_dsi_studio_popen_failure_is_500(client, fake_subject, fake_exec, dsi, monkeypatch):
    import subprocess

    def boom(*a, **k):
        raise OSError("exec format error")

    monkeypatch.setattr(subprocess, "Popen", boom)
    r = client.post("/api/dsi-studio/open", json={"subject_id": SID})
    assert r.status_code == 500 and "exec format error" in r.json()["detail"]


# ----------------------------------------------------------------- dependencies
@pytest.fixture
def install_state():
    from app.services import dependency_install as di
    with di.DEP_INSTALL_LOCK:
        di.DEP_INSTALL_STATUS.clear()
    yield di
    with di.DEP_INSTALL_LOCK:
        di.DEP_INSTALL_STATUS.clear()


def test_dependencies_listing_covers_every_known_dependency(client, fake_exec):
    from app.core import OPTIONAL_DEPENDENCIES
    fake_exec.script("--version", returncode=1)
    r = client.get("/api/dependencies")
    assert r.status_code == 200
    body = r.json()
    assert set(body) == set(OPTIONAL_DEPENDENCIES)
    for key, item in body.items():
        assert item["name"] and item["description"]
        assert isinstance(item["installed"], bool) and "installable" in item and item["os"]
    assert body["dsi_studio"]["installable"] is False
    # pip cannot provide the host binaries these checks run
    assert body["mrtrix3"]["installable"] is False and body["ants"]["installable"] is False
    assert body["nii2mesh"]["installable"] is False


def test_dependency_detail_reports_check_command_result(client, fake_exec):
    fake_exec.script("mrconvert --version", stdout="mrconvert 3.0.4\n")
    r = client.get("/api/dependencies/mrtrix3")
    assert r.status_code == 200
    body = r.json()
    assert body["key"] == "mrtrix3" and body["installed"] is True and body["version"] == "mrconvert 3.0.4"
    assert body["error"] is None and body["installable"] is False and body["install_command"] is None
    fake_exec.assert_called("mrconvert --version")


def test_dependency_detail_not_installed_and_unknown(client, fake_exec):
    fake_exec.script("mrconvert --version", returncode=127)
    body = client.get("/api/dependencies/mrtrix3").json()
    assert body["installed"] is False and body["version"] is None and "127" in body["error"]
    r = client.get("/api/dependencies/not-a-dep")
    assert r.status_code == 404 and "not found" in r.json()["detail"]


def test_dependency_install_unknown_and_not_installable(client, fake_exec, install_state):
    assert client.post("/api/dependencies/install", json={"dep_key": "nope"}).status_code == 404
    r = client.post("/api/dependencies/install", json={"dep_key": "dsi_studio"})
    assert r.status_code == 400 and "not installable" in r.json()["detail"]
    assert client.post("/api/dependencies/install", json={}).status_code == 422
    assert fake_exec.calls == []
    assert client.get("/api/dependencies/dsi_studio/status").json()["status"] == "idle"


def test_dependency_install_rejects_concurrent_install(client, fake_exec, install_state):
    install_state.DEP_INSTALL_STATUS["tractseg"] = {"status": "installing", "progress": 5, "error_msg": None, "logs": []}
    r = client.post("/api/dependencies/install", json={"dep_key": "tractseg"})
    assert r.status_code == 400 and "already being installed" in r.json()["detail"]
    assert fake_exec.calls == []


def test_dependency_install_runs_commands_under_fake_exec(client, fake_exec, install_state, monkeypatch):
    """Route starts the worker thread; the worker's commands all go through fake_exec."""
    from app.routes import dependencies as routes
    seen = {}

    def worker(key):
        import subprocess
        subprocess.run(["uv", "pip", "install", "mrtrix3"], capture_output=True)
        with install_state.DEP_INSTALL_LOCK:
            install_state.DEP_INSTALL_STATUS[key].update(status="completed", progress=100)
        seen["key"] = key

    monkeypatch.setattr(routes, "_install_dependency_thread", worker)
    r = client.post("/api/dependencies/install", json={"dep_key": "tractseg"})
    assert r.status_code == 200 and r.json() == {"status": "started", "dep_key": "tractseg"}
    end = time.time() + 5
    while time.time() < end and seen.get("key") is None:
        time.sleep(0.01)
    assert seen == {"key": "tractseg"}
    st = client.get("/api/dependencies/tractseg/status").json()
    assert st["status"] == "completed" and st["progress"] == 100
    fake_exec.assert_called("uv pip install mrtrix3")


def test_dependency_install_real_worker_pip_failure_reports_error(client, fake_exec, install_state):
    """Unstubbed worker for a pip dependency: every spawned command fails -> status 'error'."""
    fake_exec.script("", returncode=1)  # all commands fail; nothing can reach the network
    r = client.post("/api/dependencies/install", json={"dep_key": "tractseg"})
    assert r.status_code == 200
    end = time.time() + 10
    st = {}
    while time.time() < end:
        st = client.get("/api/dependencies/tractseg/status").json()
        if st["status"] in ("error", "completed"):
            break
        time.sleep(0.02)
    assert st["status"] == "error" and st["error_msg"]
    assert st["logs"][0].startswith("Starting installation of")
    assert fake_exec.calls  # commands were attempted, but only through the fake


def test_dependency_status_returns_stored_state(client, install_state):
    assert client.get("/api/dependencies/tractseg/status").json() == {
        "status": "idle", "progress": 0, "error_msg": None, "logs": []}
    install_state.DEP_INSTALL_STATUS["tractseg"] = {"status": "installing", "progress": 40, "error_msg": None, "logs": ["a"]}
    assert client.get("/api/dependencies/tractseg/status").json()["progress"] == 40


def test_dependency_stream_idle_and_completed(client, install_state):
    r = client.get("/api/dependencies/mrtrix3/stream")
    assert r.status_code == 200 and r.headers["content-type"].startswith("text/event-stream")
    assert r.text == f"data: {json.dumps({'status': 'idle', 'progress': 0})}\n\n"
    install_state.DEP_INSTALL_STATUS["mrtrix3"] = {"status": "completed", "progress": 100, "error_msg": None, "logs": ["done"]}
    events = [json.loads(line[6:]) for line in client.get("/api/dependencies/mrtrix3/stream").text.split("\n\n") if line]
    assert events == [{"status": "completed", "progress": 100, "error_msg": None, "logs": ["done"]}]
    install_state.DEP_INSTALL_STATUS["mrtrix3"] = {"status": "error", "progress": 10, "error_msg": "x", "logs": []}
    events = [json.loads(line[6:]) for line in client.get("/api/dependencies/mrtrix3/stream").text.split("\n\n") if line]
    assert len(events) == 1 and events[0]["status"] == "error"


def _seed_conv(core, tmp_path, name="a.nii.gz"):
    tmp = tmp_path / "conv_tmp"
    tmp.mkdir()
    (tmp / name).write_bytes(b"x")
    with core.CONV_LOCK:
        core.CONVERSIONS["conv-sec-1"] = {"status": "review", "subject": "sec-subj", "scans": [], "temp_dir": str(tmp)}
    return tmp


def test_finalize_rejects_source_outside_temp_dir(client, data_root, fake_exec, tmp_path):
    import app.core as core
    _seed_conv(core, tmp_path)
    secret = tmp_path / "secret.nii.gz"
    secret.write_bytes(b"s")
    r = client.post("/api/convert/conv-sec-1/finalize", json={"assignments": {str(secret): "T1w"}})
    assert r.status_code == 404 and "outside" in r.json()["detail"]
    assert not (data_root / "sec-subj" / "sub-sec-subj" / "anat").exists()


def test_finalize_rejects_traversal_modality(client, data_root, fake_exec, tmp_path):
    import app.core as core
    tmp = _seed_conv(core, tmp_path)
    r = client.post("/api/convert/conv-sec-1/finalize",
                    json={"assignments": {str(tmp / "a.nii.gz"): "../../../evil"}})
    assert r.status_code == 404 and "Invalid modality" in r.json()["detail"]
    assert not (data_root / "sec-subj" / "sub-sec-subj" / "anat").exists()


def test_finalize_accepts_source_inside_temp_dir(client, data_root, fake_exec, tmp_path):
    import app.core as core
    tmp = _seed_conv(core, tmp_path)
    r = client.post("/api/convert/conv-sec-1/finalize", json={"assignments": {str(tmp / "a.nii.gz"): "FLAIR"}})
    assert r.status_code == 200
    assert (data_root / "sec-subj" / "sub-sec-subj" / "anat" / "sub-sec-subj_FLAIR.nii.gz").exists()


def test_storage_usage_and_purge_503_when_library_unmounted(client, data_root, monkeypatch):
    monkeypatch.setattr("app.core.DATA_ROOT", data_root / "not-mounted")
    assert client.get("/api/storage/usage").status_code == 503
    assert client.post("/api/storage/purge", json={"targets": ["cache"]}).status_code == 503


def test_dependency_detail_installable_matches_list_on_unsupported_platform(client, fake_exec, monkeypatch):
    from app import core
    installer_key = next(k for k, d in core.OPTIONAL_DEPENDENCIES.items()
                         if d.get("installable") and d.get("install_type") == "installer")
    monkeypatch.setattr(core.platform, "system", lambda: "Windows")
    fake_exec.script("", returncode=127)
    detail = client.get(f"/api/dependencies/{installer_key}").json()
    listing = client.get("/api/dependencies").json()[installer_key]
    assert detail["installable"] is False and listing["installable"] is False


def test_convert_logs_stream_ends_for_unknown_and_finished_conversion(client):
    from app import core
    r = client.get("/api/convert/conv-nope/logs")
    assert r.status_code == 200 and r.text == ""
    with core.CONV_LOCK:
        core.CONVERSIONS["conv-done"] = {"status": "ok"}
    with core.CONV_LOG_LOCK:
        core.CONV_LOGS["conv-done"] = ["a", "b"]
    try:
        r = client.get("/api/convert/conv-done/logs")
        assert r.text == "data: a\n\ndata: b\n\n"
    finally:
        core.CONVERSIONS.pop("conv-done", None)
        core.CONV_LOGS.pop("conv-done", None)


def test_storage_usage_unmounted_library_is_503(client, monkeypatch, tmp_path):
    monkeypatch.setattr("app.core.DATA_ROOT", tmp_path / "missing-drive")
    assert client.get("/api/storage/usage").status_code == 503
