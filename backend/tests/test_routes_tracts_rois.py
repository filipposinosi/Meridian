"""HTTP-level tests for app/routes/tracts_rois.py (scilpy faked)."""
import nibabel as nib
import numpy as np
import pytest

SID = "subj-001"
BASE = f"/api/subjects/{SID}"
ROI_DIR = "processed/segmentations/roi"


def _nifti_bytes(arr, affine=None):
    img = nib.Nifti1Image(np.asarray(arr, dtype=np.float32), np.eye(4) if affine is None else affine)
    import os
    import tempfile
    with tempfile.TemporaryDirectory() as d:
        p = os.path.join(d, "r.nii.gz")
        nib.save(img, p)
        with open(p, "rb") as fh:
            return fh.read()


def _upload(data):
    return {"file": ("roi.nii.gz", data, "application/octet-stream")}


def test_roi_create_list_delete(client, fake_subject):
    arr = np.zeros((4, 4, 4))
    arr[1, 1, 1] = 3
    r = client.post(f"{BASE}/save-roi", files=_upload(_nifti_bytes(arr)),
                    data={"label_name": "my roi", "label_value": "1", "tract_name": "AF L"})
    assert r.status_code == 200
    body = r.json()
    assert body["status"] == "ok" and body["label_value"] == 1 and body["tract_folder"] == "AF_L"
    assert body["path"] == f"{ROI_DIR}/AF_L/my_roi.nii.gz"
    saved = fake_subject.root / body["path"]
    assert nib.load(str(saved)).shape == (4, 4, 4)
    assert not list(saved.parent.glob("*.tmp"))
    # "list": the ROI is discoverable via the nifti-tree
    tree = client.get(f"{BASE}/nifti-tree").json()
    flat = []
    def walk(n):
        for c in n.get("children", []):
            flat.append(c["path"]); walk(c)
    walk(tree)
    assert body["path"] in flat
    d = client.delete(f"{BASE}/delete-roi", params={"tract_name": "AF L", "roi_name": "my roi"})
    assert d.json() == {"status": "ok", "deleted_path": body["path"]}
    assert not saved.exists()
    again = client.delete(f"{BASE}/delete-roi", params={"tract_name": "AF L", "roi_name": "my roi"})
    assert again.status_code == 200 and "not found" in again.json()["message"].lower()


def test_save_roi_binarizes_and_resamples_to_reference(client, fake_subject):
    fake_subject.add_nifti("sub-subj-001/anat/sub-subj-001_desc-preproc_T1w.nii.gz", shape=(6, 6, 6))
    arr = np.ones((3, 3, 3)) * 3
    r = client.post(f"{BASE}/save-roi", files=_upload(_nifti_bytes(arr, np.diag([2.0, 2.0, 2.0, 1.0]))),
                    data={"label_name": "g1", "label_value": "2", "group_name": "grp"})
    out = nib.load(str(fake_subject.root / r.json()["path"]))
    assert out.shape == (6, 6, 6)
    assert set(np.unique(np.asarray(out.dataobj))) <= {0, 1}


def test_save_roi_group_and_manual_folders(client, fake_subject):
    fake_subject.add_nifti("sub-subj-001/anat/sub-subj-001_desc-preproc_T1w.nii.gz", shape=(6, 6, 6))
    arr = np.ones((3, 3, 3))
    r = client.post(f"{BASE}/save-roi", files=_upload(_nifti_bytes(arr)),
                    data={"label_name": "g1", "label_value": "2", "group_name": "grp"})
    body = r.json()
    assert body["group_folder"] == "grp" and body["path"] == f"{ROI_DIR}/grp/g1.nii.gz"
    assert (fake_subject.root / body["path"]).is_file()
    r2 = client.post(f"{BASE}/save-roi", files=_upload(_nifti_bytes(arr)),
                     data={"label_name": "m", "label_value": "1", "preserve_space": "true"})
    assert r2.json()["manual_folder"] == "manual"
    assert nib.load(str(fake_subject.root / r2.json()["path"])).shape == (3, 3, 3)


def test_save_roi_invalid_inputs(client, fake_subject):
    f = _upload(_nifti_bytes(np.ones((2, 2, 2))))
    assert client.post(f"{BASE}/save-roi", files=f, data={"label_value": "1"}).status_code == 422
    assert client.post(f"{BASE}/save-roi", data={"label_name": "x", "label_value": "1"}).status_code == 422
    assert client.post("/api/subjects/nope/save-roi", files=f,
                       data={"label_name": "x", "label_value": "1"}).status_code == 404
    # drawing bitmap needs a reference volume
    r = client.post(f"{BASE}/save-roi", files=_upload(b"\x00" * 8),
                    data={"label_name": "d", "label_value": "1", "source_space": "niivue_draw_ras"})
    assert r.status_code == 400
    r = client.post(f"{BASE}/save-roi", files=_upload(b"\x00" * 8),
                    data={"label_name": "d", "label_value": "1", "source_space": "niivue_draw_ras",
                          "ref_volume": "processed/none.nii.gz"})
    assert r.status_code == 404
    r = client.post(f"{BASE}/save-roi", files=_upload(b"\x00" * 8),
                    data={"label_name": "d", "label_value": "1", "source_space": "niivue_draw_ras",
                          "ref_volume": "../subj-002/x.nii.gz"})
    assert r.status_code == 400
    ref = "sub-subj-001/anat/sub-subj-001_T1w.nii.gz"
    r = client.post(f"{BASE}/save-roi", files=_upload(b"\x00" * 8),
                    data={"label_name": "d", "label_value": "1", "source_space": "niivue_draw_ras",
                          "ref_volume": ref})
    assert r.status_code == 500 and "expected 64" in r.json()["detail"]


def test_save_roi_niivue_draw_bitmap(client, fake_subject):
    ref = "sub-subj-001/anat/sub-subj-001_T1w.nii.gz"
    bitmap = np.zeros((4, 4, 4), dtype=np.uint8)
    bitmap[2, 1, 0] = 1
    r = client.post(f"{BASE}/save-roi", files=_upload(bitmap.tobytes(order="F")),
                    data={"label_name": "draw", "label_value": "1", "source_space": "niivue_draw_ras",
                          "ref_volume": ref})
    assert r.status_code == 200
    out = np.asarray(nib.load(str(fake_subject.root / r.json()["path"])).dataobj)
    assert out.shape == (4, 4, 4) and out.sum() == 1 and out[2, 1, 0] == 1


def test_delete_and_rename_roi(client, fake_subject):
    d = fake_subject.root / ROI_DIR / "manual"
    d.mkdir(parents=True)
    (d / "a.nii.gz").write_bytes(b"1")
    (d / "b.nii.gz").write_bytes(b"2")
    assert client.delete(f"{BASE}/delete-roi").status_code == 400
    r = client.put(f"{BASE}/rename-roi", params={"old_name": "a", "new_name": "c d"})
    assert r.json() == {"status": "ok", "old_path": f"{ROI_DIR}/manual/a.nii.gz",
                        "new_path": f"{ROI_DIR}/manual/c_d.nii.gz"}
    assert (d / "c_d.nii.gz").read_bytes() == b"1" and not (d / "a.nii.gz").exists()
    assert client.put(f"{BASE}/rename-roi", params={"old_name": "b", "new_name": "c d"}).status_code == 400
    assert (d / "b.nii.gz").exists()
    r = client.put(f"{BASE}/rename-roi", params={"old_name": "zzz", "new_name": "q"})
    assert r.status_code == 200 and "not found" in r.json()["message"].lower()
    assert client.put(f"{BASE}/rename-roi", params={"old_name": "a"}).status_code == 400
    assert client.put("/api/subjects/nope/rename-roi", params={"old_name": "a", "new_name": "b"}).status_code == 404


def test_roi_names_cannot_escape_roi_dir(client, fake_subject):
    victim = fake_subject.root / "processed" / "segmentations" / "victim.nii.gz"
    victim.parent.mkdir(parents=True, exist_ok=True)
    victim.write_bytes(b"v")
    client.delete(f"{BASE}/delete-roi", params={"roi_name": "../../victim"})
    client.delete(f"{BASE}/delete-roi", params={"tract_name": "../..", "roi_name": "victim"})
    assert victim.exists()
    r = client.post(f"{BASE}/save-roi", files=_upload(_nifti_bytes(np.ones((2, 2, 2)))),
                    data={"label_name": "../../../evil", "label_value": "1", "preserve_space": "true"})
    assert r.status_code == 200
    assert not (fake_subject.root.parent / "evil.nii.gz").exists()
    assert (fake_subject.root / r.json()["path"]).resolve().is_relative_to(fake_subject.root.resolve())


def test_save_tract(client, fake_subject):
    r = client.post(f"{BASE}/save-tract", files={"file": ("my tract.tck", b"zz")})
    assert r.json() == {"status": "ok", "path": "processed/tracts/tck/my_tract.tck", "filename": "my_tract.tck"}
    assert (fake_subject.root / r.json()["path"]).read_bytes() == b"zz"
    assert client.post("/api/subjects/nope/save-tract", files={"file": ("a.tck", b"z")}).status_code == 404
    assert client.post(f"{BASE}/save-tract").status_code == 422


def test_save_tract_overwrite_existing_and_validation(client, fake_subject):
    existing = fake_subject.add_tck("processed/tracts/manual/arc.tck")
    r = client.post(
        f"{BASE}/save-tract",
        files={"file": ("arc.tck", b"updated-tck")},
        data={"overwrite_path": "processed/tracts/manual/arc.tck"},
    )
    assert r.status_code == 200
    assert r.json() == {"status": "ok", "path": "processed/tracts/manual/arc.tck", "filename": "arc.tck"}
    assert existing.read_bytes() == b"updated-tck"

    # Replacing a .trk source removes the stale .trk and writes sibling .tck
    old_trk = fake_subject.root / "processed/tracts/bundle.trk"
    old_trk.parent.mkdir(parents=True, exist_ok=True)
    old_trk.write_bytes(b"old-trk")
    r2 = client.post(
        f"{BASE}/save-tract",
        files={"file": ("bundle.tck", b"new-tck")},
        data={"overwrite_path": "processed/tracts/bundle.trk"},
    )
    assert r2.status_code == 200
    assert r2.json()["path"] == "processed/tracts/bundle.tck"
    assert r2.json()["replaced_path"] == "processed/tracts/bundle.trk"
    assert not old_trk.exists()
    assert (fake_subject.root / "processed/tracts/bundle.tck").read_bytes() == b"new-tck"

    # Refuses overwriting outside processed/tracts
    bad = client.post(
        f"{BASE}/save-tract",
        files={"file": ("evil.tck", b"x")},
        data={"overwrite_path": "sub-subj-001/anat/sub-subj-001_T1w.nii.gz"},
    )
    assert bad.status_code == 400


def test_save_tract_trk_overwrite_keeps_original_when_write_fails(client, fake_subject, monkeypatch):
    old_trk = fake_subject.root / "processed/tracts/bundle.trk"
    old_trk.parent.mkdir(parents=True, exist_ok=True)
    old_trk.write_bytes(b"old-trk")

    def boom(src, dst):
        raise OSError("disk full")
    monkeypatch.setattr("app.routes.tracts_rois.os.replace", boom)
    r = client.post(f"{BASE}/save-tract", files={"file": ("bundle.tck", b"new")},
                    data={"overwrite_path": "processed/tracts/bundle.trk"})
    assert r.status_code == 500
    assert old_trk.read_bytes() == b"old-trk"
    assert not list(old_trk.parent.glob("*.part"))


# ----------------------------------------------------------------- filter-tract
TRACT = "processed/tracts/tck/arc.tck"
FILTERED = "processed/tracts/tck/arc_filtered.tck"


@pytest.fixture
def filt(fake_subject, fake_exec, monkeypatch):
    monkeypatch.setattr("app.routes.tracts_rois._scilpy_python", lambda: None)
    fake_subject.add_tck(TRACT)
    fake_subject.add_nifti("processed/preprocessing/sub-subj-001_desc-preproc_T1w.nii.gz")
    fake_exec.strict = True
    return fake_exec


def _smooth_writes_output(ex, **_):
    """scil_tractogram_smooth writes its last argv (wherever the route points it)."""
    orig = ex._record

    def rec(args, cwd=None, env=None):
        out = orig(args, cwd, env)
        argv = [str(a) for a in args]
        if any("scil_tractogram_smooth" in a for a in argv[:3]):
            from pathlib import Path as _P
            _P(argv[-1]).write_bytes(b"smoothed")
        return out
    ex._record = rec


def test_filter_tract_runs_scilpy_commands(client, fake_subject, filt):
    out = fake_subject.root / FILTERED
    _smooth_writes_output(filt)
    filt.script("scil_bundle_reject_outliers")
    filt.script("scil_tractogram_smooth")
    r = client.post(f"{BASE}/filter-tract", json={"tract_path": TRACT, "outlier_threshold": 0.3, "gaussian": 7})
    assert r.status_code == 200
    assert r.json() == {"status": "ok", "filtered_path": FILTERED, "already_exists": False}
    rej = filt.assert_called("scil_bundle_reject_outliers")
    assert "0.3" in rej.cmd and "-f" in rej.cmd and str(fake_subject.root / TRACT) in rej.cmd
    assert "--reference" in rej.cmd and rej.cmd[rej.cmd.index("--reference") + 1].endswith("preproc_T1w.nii.gz")
    sm = filt.assert_called("scil_tractogram_smooth")
    assert sm.cmd[sm.cmd.index("--gaussian") + 1] == "7" and sm.cmd[-1] != str(out)
    assert out.read_bytes() == b"smoothed" and not list(out.parent.glob("*.part"))  # swapped in atomically
    assert filt.calls.index(rej) < filt.calls.index(sm)
    # second request short-circuits without re-running scilpy
    n = len(filt.calls)
    r = client.post(f"{BASE}/filter-tract", json={"tract_path": TRACT})
    assert r.json()["already_exists"] is True and len(filt.calls) == n


def test_filter_tract_uses_managed_scilpy_python(client, fake_subject, filt, monkeypatch, tmp_path):
    from pathlib import Path
    py = tmp_path / "scilpy-env" / "bin" / "python"
    py.parent.mkdir(parents=True)
    py.touch()
    monkeypatch.setattr("app.routes.tracts_rois._scilpy_python", lambda: Path(py))
    filt.script("scil_bundle_reject_outliers")
    _smooth_writes_output(filt)
    filt.script("scil_tractogram_smooth")
    assert client.post(f"{BASE}/filter-tract", json={"tract_path": TRACT}).status_code == 200
    assert filt.assert_called("scil_bundle_reject_outliers").cmd[:3] == [str(py), "-m", "scilpy.cli.scil_bundle_reject_outliers"]


def test_filter_tract_errors(client, fake_subject, filt):
    assert client.post(f"{BASE}/filter-tract", json={"tract_path": "processed/tracts/none.tck"}).status_code == 404
    assert client.post(f"{BASE}/filter-tract", json={"tract_path": "../subj-002/a.tck"}).status_code == 400
    assert client.post(f"{BASE}/filter-tract", json={}).status_code == 422
    assert client.post("/api/subjects/nope/filter-tract", json={"tract_path": TRACT}).status_code == 404
    assert not filt.calls
    # tool failure -> 500 with message
    filt.script("scil_bundle_reject_outliers", returncode=1)
    r = client.post(f"{BASE}/filter-tract", json={"tract_path": TRACT})
    assert r.status_code == 500 and "failed" in r.json()["detail"].lower()
    filt.assert_not_called("scil_tractogram_smooth")
    # commands succeed but nothing produced
    filt.script("scil_bundle_reject_outliers", returncode=0)
    filt.script("scil_tractogram_smooth", returncode=0)
    r = client.post(f"{BASE}/filter-tract", json={"tract_path": TRACT})
    assert r.status_code == 500 and "produce output" in r.json()["detail"]


def test_filter_tract_failed_smoothing_leaves_no_partial_output(client, fake_subject, filt):
    _smooth_writes_output(filt)  # the tool wrote a partial file, then failed
    filt.script("scil_bundle_reject_outliers")
    filt.script("scil_tractogram_smooth", returncode=1)
    r = client.post(f"{BASE}/filter-tract", json={"tract_path": TRACT})
    assert r.status_code == 500
    assert not (fake_subject.root / FILTERED).exists()
    assert not list((fake_subject.root / FILTERED).parent.glob("*.part"))
    # the next call must re-run instead of reporting a corrupt file as already_exists
    filt.script("scil_tractogram_smooth", returncode=0)
    r = client.post(f"{BASE}/filter-tract", json={"tract_path": TRACT})
    assert r.status_code == 200 and r.json()["already_exists"] is False


def test_filter_tract_missing_scilpy_or_reference(client, fake_subject, filt):
    filt.which_missing.add("scil_tractogram_smooth")
    r = client.post(f"{BASE}/filter-tract", json={"tract_path": TRACT})
    assert r.status_code == 500 and "scilpy" in r.json()["detail"].lower()
    for p in fake_subject.root.rglob("*preproc_T1w.nii.gz"):
        p.unlink()
    r = client.post(f"{BASE}/filter-tract", json={"tract_path": TRACT})
    assert r.status_code == 500 and "structural reference" in r.json()["detail"]
    assert not filt.calls


# ------------------------------------------------------- rename / delete tract
def test_rename_tract_renames_variants_and_roi_folder(client, fake_subject):
    t = fake_subject.root / "processed/tracts"
    fake_subject.add_tck("processed/tracts/tck/old.tck")
    (t / "trk").mkdir()
    (t / "trk/old.trk").write_bytes(b"t")
    (t / "dicom/old").mkdir(parents=True)
    roi = fake_subject.root / ROI_DIR / "old"
    roi.mkdir(parents=True)
    (roi / "r.nii.gz").write_bytes(b"r")
    r = client.put(f"{BASE}/rename-tract", json={"tract_path": "processed/tracts/tck/old.tck", "new_name": "new one"})
    assert r.status_code == 200
    body = r.json()
    assert body["new_path"] == "processed/tracts/tck/new_one.tck"
    assert set(body["renamed"]) == {"processed/tracts/tck/new_one.tck", "processed/tracts/trk/new_one.trk",
                                    "processed/tracts/dicom/new_one", f"{ROI_DIR}/new_one"}
    assert (t / "tck/new_one.tck").exists() and not (t / "tck/old.tck").exists()
    assert (fake_subject.root / ROI_DIR / "new_one" / "r.nii.gz").exists()


def test_rename_tract_edge_cases(client, fake_subject):
    fake_subject.add_tck("processed/tracts/tck/a.tck")
    fake_subject.add_tck("processed/tracts/tck/b.tck")
    def put(**j):
        return client.put(f"{BASE}/rename-tract", json=j)

    r = put(tract_path="processed/tracts/tck/a.tck", new_name="a")
    assert r.json() == {"status": "ok", "new_path": "processed/tracts/tck/a.tck", "renamed": []}
    assert put(tract_path="processed/tracts/tck/a.tck", new_name="").status_code == 400
    assert put(tract_path="processed/tracts/tck/zz.tck", new_name="q").status_code == 404
    assert put(tract_path="../subj-002/a.tck", new_name="q").status_code == 400
    assert client.put("/api/subjects/nope/rename-tract",
                      json={"tract_path": "a.tck", "new_name": "q"}).status_code == 404
    # traversal in new_name is sanitised, stays inside tck/
    r = put(tract_path="processed/tracts/tck/b.tck", new_name="../../escaped")
    assert r.status_code == 200 and r.json()["new_path"].startswith("processed/tracts/tck/")
    assert not (fake_subject.root / "escaped.tck").exists()


def test_rename_tract_refuses_to_overwrite_existing_destination(client, fake_subject):
    t = fake_subject.root / "processed/tracts"
    fake_subject.add_tck("processed/tracts/tck/A.tck")
    (t / "trk").mkdir()
    (t / "trk/A.trk").write_bytes(b"a-trk")
    fake_subject.add_tck("processed/tracts/tck/B.tck")
    (t / "tck/B.tck").write_bytes(b"b-original")
    (t / "trk/B.trk").write_bytes(b"b-trk")  # only a *secondary* variant collides for some names
    r = client.put(f"{BASE}/rename-tract", json={"tract_path": "processed/tracts/tck/A.tck", "new_name": "B"})
    assert r.status_code == 400
    assert (t / "tck/B.tck").read_bytes() == b"b-original" and (t / "trk/B.trk").read_bytes() == b"b-trk"
    assert (t / "tck/A.tck").exists() and (t / "trk/A.trk").read_bytes() == b"a-trk"  # nothing renamed
    # collision only on a secondary format must also block before the first rename happens
    (t / "tck/B.tck").unlink()
    r = client.put(f"{BASE}/rename-tract", json={"tract_path": "processed/tracts/tck/A.tck", "new_name": "B"})
    assert r.status_code == 400 and (t / "tck/A.tck").exists() and (t / "trk/B.trk").read_bytes() == b"b-trk"


def test_rename_virtual_roi_group_tract(client, fake_subject):
    old = fake_subject.root / "segmentations/roi/grp"
    old.mkdir(parents=True)
    (old / "x.nii.gz").write_bytes(b"x")
    def put(new):
        return client.put(f"{BASE}/rename-tract", json={"tract_path": "generated/roi_groups/grp", "new_name": new})

    r = put("grp2")
    assert r.json() == {"status": "ok", "new_path": "generated/roi_groups/grp2",
                        "renamed": ["segmentations/roi/grp2"]}
    assert (fake_subject.root / "segmentations/roi/grp2/x.nii.gz").exists()
    assert put("").status_code == 400
    assert put("grp").json()["renamed"] == []  # no folder named grp any more -> no-op
    fake_subject.add_tck("processed/tracts/tck/taken.tck")
    assert put("taken").status_code == 400
    (fake_subject.root / "segmentations/roi/other").mkdir()
    assert put("other").status_code == 400


def test_delete_tract_removes_all_format_variants(client, fake_subject):
    t = fake_subject.root / "processed/tracts"
    fake_subject.add_tck("processed/tracts/tck/gone.tck")
    fake_subject.add_tck("processed/tracts/tck/keep.tck")
    for sub, name in (("trk", "gone.trk"), ("vtk", "gone.vtk"), ("nifti", "gone.nii.gz")):
        (t / sub).mkdir()
        (t / sub / name).write_bytes(b"x")
    (t / "dicom/gone").mkdir(parents=True)
    (t / "dicom/gone/1.dcm").write_bytes(b"x")
    r = client.delete(f"{BASE}/delete-tract", params={"tract_path": "processed/tracts/tck/gone.tck"})
    assert r.status_code == 200
    assert set(r.json()["deleted_files"]) == {
        "processed/tracts/tck/gone.tck", "processed/tracts/trk/gone.trk",
        "processed/tracts/vtk/gone.vtk", "processed/tracts/nifti/gone.nii.gz",
        "processed/tracts/dicom/gone"}
    assert (t / "tck/keep.tck").exists() and not (t / "dicom/gone").exists()
    r = client.delete(f"{BASE}/delete-tract", params={"tract_path": "processed/tracts/tck/gone.tck"})
    assert r.json() == {"status": "ok", "deleted_files": []}


def test_delete_tract_rejects_raw_bids_and_non_tract_files(client, fake_subject):
    t1 = fake_subject.root / "sub-subj-001/anat/sub-subj-001_T1w.nii.gz"
    assert t1.exists()
    roi = fake_subject.root / "segmentations/roi/sub-subj-001_T1w"
    roi.mkdir(parents=True)
    r = client.delete(f"{BASE}/delete-tract", params={"tract_path": "sub-subj-001/anat/sub-subj-001_T1w.nii.gz"})
    assert r.status_code == 400 and t1.exists() and roi.exists()
    # tract extension but outside processed/ / derivatives/
    raw = fake_subject.root / "sub-subj-001/anat/stray.tck"
    raw.write_bytes(b"x")
    assert client.delete(f"{BASE}/delete-tract", params={"tract_path": "sub-subj-001/anat/stray.tck"}).status_code == 400
    assert raw.exists()
    # non-tract extension inside processed/
    other = fake_subject.root / "processed/notes.txt"
    other.parent.mkdir(parents=True, exist_ok=True)
    other.write_text("n")
    assert client.delete(f"{BASE}/delete-tract", params={"tract_path": "processed/notes.txt"}).status_code == 400
    assert other.exists()


def test_delete_tract_rejects_traversal_and_unknown(client, fake_subject):
    victim = fake_subject.root.parent / "subj-002" / "v.tck"
    victim.write_bytes(b"v")
    assert client.delete(f"{BASE}/delete-tract", params={"tract_path": "../subj-002/v.tck"}).status_code == 400
    assert client.delete(f"{BASE}/delete-tract", params={"tract_path": "/etc/passwd"}).status_code == 400
    assert victim.exists()
    assert client.delete("/api/subjects/nope/delete-tract", params={"tract_path": "a.tck"}).status_code == 404
    assert client.delete(f"{BASE}/delete-tract").status_code == 422


def test_delete_tract_also_removes_linked_roi_folders(client, fake_subject):
    fake_subject.add_tck("processed/tracts/tck/gone.tck")
    roi_proc = fake_subject.root / "processed/segmentations/roi/gone"
    roi_legacy = fake_subject.root / "segmentations/roi/gone"
    roi_keep = fake_subject.root / "processed/segmentations/roi/keep"
    roi_proc.mkdir(parents=True)
    roi_legacy.mkdir(parents=True)
    roi_keep.mkdir(parents=True)
    (roi_proc / "ROI_1.nii.gz").write_bytes(b"x")
    (roi_legacy / "include_1.nii.gz").write_bytes(b"y")
    (roi_keep / "ROI_1.nii.gz").write_bytes(b"z")

    r = client.delete(f"{BASE}/delete-tract", params={"tract_path": "processed/tracts/tck/gone.tck"})
    assert r.status_code == 200
    assert not roi_proc.exists()
    assert not roi_legacy.exists()
    assert (roi_keep / "ROI_1.nii.gz").exists()
    assert set(r.json()["deleted_files"]) >= {
        "processed/tracts/tck/gone.tck",
        "processed/segmentations/roi/gone",
        "segmentations/roi/gone",
    }


def test_delete_virtual_roi_group_removes_roi_folders(client, fake_subject):
    roi_proc = fake_subject.root / "processed/segmentations/roi/Untitled_1"
    roi_keep = fake_subject.root / "processed/segmentations/roi/Other_Tract"
    roi_proc.mkdir(parents=True)
    roi_keep.mkdir(parents=True)
    (roi_proc / "ROI_1.nii.gz").write_bytes(b"x")
    (roi_keep / "ROI_1.nii.gz").write_bytes(b"z")

    r = client.delete(f"{BASE}/delete-tract", params={"tract_path": "generated/roi_groups/Untitled_1"})
    assert r.status_code == 200
    assert not roi_proc.exists()
    assert (roi_keep / "ROI_1.nii.gz").exists()
    assert "processed/segmentations/roi/Untitled_1" in r.json()["deleted_files"]


# ------------------------------------------------------------ path safety

def _snapshot(root):
    return sorted(str(p.relative_to(root)) for p in root.rglob("*"))


@pytest.mark.parametrize("bad", ["..", ".", "..."])
def test_roi_routes_reject_dot_names(client, fake_subject, bad):
    seg = fake_subject.root / "processed" / "segmentations"
    seg.mkdir(parents=True, exist_ok=True)
    (seg / "keep.nii.gz").write_bytes(b"1")
    before = _snapshot(fake_subject.root.parent)
    assert client.delete(f"{BASE}/delete-roi", params={"tract_name": bad, "roi_name": "keep"}).status_code == 400
    assert client.put(f"{BASE}/rename-roi", params={"tract_name": bad, "old_name": "keep", "new_name": "x"}).status_code == 400
    r = client.post(f"{BASE}/save-roi", files=_upload(b"x"),
                    data={"label_name": "a", "label_value": "1", "tract_name": bad})
    assert r.status_code == 400
    r = client.post(f"{BASE}/save-roi", files=_upload(b"x"),
                    data={"label_name": bad, "label_value": "1", "tract_name": "ok"})
    assert r.status_code == 400
    assert _snapshot(fake_subject.root.parent) == before


@pytest.mark.parametrize("tail", ["..", "../..", "a/b", "."])
def test_rename_virtual_roi_group_rejects_non_basename(client, fake_subject, tail):
    seg = fake_subject.root / "processed" / "segmentations"
    (seg / "roi").mkdir(parents=True, exist_ok=True)
    before = _snapshot(fake_subject.root.parent)
    r = client.put(f"{BASE}/rename-tract", json={"tract_path": f"generated/roi_groups/{tail}", "new_name": "x"})
    assert r.status_code == 400
    assert _snapshot(fake_subject.root.parent) == before


def test_save_roi_legacy_ref_volume_traversal_rejected(client, fake_subject, tmp_path):
    outside = tmp_path / "outside.nii.gz"
    nib.save(nib.Nifti1Image(np.zeros((2, 2, 2), dtype=np.float32), np.eye(4)), str(outside))
    r = client.post(f"{BASE}/save-roi", files=_upload(_nifti_bytes(np.ones((2, 2, 2)))),
                    data={"label_name": "a", "label_value": "1", "ref_volume": str(outside)})
    assert r.status_code == 400
    r = client.post(f"{BASE}/save-roi", files=_upload(_nifti_bytes(np.ones((2, 2, 2)))),
                    data={"label_name": "a", "label_value": "1", "ref_volume": "../../outside.nii.gz"})
    assert r.status_code == 400


def test_rename_tract_outside_format_dirs_replaces_only_filename(client, fake_subject):
    # stem "tracts" also appears as a parent directory name
    f = fake_subject.add_tck("processed/tracts/custom/tracts.tck")
    r = client.put(f"{BASE}/rename-tract", json={"tract_path": "processed/tracts/custom/tracts.tck", "new_name": "bundle"})
    assert r.status_code == 200
    assert (f.parent / "bundle.tck").is_file() and not f.exists()
    assert r.json()["new_path"] == "processed/tracts/custom/bundle.tck"
