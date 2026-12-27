"""HTTP-level tests for app/routes/subject_files.py (mrcalc faked)."""
from pathlib import Path

import numpy as np

SID = "subj-001"
BASE = f"/api/subjects/{SID}"


def _names(node):
    out = []
    for ch in node.get("children", []):
        out.append(ch["path"])
        out.extend(_names(ch))
    return out


def test_nifti_tree_structure(client, fake_subject):
    fake_subject.add_nifti("processed/preprocessing_bk/sub-old_desc-preproc_T1w.nii.gz")
    fake_subject.add_tck("processed/tracts/tck/arc.tck")
    fake_subject.root.joinpath("sub-subj-001", "anat", "notes.txt").write_text("x")
    r = client.get(f"{BASE}/nifti-tree")
    assert r.status_code == 200
    tree = r.json()
    assert tree["type"] == "dir" and tree["path"] == ""
    paths = _names(tree)
    assert "processed/preprocessing_bk" not in paths
    t1 = "sub-subj-001/anat/sub-subj-001_T1w.nii.gz"
    assert t1 in paths and "processed/tracts/tck/arc.tck" in paths
    assert not any(p.endswith("notes.txt") for p in paths)
    node = next(c for c in _flat(tree) if c["path"] == t1)
    assert node["type"] == "file" and "space" in node and node["display"]


def _flat(node):
    for ch in node.get("children", []):
        yield ch
        yield from _flat(ch)


def test_tract_files_recursive_and_filtered(client, fake_subject):
    fake_subject.add_tck("processed/tracts/tck/a.tck")
    fake_subject.add_tck("processed/tracts/deep/er/b.tck")
    (fake_subject.root / "processed/tracts/trk").mkdir()
    (fake_subject.root / "processed/tracts/trk/c.trk").write_bytes(b"x")
    (fake_subject.root / "processed/tracts/a.vtk").write_bytes(b"x")
    fake_subject.add_tck("processed/connectivity/outside.tck")
    r = client.get(f"{BASE}/tract-files")
    assert r.status_code == 200
    got = {t["name"]: t["path"] for t in r.json()["tracts"]}
    assert got == {
        "a.tck": "processed/tracts/tck/a.tck",
        "b.tck": "processed/tracts/deep/er/b.tck",
        "c.trk": "processed/tracts/trk/c.trk",
    }


def test_tract_files_prefers_tck_over_trk_same_basename(client, fake_subject):
    fake_subject.add_tck("processed/tracts/tck/dup.tck")
    (fake_subject.root / "processed/tracts/trk").mkdir()
    (fake_subject.root / "processed/tracts/trk/dup.trk").write_bytes(b"x")
    tracts = client.get(f"{BASE}/tract-files").json()["tracts"]
    assert tracts == [{"name": "dup.tck", "path": "processed/tracts/tck/dup.tck"}]


def test_empty_subject_listings(client, data_root):
    # subj-002 has no processed/ dir at all
    assert client.get("/api/subjects/subj-002/tract-files").json() == {"tracts": []}
    r = client.get("/api/subjects/subj-002/nifti-tree")
    assert r.status_code == 200 and r.json()["children"] == []


def test_listings_unknown_and_invalid_subject(client, data_root):
    assert client.get("/api/subjects/nope/tract-files").status_code == 404
    assert client.get("/api/subjects/nope/nifti-tree").status_code == 404
    assert client.get("/api/subjects/bad..id/tract-files").status_code in (400, 404)


def test_nifti_file_serves_and_guards(client, fake_subject):
    rel = "sub-subj-001/anat/sub-subj-001_T1w.nii.gz"
    r = client.get(f"{BASE}/nifti-file", params={"path": rel})
    assert r.status_code == 200
    assert r.content == (fake_subject.root / rel).read_bytes()
    assert r.headers["cache-control"] == "no-store"
    assert client.get(f"{BASE}/nifti-file", params={"path": "processed/missing.nii.gz"}).status_code == 404
    (fake_subject.root / "secret.txt").write_text("s")
    assert client.get(f"{BASE}/nifti-file", params={"path": "secret.txt"}).status_code == 400
    assert client.get(f"{BASE}/nifti-file", params={"path": "../subj-002/x.nii.gz"}).status_code == 400
    assert client.get(f"{BASE}/nifti-file", params={"path": "/etc/passwd.nii.gz"}).status_code == 400
    assert client.get(f"{BASE}/nifti-file").status_code == 422


def test_delete_nifti_file_removes_existing(client, fake_subject):
    rel = "processed/segmentations/x.nii.gz"
    target = fake_subject.add_nifti(rel)
    r = client.delete(f"{BASE}/nifti-file", params={"path": rel})
    assert r.status_code == 200
    assert r.json() == {"status": "ok", "path": rel}
    assert not target.exists()


def test_delete_nifti_file_404_for_missing_or_directory(client, fake_subject):
    assert client.delete(f"{BASE}/nifti-file", params={"path": "processed/missing.nii.gz"}).status_code == 404
    (fake_subject.root / "processed/dir.nii.gz").mkdir(parents=True)
    assert client.delete(f"{BASE}/nifti-file", params={"path": "processed/dir.nii.gz"}).status_code == 404
    assert (fake_subject.root / "processed/dir.nii.gz").is_dir()


def test_delete_nifti_file_400_for_disallowed_extension(client, fake_subject):
    (fake_subject.root / "meta.json").write_text("{}")
    assert client.delete(f"{BASE}/nifti-file", params={"path": "meta.json"}).status_code == 400
    assert (fake_subject.root / "meta.json").exists()


def test_delete_nifti_file_400_for_traversal(client, fake_subject):
    assert client.delete(f"{BASE}/nifti-file", params={"path": "../x.nii.gz"}).status_code == 400


def test_reveal_file_opens_finder_for_existing_file(client, fake_subject, monkeypatch):
    from app.routes import subject_files

    calls = []
    monkeypatch.setattr(subject_files.subprocess, "Popen", lambda argv, **kw: calls.append(argv))
    monkeypatch.setattr(subject_files.sys, "platform", "darwin")
    rel = "sub-subj-001/anat/sub-subj-001_T1w.nii.gz"
    r = client.post(f"{BASE}/reveal-file", params={"path": rel})
    assert r.status_code == 200 and r.json() == {"status": "ok"}
    assert len(calls) == 1
    assert calls[0][:2] == ["open", "-R"]
    assert calls[0][2].startswith("/") and calls[0][2].endswith(rel)


def test_reveal_file_404_for_missing_without_launch(client, fake_subject, monkeypatch):
    from app.routes import subject_files

    calls = []
    monkeypatch.setattr(subject_files.subprocess, "Popen", lambda argv, **kw: calls.append(argv))
    monkeypatch.setattr(subject_files.sys, "platform", "darwin")
    r = client.post(f"{BASE}/reveal-file", params={"path": "processed/missing.nii.gz"})
    assert r.status_code == 404
    assert calls == []


def test_reveal_file_400_for_traversal_without_launch(client, fake_subject, monkeypatch):
    from app.routes import subject_files

    calls = []
    monkeypatch.setattr(subject_files.subprocess, "Popen", lambda argv, **kw: calls.append(argv))
    monkeypatch.setattr(subject_files.sys, "platform", "darwin")
    r = client.post(f"{BASE}/reveal-file", params={"path": "../x.nii.gz"})
    assert r.status_code == 400
    assert calls == []


def test_nifti_nonzero(client, fake_subject):
    fake_subject.add_nifti("processed/z.nii.gz")
    arr = np.zeros((3, 3, 3), dtype=np.float32)
    arr[1, 1, 1] = 5
    fake_subject.add_nifti("processed/nz.nii.gz", data=arr)
    assert client.get(f"{BASE}/nifti-nonzero", params={"path": "processed/z.nii.gz"}).json() == {"has_nonzero": False}
    assert client.get(f"{BASE}/nifti-nonzero", params={"path": "processed/nz.nii.gz"}).json() == {"has_nonzero": True}
    assert client.get(f"{BASE}/nifti-nonzero", params={"path": "processed/no.nii.gz"}).status_code == 404
    assert client.get(f"{BASE}/nifti-nonzero", params={"path": "../x.nii.gz"}).status_code == 400
    (fake_subject.root / "processed/bad.nii.gz").write_bytes(b"not nifti")
    assert client.get(f"{BASE}/nifti-nonzero", params={"path": "processed/bad.nii.gz"}).status_code == 500


ASEG = "processed/segmentations/aseg.nii.gz"


def _mrcalc_writes_output(ex, payload=None):
    """mrcalc writes the output argv (the element before the trailing -force)."""
    orig = ex._record

    def rec(args, cwd=None, env=None):
        call, script = orig(args, cwd, env)
        argv = [str(a) for a in args]
        if argv[0] == "mrcalc" and script.returncode == 0 and "-force" in argv:
            from pathlib import Path as _P
            _P(argv[-2]).write_bytes(payload or Path(argv[1]).read_bytes())
        return call, script
    ex._record = rec


def test_aseg_without_label24_runs_mrcalc_then_serves(client, fake_subject, fake_exec):
    fake_subject.add_nifti(ASEG)
    cache = fake_subject.root / "processed/cache/aseg"
    fake_exec.strict = True
    _mrcalc_writes_output(fake_exec, b"no24-data")
    fake_exec.script("mrcalc")
    r = client.get(f"{BASE}/aseg-without-label24", params={"path": ASEG})
    assert r.status_code == 200 and r.content == b"no24-data"
    call = fake_exec.assert_called("mrcalc")
    assert "24" in call.cmd and ".part" in call.cmd[-2]  # written to a temp, then swapped in
    assert len(list(cache.glob("*_no24.nii.gz"))) == 1 and not list(cache.glob("*.part*"))
    # second request reuses the fresh output without another mrcalc
    n = len(fake_exec.calls)
    assert client.get(f"{BASE}/aseg-without-label24", params={"path": ASEG}).status_code == 200
    assert len(fake_exec.calls) == n


def test_aseg_without_label24_same_stem_different_dirs_get_distinct_cache(client, fake_subject, fake_exec):
    a = fake_subject.add_nifti("processed/segmentations/aseg.nii.gz")
    b = fake_subject.add_nifti("processed/other/aseg.nii.gz")
    a.write_bytes(b"AAA")
    b.write_bytes(b"BBB")
    fake_exec.strict = True
    _mrcalc_writes_output(fake_exec)
    fake_exec.script("mrcalc")
    ra = client.get(f"{BASE}/aseg-without-label24", params={"path": "processed/segmentations/aseg.nii.gz"})
    rb = client.get(f"{BASE}/aseg-without-label24", params={"path": "processed/other/aseg.nii.gz"})
    assert ra.content == b"AAA" and rb.content == b"BBB"
    assert len(fake_exec.find("mrcalc")) == 2


def test_aseg_without_label24_failed_run_leaves_no_partial(client, fake_subject, fake_exec):
    fake_subject.add_nifti(ASEG)
    fake_exec.strict = True

    def rec(args, cwd=None, env=None):  # killed mid-write: partial output, non-zero exit
        call, script = orig(args, cwd, env)
        from pathlib import Path as _P
        _P([str(a) for a in args][-2]).write_bytes(b"partial")
        return call, script
    orig = fake_exec._record
    fake_exec._record = rec
    fake_exec.script("mrcalc", returncode=1)
    r = client.get(f"{BASE}/aseg-without-label24", params={"path": ASEG})
    assert r.status_code == 500
    assert not list((fake_subject.root / "processed/cache/aseg").glob("*"))


def test_aseg_without_label24_errors(client, fake_subject, fake_exec):
    fake_subject.add_nifti(ASEG)
    p = {"path": ASEG}
    assert client.get(f"{BASE}/aseg-without-label24", params={"path": "x.txt"}).status_code == 400
    assert client.get(f"{BASE}/aseg-without-label24", params={"path": "processed/no.nii.gz"}).status_code == 404
    assert client.get(f"{BASE}/aseg-without-label24", params={"path": "../a.nii.gz"}).status_code == 400
    fake_exec.which_missing.add("mrcalc")
    assert client.get(f"{BASE}/aseg-without-label24", params=p).status_code == 500
    fake_exec.which_missing.discard("mrcalc")
    fake_exec.script("mrcalc", returncode=1)
    r = client.get(f"{BASE}/aseg-without-label24", params=p)
    assert r.status_code == 500 and "mrcalc" in r.json()["detail"].lower()
    # exit 0 but no output file produced
    fake_exec.script("mrcalc", returncode=0)
    r = client.get(f"{BASE}/aseg-without-label24", params=p)
    assert r.status_code == 500 and "Failed to create" in r.json()["detail"]


def test_delete_nifti_file_rejects_raw_bids(client, fake_subject):
    rel = "sub-subj-001/anat/sub-subj-001_T1w.nii.gz"
    r = client.delete(f"{BASE}/nifti-file", params={"path": rel})
    assert r.status_code == 400 and "processed/" in r.json()["detail"]
    assert (fake_subject.root / rel).exists()


def test_delete_nifti_file_processed_and_uppercase(client, fake_subject):
    a = fake_subject.add_nifti("processed/segmentations/m.nii.gz")
    b = fake_subject.add_nifti("processed/segmentations/UP.nii.gz")
    up = b.with_name("UP2.NII.GZ"); b.rename(up)
    assert client.delete(f"{BASE}/nifti-file", params={"path": "processed/segmentations/m.nii.gz"}).status_code == 200
    assert not a.exists()
    assert client.delete(f"{BASE}/nifti-file", params={"path": "processed/segmentations/UP2.NII.GZ"}).status_code == 200
    assert not up.exists()
