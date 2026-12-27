"""Extra edge/error-path tests for app/routes/tracts_rois.py."""
import json
import os

import nibabel as nib
import numpy as np

SID = "subj-001"
BASE = f"/api/subjects/{SID}"
ROI_DIR = "processed/segmentations/roi"
REF = "sub-subj-001/anat/sub-subj-001_T1w.nii.gz"


def _upload(data):
    return {"file": ("roi.nii.gz", data, "application/octet-stream")}


def _draw(client, data=b"\0" * 64, **extra):
    form = {"label_name": "d", "label_value": "1", "source_space": "niivue_draw_ras", **extra}
    return client.post(f"{BASE}/save-roi", files=_upload(data), data=form)


# ------------------------------------------------------------- save-roi

def test_draw_requires_reference_volume(client, fake_subject):
    r = _draw(client)
    assert r.status_code == 400 and "ref_volume" in r.json()["detail"]


def test_draw_missing_reference_is_404(client, fake_subject):
    r = _draw(client, ref_volume="sub-subj-001/anat/none.nii.gz")
    assert r.status_code == 404


def test_draw_reference_traversal_rejected(client, fake_subject):
    assert _draw(client, ref_volume="../subj-002/x.nii.gz").status_code == 400


def test_draw_dims_override_and_validation(client, fake_subject):
    bitmap = np.zeros((4, 4, 4), dtype=np.uint8)
    bitmap[0, 0, 0] = 1
    ok = _draw(client, bitmap.tobytes(order="F"), ref_volume=REF, draw_dims=json.dumps([4, 4, 4]))
    assert ok.status_code == 200
    bad_len = _draw(client, bitmap.tobytes(order="F"), ref_volume=REF, draw_dims=json.dumps([4, 4]))
    assert bad_len.status_code == 500 and "three values" in bad_len.json()["detail"]
    bad_json = _draw(client, b"", ref_volume=REF, draw_dims="not json")
    assert bad_json.status_code == 500
    wrong_shape = _draw(client, b"\0" * 8 * 8 * 8, ref_volume=REF, draw_dims=json.dumps([8, 8, 8]))
    assert wrong_shape.status_code == 500  # native shape mismatch with the reference


def test_draw_roi_preserves_reference_geometry(client, fake_subject):
    bitmap = np.zeros((4, 4, 4), dtype=np.uint8)
    bitmap[1, 2, 3] = 1
    r = _draw(client, bitmap.tobytes(order="F"), ref_volume=REF)
    out = nib.load(str(fake_subject.root / r.json()["path"]))
    ref = nib.load(str(fake_subject.root / REF))
    assert np.allclose(out.affine, ref.affine) and out.get_data_dtype() == np.uint8
    assert r.json()["manual_folder"] == "manual"


def test_save_roi_nifti_upload_survives_header_fix_failure(client, fake_subject):
    """Whatever the header fix does, an uploaded NIfTI is never lost and no .tmp is left behind."""
    arr = np.zeros((3, 3, 3), dtype=np.float32)
    arr[1, 1, 1] = 5
    import io
    buf = io.BytesIO()
    fh = nib.FileHolder(fileobj=buf)
    nib.Nifti1Image(arr, np.eye(4)).to_file_map({"image": fh, "header": fh})
    for form in ({}, {"preserve_space": "true"}, {"ref_volume": REF}, {"ref_volume": "missing.nii.gz"}):
        r = client.post(f"{BASE}/save-roi", files=_upload(buf.getvalue()),
                        data={"label_name": "n", "label_value": "4", "tract_name": "T", **form})
        assert r.status_code == 200 and r.json()["label_value"] == 4
        saved = fake_subject.root / r.json()["path"]
        assert saved.is_file() and saved.stat().st_size > 0
        assert not list(saved.parent.glob("*.tmp"))


def test_save_roi_label_name_keeps_nii_extension_and_sanitised(client, fake_subject):
    r = client.post(f"{BASE}/save-roi", files=_upload(b"x"),
                    data={"label_name": "../../evil.nii", "label_value": "1"})
    assert r.status_code == 200
    p = fake_subject.root / r.json()["path"]
    assert p.resolve().is_relative_to((fake_subject.root / ROI_DIR).resolve())


def test_save_roi_non_integer_label_value_is_error(client, fake_subject):
    r = client.post(f"{BASE}/save-roi", files=_upload(b"x"), data={"label_name": "a", "label_value": "abc"})
    assert r.status_code >= 400


# ------------------------------------------------------------ filter-tract

def test_filter_tract_unexpected_exception_is_500(client, fake_subject, fake_exec, monkeypatch):
    monkeypatch.setattr("app.routes.tracts_rois._scilpy_python", lambda: None)
    fake_subject.add_tck("processed/tracts/tck/arc.tck")
    fake_subject.add_nifti("processed/preprocessing/sub-subj-001_desc-preproc_T1w.nii.gz")

    def boom(*a, **k):
        raise RuntimeError("disk on fire")
    monkeypatch.setattr("app.routes.tracts_rois.subprocess.run", boom)
    r = client.post(f"{BASE}/filter-tract", json={"tract_path": "processed/tracts/tck/arc.tck"})
    assert r.status_code == 500 and "disk on fire" in r.json()["detail"]


# ---------------------------------------------------------- rename-tract

def test_rename_tract_outside_format_dirs(client, fake_subject):
    fake_subject.add_tck("processed/tracts/loose/orig.tck")
    r = client.put(f"{BASE}/rename-tract", json={"tract_path": "processed/tracts/loose/orig.tck", "new_name": "fresh"})
    assert r.status_code == 200
    assert r.json()["new_path"] == "processed/tracts/loose/fresh.tck"
    assert (fake_subject.root / "processed/tracts/loose/fresh.tck").exists()


def test_rename_tract_moves_legacy_roi_folder_and_skips_on_conflict(client, fake_subject):
    fake_subject.add_tck("processed/tracts/tck/a.tck")
    legacy = fake_subject.root / "segmentations/roi/a"
    legacy.mkdir(parents=True)
    (legacy / "r.nii.gz").write_bytes(b"1")
    r = client.put(f"{BASE}/rename-tract", json={"tract_path": "processed/tracts/tck/a.tck", "new_name": "b"})
    assert "segmentations/roi/b" in r.json()["renamed"]

    fake_subject.add_tck("processed/tracts/tck/c.tck")
    (fake_subject.root / "segmentations/roi/c").mkdir()
    (fake_subject.root / "segmentations/roi/d").mkdir()
    r = client.put(f"{BASE}/rename-tract", json={"tract_path": "processed/tracts/tck/c.tck", "new_name": "d"})
    assert r.status_code == 200
    assert (fake_subject.root / "segmentations/roi/c").is_dir()  # conflict -> ROI folder left alone
    assert "segmentations/roi/d" not in r.json()["renamed"]


def test_rename_tract_os_error_yields_500(client, fake_subject, monkeypatch):
    fake_subject.add_tck("processed/tracts/tck/a.tck")

    def fail(*a, **k):
        raise OSError("ro fs")
    monkeypatch.setattr("app.routes.tracts_rois.os.rename", fail)
    r = client.put(f"{BASE}/rename-tract", json={"tract_path": "processed/tracts/tck/a.tck", "new_name": "b"})
    assert r.status_code == 500 and "could not be renamed" in r.json()["detail"]
    assert (fake_subject.root / "processed/tracts/tck/a.tck").exists()


def test_rename_virtual_group_legacy_location_and_dicom_collision(client, fake_subject):
    legacy = fake_subject.root / ROI_DIR / "grp"
    legacy.mkdir(parents=True)
    r = client.put(f"{BASE}/rename-tract", json={"tract_path": "generated/roi_groups/grp", "new_name": "g2"})
    assert r.json()["renamed"] == [f"{ROI_DIR}/g2"]
    (fake_subject.root / "processed/tracts/dicom/taken").mkdir(parents=True)
    r = client.put(f"{BASE}/rename-tract", json={"tract_path": "generated/roi_groups/g2", "new_name": "taken"})
    assert r.status_code == 400
    (fake_subject.root / ROI_DIR / "inalt").mkdir()
    r = client.put(f"{BASE}/rename-tract", json={"tract_path": "generated/roi_groups/g2", "new_name": "inalt"})
    assert r.status_code == 400


def test_rename_virtual_group_os_error(client, fake_subject, monkeypatch):
    (fake_subject.root / "segmentations/roi/grp").mkdir(parents=True)

    def fail(self, target):
        raise OSError("nope")
    monkeypatch.setattr("pathlib.Path.rename", fail)
    r = client.put(f"{BASE}/rename-tract", json={"tract_path": "generated/roi_groups/grp", "new_name": "x"})
    assert r.status_code == 500 and "Failed to rename ROI folder" in r.json()["detail"]


def test_rename_virtual_group_non_directory_roi_entry(client, fake_subject):
    p = fake_subject.root / "segmentations/roi/grp"
    p.parent.mkdir(parents=True)
    p.write_text("a file, not a dir")
    r = client.put(f"{BASE}/rename-tract", json={"tract_path": "generated/roi_groups/grp", "new_name": "x"})
    assert r.status_code == 200 and r.json()["renamed"] == ["segmentations/roi/x"]


# ----------------------------------------------------- delete / roi errors

def test_delete_tract_os_errors_are_swallowed(client, fake_subject, monkeypatch):
    fake_subject.add_tck("processed/tracts/tck/z.tck")
    (fake_subject.root / "processed/tracts/trk").mkdir()
    (fake_subject.root / "processed/tracts/trk/z.trk").write_bytes(b"x")

    def fail(path):
        raise OSError("busy")
    monkeypatch.setattr("app.routes.tracts_rois.os.remove", fail)
    r = client.delete(f"{BASE}/delete-tract", params={"tract_path": "processed/tracts/tck/z.tck"})
    assert r.status_code == 200 and r.json()["deleted_files"] == []
    assert (fake_subject.root / "processed/tracts/tck/z.tck").exists()


def test_delete_tract_dicom_rmtree_error(client, fake_subject, monkeypatch):
    d = fake_subject.root / "processed/tracts/dicom/z"
    d.mkdir(parents=True)

    def fail(*a, **k):
        raise OSError("busy")
    monkeypatch.setattr("app.routes.tracts_rois.shutil.rmtree", fail)
    r = client.delete(f"{BASE}/delete-tract", params={"tract_path": "processed/tracts/tck/z.tck"})
    assert r.status_code == 200 and r.json()["deleted_files"] == [] and d.exists()


def test_delete_roi_os_error_is_500(client, fake_subject, monkeypatch):
    d = fake_subject.root / ROI_DIR / "manual"
    d.mkdir(parents=True)
    (d / "a.nii.gz").write_bytes(b"1")

    def fail(path):
        raise OSError("busy")
    monkeypatch.setattr("app.routes.tracts_rois.os.remove", fail)
    r = client.delete(f"{BASE}/delete-roi", params={"roi_name": "a"})
    assert r.status_code == 500 and "Failed to delete" in r.json()["detail"]


def test_rename_roi_os_error_is_500_and_group_dirs(client, fake_subject, monkeypatch):
    d = fake_subject.root / ROI_DIR / "grp"
    d.mkdir(parents=True)
    (d / "a.nii.gz").write_bytes(b"1")
    r = client.put(f"{BASE}/rename-roi", params={"group_name": "grp", "old_name": "a.nii.gz", "new_name": "b.nii"})
    assert r.json()["new_path"] == f"{ROI_DIR}/grp/b.nii"

    def fail(*a, **k):
        raise OSError("busy")
    monkeypatch.setattr("app.routes.tracts_rois.os.rename", fail)
    r = client.put(f"{BASE}/rename-roi", params={"group_name": "grp", "old_name": "b.nii", "new_name": "c"})
    assert r.status_code == 500 and "Failed to rename" in r.json()["detail"]
    assert os.path.exists(d / "b.nii")


# -------- save-roi binarize / resample behaviour

def _nii_bytes(arr, affine):
    import io
    buf = io.BytesIO()
    fh = nib.FileHolder(fileobj=buf)
    nib.Nifti1Image(np.asarray(arr, dtype=np.float32), affine).to_file_map({"image": fh, "header": fh})
    import gzip
    return gzip.compress(buf.getvalue())


def test_save_roi_preserve_space_binarizes(client, fake_subject):
    arr = np.zeros((3, 3, 3))
    arr[0, 0, 0] = 7
    aff = np.diag([2.0, 2.0, 2.0, 1.0])
    r = client.post(f"{BASE}/save-roi", files=_upload(_nii_bytes(arr, aff)),
                    data={"label_name": "p", "label_value": "1", "preserve_space": "true"})
    out = nib.load(str(fake_subject.root / r.json()["path"]))
    assert out.shape == (3, 3, 3) and np.allclose(out.affine, aff)
    assert set(np.unique(np.asarray(out.dataobj))) == {0, 1}


def test_save_roi_resamples_to_explicit_reference(client, fake_subject):
    arr = np.ones((4, 4, 4)) * 3
    r = client.post(f"{BASE}/save-roi", files=_upload(_nii_bytes(arr, np.diag([2.0, 2.0, 2.0, 1.0]))),
                    data={"label_name": "g", "label_value": "1", "ref_volume": REF})
    out = nib.load(str(fake_subject.root / r.json()["path"]))
    assert out.shape == (4, 4, 4) and np.allclose(out.affine, np.eye(4))
    assert set(np.unique(np.asarray(out.dataobj))) <= {0, 1}


def test_save_roi_same_grid_reference_skips_resample(client, fake_subject):
    arr = np.zeros((4, 4, 4))
    arr[1, 1, 1] = 9
    r = client.post(f"{BASE}/save-roi", files=_upload(_nii_bytes(arr, np.eye(4))),
                    data={"label_name": "s", "label_value": "1", "ref_volume": REF})
    out = np.asarray(nib.load(str(fake_subject.root / r.json()["path"])).dataobj)
    assert out.sum() == 1 and out[1, 1, 1] == 1


def test_save_roi_uses_structural_preproc_when_no_reference_given(client, fake_subject):
    fake_subject.add_nifti("processed/preprocessing/sub-subj-001_desc-preproc_T1w.nii.gz", shape=(5, 5, 5))
    r = client.post(f"{BASE}/save-roi", files=_upload(_nii_bytes(np.ones((5, 5, 5)), np.eye(4))),
                    data={"label_name": "q", "label_value": "1"})
    assert nib.load(str(fake_subject.root / r.json()["path"])).get_data_dtype() == np.uint8
