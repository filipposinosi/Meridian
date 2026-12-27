"""HTTP-level tests for app/routes/subject_import.py (dcm2niix mocked)."""
import subprocess
from pathlib import Path

SID = "subj-001"
BASE = f"/api/subjects/{SID}"


def _post(client, paths, kind):
    return client.post(f"{BASE}/import-files", json={"paths": [str(p) for p in paths], "kind": kind})


def test_import_layer_tract_mesh_destinations(client, fake_subject, tmp_path):
    src = tmp_path / "ext"
    src.mkdir()
    for n in ("a.nii.gz", "b.tck", "c.obj"):
        (src / n).write_bytes(b"x")
    assert _post(client, [src / "a.nii.gz"], "layer").json()["imported"] == [
        {"path": "processed/imported/layers/a.nii.gz", "kind": "layer"}]
    assert _post(client, [src / "b.tck"], "tract").json()["imported"][0]["path"] == "processed/tracts/imported/b.tck"
    assert _post(client, [src / "c.obj"], "mesh").json()["imported"][0]["path"] == "processed/imported/meshes/c.obj"
    assert (src / "a.nii.gz").exists()  # copied, not moved
    got = {t["path"] for t in client.get(f"{BASE}/tract-files").json()["tracts"]}
    assert "processed/tracts/imported/b.tck" in got
    assert "processed/imported/layers/a.nii.gz" in client.get(f"{BASE}/nifti-tree").text


def test_collision_naming(client, fake_subject, tmp_path):
    f = tmp_path / "scan.nii.gz"
    f.write_bytes(b"x")
    names = [_post(client, [f], "layer").json()["imported"][0]["path"].split("/")[-1] for _ in range(3)]
    assert names == ["scan.nii.gz", "scan_2.nii.gz", "scan_3.nii.gz"]


def test_rejections(client, fake_subject, tmp_path):
    bad = tmp_path / "x.txt"
    bad.write_bytes(b"x")
    d = tmp_path / "dir.nii"
    d.mkdir()
    r = _post(client, [bad, tmp_path / "missing.nii", d, "rel/a.nii", f"{tmp_path}/../x.nii"], "layer").json()
    assert r["imported"] == [] and len(r["errors"]) == 5
    assert _post(client, [bad], "dicom").json()["errors"][0]["error"] == "Not a directory"
    assert client.post(f"{BASE}/import-files", json={"paths": [], "kind": "layer"}).status_code == 400
    assert client.post(f"{BASE}/import-files", json={"paths": ["/a"], "kind": "evil"}).status_code == 422


def test_dicom_conversion_mocked(client, fake_subject, tmp_path, monkeypatch):
    dcm = tmp_path / "dicoms"
    dcm.mkdir()
    monkeypatch.setattr("app.routes.subject_import.shutil.which", lambda n: "/bin/dcm2niix")
    seen = {}

    def fake_run(argv, **kw):
        seen["argv"], seen["kw"] = argv, kw
        out = Path(argv[argv.index("-o") + 1])
        (out / "T1_2.nii.gz").write_bytes(b"x")
        (out / "DWI_5.nii.gz").write_bytes(b"y")
        return subprocess.CompletedProcess(argv, 0, stdout="ok")

    monkeypatch.setattr("app.routes.subject_import.subprocess.run", fake_run)
    r = _post(client, [dcm], "dicom").json()
    assert sorted(i["path"] for i in r["imported"]) == [
        "processed/imported/layers/DWI_5.nii.gz", "processed/imported/layers/T1_2.nii.gz"]
    assert isinstance(seen["argv"], list) and seen["kw"]["timeout"] > 0 and "shell" not in seen["kw"]


def test_dicom_failure_and_missing_tool(client, fake_subject, tmp_path, monkeypatch):
    dcm = tmp_path / "d"
    dcm.mkdir()
    monkeypatch.setattr("app.routes.subject_import.shutil.which", lambda n: None)
    assert "not installed" in _post(client, [dcm], "dicom").json()["errors"][0]["error"]
    monkeypatch.setattr("app.routes.subject_import.shutil.which", lambda n: "/bin/dcm2niix")
    monkeypatch.setattr("app.routes.subject_import.subprocess.run",
                        lambda argv, **kw: subprocess.CompletedProcess(argv, 2, stdout="boom"))
    assert "failed" in _post(client, [dcm], "dicom").json()["errors"][0]["error"]


def test_upload(client, fake_subject):
    r = client.post(f"{BASE}/import-upload", data={"kind": "mesh"},
                    files=[("files", ("m.stl", b"abc")), ("files", ("../evil.txt", b"x")), ("files", ("m.stl", b"def"))])
    j = r.json()
    assert [i["path"] for i in j["imported"]] == ["processed/imported/meshes/m.stl", "processed/imported/meshes/m_2.stl"]
    assert len(j["errors"]) == 1
    assert client.post(f"{BASE}/import-upload", data={"kind": "dicom"}, files=[("files", ("a.nii", b"x"))]).status_code == 400


def test_imported_mesh_served_only_from_meshes_dir(client, fake_subject, tmp_path):
    f = tmp_path / "m.obj"
    f.write_bytes(b"v 0 0 0")
    p = _post(client, [f], "mesh").json()["imported"][0]["path"]
    assert client.get(f"{BASE}/imported-mesh", params={"path": p}).content == b"v 0 0 0"
    fake_subject.root.joinpath("processed", "other.obj").write_bytes(b"x")
    assert client.get(f"{BASE}/imported-mesh", params={"path": "processed/other.obj"}).status_code == 400
