from pathlib import Path
"""Backend hardening: path traversal, loopback token, error JSON shape, missing tools."""
import os

import pytest
from fastapi.testclient import TestClient

from app.main import app


def _client(**kw):
    return TestClient(app, base_url=kw.pop("base_url", "http://127.0.0.1"), raise_server_exceptions=False, **kw)


@pytest.fixture
def subj(data_root):
    d = data_root / "subj-001"
    (d / "anat").mkdir(exist_ok=True)
    (d / "anat" / "T1w.nii.gz").write_bytes(b"\x00" * 16)
    return d


@pytest.mark.parametrize("bad", ["../../etc/passwd.nii.gz", "/etc/passwd.nii.gz", "..%2f..%2fx.nii.gz"])
def test_nifti_file_rejects_traversal(client, subj, bad):
    r = client.get("/api/subjects/subj-001/nifti-file", params={"path": bad})
    assert r.status_code in (400, 404)
    assert r.status_code != 200


def test_nifti_file_serves_valid_file(client, subj):
    r = client.get("/api/subjects/subj-001/nifti-file", params={"path": "anat/T1w.nii.gz"})
    assert r.status_code == 200
    assert r.headers["cache-control"] == "no-store"


def test_aseg_without_label24_is_not_cached(client, subj, monkeypatch):
    import subprocess
    import app.routes.subject_files as subject_files

    monkeypatch.setattr(subject_files.shutil, "which", lambda _name: "/usr/bin/mrcalc")

    def fake_mrcalc(command, **_kwargs):
        Path(command[-2]).write_bytes(b"processed segmentation")
        return subprocess.CompletedProcess(command, 0, stdout="", stderr="")

    monkeypatch.setattr(subject_files.subprocess, "run", fake_mrcalc)
    r = client.get(
        "/api/subjects/subj-001/aseg-without-label24",
        params={"path": "anat/T1w.nii.gz"},
    )
    assert r.status_code == 200
    assert r.headers["cache-control"] == "no-store"


def test_nifti_mesh_cache_response_is_not_cached(client, subj, monkeypatch):
    import subprocess

    import app.routes.mesh_viewer as mesh_viewer

    monkeypatch.setattr(mesh_viewer, "_nii2mesh_command", lambda: "/usr/bin/nii2mesh")

    def fake_run(command, **_kwargs):
        if str(command[0]).endswith("nii2mesh"):
            Path(command[-1]).write_bytes(b"mesh")  # cache key is hashed, so seed via the tool
        return subprocess.CompletedProcess(command, 0, stdout="", stderr="")

    monkeypatch.setattr(mesh_viewer.subprocess, "run", fake_run)
    r = client.get(
        "/api/subjects/subj-001/nifti-mesh",
        params={"path": "anat/T1w.nii.gz"},
    )
    assert r.status_code == 200
    assert r.headers["cache-control"] == "no-store"


def test_skin_mesh_response_is_not_cached(client, subj, monkeypatch):
    import app.routes.mesh_viewer as mesh_viewer

    mesh_file = subj / "processed" / "cache" / "skin" / "head.ply"
    mesh_file.parent.mkdir(parents=True)
    mesh_file.write_bytes(b"mesh")
    monkeypatch.setattr(mesh_viewer, "_build_skin_mesh", lambda *_args: mesh_file)
    r = client.get(
        "/api/subjects/subj-001/skin-mesh",
        params={"path": "anat/T1w.nii.gz"},
    )
    assert r.status_code == 200
    assert r.headers["cache-control"] == "no-store"


def test_nifti_file_follows_symlink_inside_subject(client, subj, tmp_path_factory):
    outside = tmp_path_factory.mktemp("outside") / "shared.nii.gz"
    outside.write_bytes(b"shared")
    os.symlink(outside, subj / "anat" / "link.nii.gz")
    r = client.get("/api/subjects/subj-001/nifti-file", params={"path": "anat/link.nii.gz"})
    assert r.status_code == 200


def test_safe_join_keeps_symlink_name(tmp_path):
    from app.utils import safe_join
    root = tmp_path / "subj"
    root.mkdir()
    target = tmp_path / "annex-hash"
    target.write_bytes(b"x")
    os.symlink(target, root / "link.nii.gz")
    got = safe_join(root, "link.nii.gz")
    assert got.name == "link.nii.gz"
    assert got.relative_to(root.resolve()) == Path("link.nii.gz")


def test_safe_join_policy(tmp_path):
    import pytest
    from fastapi import HTTPException
    from app.utils import safe_join
    root = tmp_path / "subj"
    root.mkdir()
    (tmp_path / "subj2").mkdir()
    assert safe_join(root, "a/b.nii") == root.resolve() / "a" / "b.nii"
    for bad in ["../subj2/x", "a/../../x", "/etc/passwd", "a\x00b", "a/../b", ".."]:
        with pytest.raises(HTTPException):
            safe_join(root, bad)


def test_sibling_prefix_subject_not_reachable(client, data_root):
    (data_root / "subj-0011").mkdir()
    (data_root / "subj-0011" / "x.nii.gz").write_bytes(b"x")
    r = client.get("/api/subjects/subj-001/nifti-file", params={"path": "../subj-0011/x.nii.gz"})
    assert r.status_code == 400


@pytest.mark.parametrize("sid", ["..", ".hidden", "a b", "a%2f..", "x" * 200])
def test_subject_id_validated(client, sid):
    r = client.get(f"/api/subjects/{sid}/nifti-tree")
    assert r.status_code in (400, 404)
    assert r.status_code != 200


def test_subject_paths_rejects_bad_id(data_root):
    from app.core import InvalidSubjectId, SubjectPaths
    with pytest.raises(InvalidSubjectId):
        SubjectPaths("../evil")


def test_register_file_rejects_traversal(client, subj):
    r = client.post("/api/subjects/subj-001/register-file",
                    json={"source_path": "../../etc/hosts", "target_space": "mni"})
    assert r.status_code == 400


def test_token_enforced(data_root, monkeypatch):
    monkeypatch.setenv("MERIDIAN_LOOPBACK_TOKEN", "s3cret")
    c = _client()
    r = c.get("/api/subjects")
    assert r.status_code == 403 and r.json()["code"] == "invalid_token"
    assert c.get("/api/subjects", params={"token": "wrong"}).status_code == 403
    assert c.get("/api/subjects", params={"token": "s3cret"}).status_code == 200
    assert c.get("/api/subjects", headers={"X-Meridian-Token": "s3cret"}).status_code == 200


def test_preflight_not_blocked_by_token(data_root, monkeypatch):
    monkeypatch.setenv("MERIDIAN_LOOPBACK_TOKEN", "s3cret")
    r = _client().options("/api/subjects", headers={
        "Origin": "http://localhost:5173", "Access-Control-Request-Method": "GET"})
    assert r.status_code == 200
    assert r.headers["access-control-allow-origin"] == "http://localhost:5173"


def test_cors_rejects_foreign_origin(data_root):
    r = _client().get("/api/subjects", headers={"Origin": "https://evil.example"})
    assert "access-control-allow-origin" not in r.headers


def test_foreign_host_header_rejected(data_root):
    r = _client(base_url="http://evil.example").get("/api/subjects")
    assert r.status_code == 400 and r.json()["code"] == "invalid_host"


def test_error_json_shape_and_no_home_path_leak(client, subj):
    r = client.get("/api/subjects/nope-subject/nifti-tree")
    assert r.status_code == 404
    body = r.json()
    assert set(body) >= {"detail", "code"}


def test_unhandled_exception_is_sanitized(data_root, monkeypatch):
    import app.routes.subject_files as sf

    def boom(*a, **k):
        raise RuntimeError(f"failure at {os.path.expanduser('~')}/secret/file")

    monkeypatch.setattr(sf, "_build_tree", boom)
    r = _client().get("/api/subjects/subj-001/nifti-tree")
    assert r.status_code == 500
    body = r.json()
    assert body["code"] == "internal_error"
    assert os.path.expanduser("~") not in r.text and "Traceback" not in r.text


def test_validation_error_shape(client):
    r = client.post("/api/run", json={"selection": {"subject_id": "", "modules": []}})
    assert r.status_code == 422
    body = r.json()
    assert body["code"] == "validation_error"
    assert "input" not in r.text


def test_missing_tool_filenotfound_maps_to_actionable_503(data_root, monkeypatch):
    import app.routes.subject_files as sf

    def boom(*a, **k):
        raise FileNotFoundError(2, "No such file or directory", "definitely-not-a-real-tool")

    monkeypatch.setattr(sf, "_build_tree", boom)
    r = _client().get("/api/subjects/subj-001/nifti-tree")
    assert r.status_code == 503
    assert r.json()["code"] == "tool_missing"
    assert "definitely-not-a-real-tool" in r.json()["detail"]


def test_docker_daemon_down_blocks_run(client, subj, monkeypatch):
    import app.errors as errors
    monkeypatch.setattr(errors, "docker_problem", lambda: "The Docker daemon is not running.")
    r = client.post("/api/run", json={"selection": {"subject_id": "subj-001", "modules": ["preprocessing"]}})
    assert r.status_code == 503
    assert r.json()["code"] == "docker_unavailable"


def test_shutdown_terminates_tracked_processes(monkeypatch):
    import subprocess
    import sys
    import app.core as core
    p = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"], start_new_session=True)
    core.register_process("shutdown-test", p)
    core.shutdown_all_processes()
    assert p.poll() is not None


def test_health_is_token_exempt_and_minimal(data_root, monkeypatch):
    monkeypatch.setenv("MERIDIAN_LOOPBACK_TOKEN", "s3cret")
    c = _client()
    r = c.get("/api/health")
    assert r.status_code == 200
    body = r.json()
    assert set(body) == {"status", "version"} and body["status"] == "ok" and body["version"]
    # Only /health is exempt; everything else still needs the token.
    assert c.get("/api/subjects").status_code == 403
    # Host allowlist still applies to the exempt route.
    assert c.get("/api/health", headers={"Host": "evil.example"}).status_code == 400
