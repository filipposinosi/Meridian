"""HTTP-level tests for app/routes/mesh_viewer.py (nii2mesh / mrconvert faked).

mrconvert, nii2mesh and mrcalc are emulated on top of ``fake_exec`` (see
mesh_emulation.py): meshes are the bounding box of the non-zero voxels, so
vertices are checked against the generated masks. The skin pipeline runs real
SimpleITK on a tiny synthetic head.

NOTE: avoid the words "cache"/"processed" in test names (route code inspects
path strings and pytest tmp paths embed the test name).
"""
import os
import tempfile
from pathlib import Path

import nibabel as nib
import numpy as np
import pytest

from . import mesh_emulation as em

SID = "subj-001"
BASE = f"/api/subjects/{SID}"
MASK_REL = f"sub-{SID}/anat/blob.nii.gz"
N = 16


def _cached(subj, stem="blob"):
    d = subj.root / "processed/cache/mesh"
    return sorted(d.glob(f"{stem}.*.obj")) if d.is_dir() else []


@pytest.fixture
def tools(fake_exec, monkeypatch, tmp_path):
    em.install(fake_exec, monkeypatch)
    scratch = tmp_path / "scratch"
    scratch.mkdir()
    monkeypatch.setattr(tempfile, "tempdir", str(scratch))
    fake_exec.scratch = scratch
    return fake_exec


def _blob(subj, rel=MASK_REL, lo=(2, 3, 4), hi=(5, 7, 9), label=1):
    data = np.zeros((N, N, N), np.float32)
    data[lo[0]:hi[0], lo[1]:hi[1], lo[2]:hi[2]] = label
    return subj.add_nifti(rel, shape=(N, N, N), data=data)


def _head(subj, rel=f"processed/preprocessing/sub-{SID}_desc-preproc_T1w.nii.gz"):
    """Synthetic head: bright sphere on a dim background."""
    g = np.indices((N, N, N)).transpose(1, 2, 3, 0) - (N - 1) / 2
    data = np.where((g ** 2).sum(-1) <= 5.5 ** 2, 100.0, 2.0).astype(np.float32)
    return subj.add_nifti(rel, shape=(N, N, N), data=data)


# ------------------------------------------------------------ /nifti-mesh
def test_nifti_mesh_returns_obj_of_mask_bounds(client, fake_subject, tools):
    _blob(fake_subject)
    r = client.get(f"{BASE}/nifti-mesh", params={"path": MASK_REL})
    assert r.status_code == 200, r.text
    assert r.headers["cache-control"] == "no-store"
    assert r.headers["content-type"] == "application/octet-stream"
    assert 'filename="blob.obj"' in r.headers["content-disposition"]
    V, F = em.parse_obj(r.text)
    assert V.shape == (8, 3) and F.shape == (12, 3)
    assert V.min(axis=0).tolist() == [2, 3, 4] and V.max(axis=0).tolist() == [5, 7, 9]
    conv = tools.assert_called("mrconvert ")
    assert "-datatype int16" in conv.line
    n2m = tools.assert_called("/usr/bin/nii2mesh ")
    assert "-i m -l 0 -r 0.15 -s 20" in n2m.line
    # zero-diff argv: exactly today's command, output only moves to a keyed cache name
    assert n2m.cmd[2:10] == ["-i", "m", "-l", "0", "-r", "0.15", "-s", "20"]
    assert n2m.cmd[1].endswith("blob_int16.nii.gz")
    assert len(_cached(fake_subject)) == 1
    assert os.listdir(tools.scratch) == []  # int16 temp dir removed


def test_nifti_mesh_mgz_and_plain_nii_names(client, fake_subject, tools):
    _blob(fake_subject, rel="a/seg.mgz")
    _blob(fake_subject, rel="a/plain.nii")
    for rel, name in (("a/seg.mgz", "seg.obj"), ("a/plain.nii", "plain.obj")):
        r = client.get(f"{BASE}/nifti-mesh", params={"path": rel})
        assert r.status_code == 200, r.text
        assert f'filename="{name}"' in r.headers["content-disposition"]
        assert len(_cached(fake_subject, name[:-4])) == 1


def test_nifti_mesh_fresh_obj_is_reused_without_tools(client, fake_subject, tools):
    _blob(fake_subject)
    assert client.get(f"{BASE}/nifti-mesh", params={"path": MASK_REL}).status_code == 200
    (out,) = _cached(fake_subject)
    out.write_text("v 9 9 9\n")
    tools.calls.clear()
    r = client.get(f"{BASE}/nifti-mesh", params={"path": MASK_REL})
    assert r.status_code == 200 and r.text == "v 9 9 9\n"
    assert tools.calls == []


def test_nifti_mesh_modified_source_is_regenerated(client, fake_subject, tools):
    src = _blob(fake_subject)
    client.get(f"{BASE}/nifti-mesh", params={"path": MASK_REL})
    (old,) = _cached(fake_subject)
    old.write_text("v 9 9 9\n")
    t = src.stat().st_mtime + 100
    os.utime(src, (t, t))
    r = client.get(f"{BASE}/nifti-mesh", params={"path": MASK_REL})
    assert r.status_code == 200 and em.parse_obj(r.text)[0].shape == (8, 3)
    assert len(tools.find("/usr/bin/nii2mesh ")) == 2
    assert len(_cached(fake_subject)) == 2  # new key, old file left alone


def test_nifti_mesh_second_call_served_from_disk(client, fake_subject, tools):
    _blob(fake_subject)
    first = client.get(f"{BASE}/nifti-mesh", params={"path": MASK_REL}).text
    assert client.get(f"{BASE}/nifti-mesh", params={"path": MASK_REL}).text == first
    assert len(tools.find("/usr/bin/nii2mesh ")) == 1


@pytest.mark.parametrize("path,status,detail", [
    (f"sub-{SID}/anat/notes.txt", 400, "File type not allowed"),
    ("/etc/passwd.nii.gz", 400, "Invalid path"),
    ("../../escape.nii.gz", 400, "Invalid path"),
    ("../subj-002/x.nii.gz", 400, "Invalid path"),
    ("missing.nii.gz", 404, "File not found"),
    ("sub-subj-001/anat", 400, "File type not allowed"),
])
def test_nifti_mesh_rejected_paths_run_no_tool(client, fake_subject, tools, path, status, detail):
    (fake_subject.root / "x.nii.gz").write_bytes(b"")
    r = client.get(f"{BASE}/nifti-mesh", params={"path": path})
    assert r.status_code == status and r.json()["detail"] == detail
    assert tools.calls == []


def test_nifti_mesh_directory_named_like_nifti_404(client, fake_subject, tools):
    (fake_subject.root / "dir.nii.gz").mkdir()
    r = client.get(f"{BASE}/nifti-mesh", params={"path": "dir.nii.gz"})
    assert r.status_code == 404 and tools.calls == []


def test_nifti_mesh_sibling_prefix_dir_rejected(client, fake_subject, tools, data_root):
    sib = data_root / "subj-001-evil"
    sib.mkdir()
    nib.save(nib.Nifti1Image(np.ones((4, 4, 4), np.float32), np.eye(4)), str(sib / "x.nii.gz"))
    r = client.get(f"{BASE}/nifti-mesh", params={"path": "../subj-001-evil/x.nii.gz"})
    assert 400 <= r.status_code < 500
    tools.assert_not_called("subj-001-evil")


def test_nifti_mesh_nii2mesh_missing_503(client, fake_subject, tools):
    _blob(fake_subject)
    tools.which_missing.add("nii2mesh")
    r = client.get(f"{BASE}/nifti-mesh", params={"path": MASK_REL})
    assert r.status_code == 503 and r.json()["detail"].startswith("nii2mesh not installed")
    assert tools.calls == []


def test_nifti_mesh_mrconvert_failure_500_and_temp_removed(client, fake_subject, tools):
    _blob(fake_subject)
    tools.script("mrconvert ", returncode=1)
    r = client.get(f"{BASE}/nifti-mesh", params={"path": MASK_REL})
    assert r.status_code == 500 and "mrconvert failed" in r.json()["detail"]
    tools.assert_not_called("/usr/bin/nii2mesh ")
    assert os.listdir(tools.scratch) == []


def test_nifti_mesh_nii2mesh_failure_500(client, fake_subject, tools):
    _blob(fake_subject)
    tools.script("/usr/bin/nii2mesh ", returncode=3)
    r = client.get(f"{BASE}/nifti-mesh", params={"path": MASK_REL})
    assert r.status_code == 500 and "nii2mesh failed" in r.json()["detail"]
    assert os.listdir(tools.scratch) == []


def test_nifti_mesh_nii2mesh_timeout_504(client, fake_subject, tools):
    _blob(fake_subject)
    tools.timeouts.add("nii2mesh")
    r = client.get(f"{BASE}/nifti-mesh", params={"path": MASK_REL})
    assert r.status_code == 504 and r.json()["detail"] == "nii2mesh timed out"
    assert os.listdir(tools.scratch) == []


def test_nifti_mesh_no_output_file_500(client, fake_subject, tools):
    _blob(fake_subject)
    tools.skip_mesh_output = True
    r = client.get(f"{BASE}/nifti-mesh", params={"path": MASK_REL})
    assert r.status_code == 500 and r.json()["detail"] == "nii2mesh produced no output"


def test_nifti_mesh_missing_path_param_422(client, fake_subject, tools):
    assert client.get(f"{BASE}/nifti-mesh").status_code == 422


# ------------------------------------------------------------ /skin-mesh
def test_skin_mesh_builds_ply_from_head_mask(client, fake_subject, tools):
    t1 = _head(fake_subject)
    rel = str(t1.relative_to(fake_subject.root))
    r = client.get(f"{BASE}/skin-mesh", params={"path": rel})
    assert r.status_code == 200, r.text
    assert r.headers["cache-control"] == "no-store"
    assert 'filename="sub-subj-001_desc-preproc_T1w_v4_outer_skin.ply"' in r.headers["content-disposition"]
    skin_dir = fake_subject.root / "processed/cache/skin"
    mask = skin_dir / "sub-subj-001_desc-preproc_T1w_v4_head_outer_mask.nii.gz"
    m = np.asarray(nib.load(str(mask)).dataobj)
    assert m.shape == (N, N, N) and m.dtype == np.uint8 and 0 < m.sum() < N ** 3
    assert m[N // 2, N // 2, N // 2] == 1 and m[0, 0, 0] == 0
    lo, hi = em.mask_bbox(mask)
    assert r.text.startswith("ply\nformat ascii 1.0")
    assert "element vertex 8" in r.text and "element face 12" in r.text
    body = r.text.split("end_header\n")[1].splitlines()[:8]
    V = np.array([list(map(float, ln.split())) for ln in body])
    assert V.min(axis=0).tolist() == list(lo) and V.max(axis=0).tolist() == list(hi)
    cmd = tools.assert_called("/usr/bin/nii2mesh ")
    assert "-i 0.5 -b 1 -l 1 -p 1 -s 20" in cmd.line


def test_skin_mesh_second_call_reuses_mesh_without_nii2mesh(client, fake_subject, tools):
    rel = str(_head(fake_subject).relative_to(fake_subject.root))
    first = client.get(f"{BASE}/skin-mesh", params={"path": rel}).content
    assert client.get(f"{BASE}/skin-mesh", params={"path": rel}).content == first
    assert len(tools.find("/usr/bin/nii2mesh ")) == 1


@pytest.mark.parametrize("path,status,detail", [
    (f"sub-{SID}/anat/notes.txt", 400, "File type not allowed"),
    ("../subj-002/x.nii.gz", 400, "Invalid path"),
    ("/abs/x.nii.gz", 400, "Invalid path"),
    ("missing.nii.gz", 404, "File not found"),
])
def test_skin_mesh_rejected_paths(client, fake_subject, tools, path, status, detail):
    r = client.get(f"{BASE}/skin-mesh", params={"path": path})
    assert r.status_code == status and r.json()["detail"] == detail
    assert tools.calls == []


def test_skin_mesh_nii2mesh_missing_503(client, fake_subject, tools):
    rel = str(_head(fake_subject).relative_to(fake_subject.root))
    tools.which_missing.add("nii2mesh")
    r = client.get(f"{BASE}/skin-mesh", params={"path": rel})
    assert r.status_code == 503 and r.json()["detail"].startswith("nii2mesh not installed")


def test_skin_mesh_simpleitk_missing_500(client, fake_subject, tools, monkeypatch):
    rel = str(_head(fake_subject).relative_to(fake_subject.root))
    monkeypatch.setitem(__import__("sys").modules, "SimpleITK", None)
    r = client.get(f"{BASE}/skin-mesh", params={"path": rel})
    assert r.status_code == 500 and "SimpleITK not available" in r.json()["detail"]
    assert tools.calls == []


def test_skin_mesh_unreadable_volume_500(client, fake_subject, tools):
    p = fake_subject.root / "processed/preprocessing/bad_T1w.nii.gz"
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(b"not a nifti")
    r = client.get(f"{BASE}/skin-mesh", params={"path": "processed/preprocessing/bad_T1w.nii.gz"})
    assert r.status_code == 500 and "Skin segmentation failed" in r.json()["detail"]
    tools.assert_not_called("/usr/bin/nii2mesh ")


def test_skin_mesh_nii2mesh_failure_500(client, fake_subject, tools):
    rel = str(_head(fake_subject).relative_to(fake_subject.root))
    tools.script("/usr/bin/nii2mesh ", returncode=1)
    r = client.get(f"{BASE}/skin-mesh", params={"path": rel})
    assert r.status_code == 500 and "nii2mesh failed" in r.json()["detail"]


def test_skin_mesh_nii2mesh_timeout_504(client, fake_subject, tools):
    rel = str(_head(fake_subject).relative_to(fake_subject.root))
    tools.timeouts.add("nii2mesh")
    r = client.get(f"{BASE}/skin-mesh", params={"path": rel})
    assert r.status_code == 504


def test_skin_mesh_no_output_500(client, fake_subject, tools):
    rel = str(_head(fake_subject).relative_to(fake_subject.root))
    tools.skip_mesh_output = True
    r = client.get(f"{BASE}/skin-mesh", params={"path": rel})
    assert r.status_code == 500 and r.json()["detail"] == "nii2mesh produced no output"


def test_skin_mesh_missing_param_422(client, fake_subject, tools):
    assert client.get(f"{BASE}/skin-mesh").status_code == 422


# ------------------------------------------------------------ /split-lesion
def _lesion(subj, labels=(1, 2, 3), rel="sub-subj-001/anat/lesion.nii.gz"):
    data = np.zeros((6, 6, 6), np.int16)
    for i, lab in enumerate(labels):
        data[i, :, :] = lab
    return subj.add_nifti(rel, shape=(6, 6, 6), data=data)


def test_split_lesion_writes_binary_mask_per_label(client, fake_subject):
    _lesion(fake_subject)
    r = client.post(f"{BASE}/split-lesion", params={"path": "sub-subj-001/anat/lesion.nii.gz"})
    assert r.status_code == 200, r.text
    created = r.json()["created"]
    assert [c["label"] for c in created] == ["tumorcore", "edema", "enhancing", "necrosis"]
    for slices, c in zip(([0, 2], [1], [2], [0]), created):
        assert c["path"].endswith(f"processed/segmentations/lesion/sub-subj-001_space-qsiprep_desc-gliomoda_{c['label']}.nii.gz")
        img = nib.load(c["path"])
        arr = np.asarray(img.dataobj)
        assert img.get_data_dtype() == np.uint8 and set(np.unique(arr)) == {0, 1}
        assert arr.sum() == 36 * len(slices) and arr[slices].all()  # exactly the slices of this region


def test_split_lesion_skips_absent_labels(client, fake_subject):
    _lesion(fake_subject, labels=(2, 2, 7))
    created = client.post(f"{BASE}/split-lesion", params={"path": "sub-subj-001/anat/lesion.nii.gz"}).json()["created"]
    assert [c["label"] for c in created] == ["edema"]
    assert int(np.asarray(nib.load(created[0]["path"]).dataobj).sum()) == 72


def test_split_lesion_no_known_labels_returns_empty(client, fake_subject):
    _lesion(fake_subject, labels=(9, 9, 9))
    r = client.post(f"{BASE}/split-lesion", params={"path": "sub-subj-001/anat/lesion.nii.gz"})
    assert r.status_code == 200 and r.json() == {"created": []}


def test_split_lesion_plain_nii_accepted(client, fake_subject):
    _lesion(fake_subject, rel="l.nii")
    assert [c["label"] for c in client.post(f"{BASE}/split-lesion", params={"path": "l.nii"}).json()["created"]][0] == "tumorcore"


@pytest.mark.parametrize("path,status,detail", [
    ("sub-subj-001/anat/lesion.mgz", 400, "File type not allowed"),
    ("lesion.txt", 400, "File type not allowed"),
    ("../subj-002/l.nii.gz", 400, "Invalid path"),
    ("/etc/l.nii.gz", 400, "Invalid path"),
    ("nope.nii.gz", 404, "File not found"),
])
def test_split_lesion_rejected_paths(client, fake_subject, path, status, detail):
    r = client.post(f"{BASE}/split-lesion", params={"path": path})
    assert r.status_code == status and r.json()["detail"] == detail
    assert not list((fake_subject.root / "processed/segmentations").glob("lesion/*.nii.gz"))


def test_split_lesion_corrupt_file_500(client, fake_subject):
    (fake_subject.root / "bad.nii.gz").write_bytes(b"garbage")
    r = client.post(f"{BASE}/split-lesion", params={"path": "bad.nii.gz"})
    assert r.status_code == 500 and "Failed to split lesion mask" in r.json()["detail"]


def test_split_lesion_missing_param_422(client, fake_subject):
    assert client.post(f"{BASE}/split-lesion").status_code == 422


# ------------------------------------------------------- unknown subjects
@pytest.mark.parametrize("method,ep", [("get", "nifti-mesh"), ("get", "skin-mesh"), ("post", "split-lesion")])
def test_unknown_subject_404_and_no_tool_run(client, data_root, tools, method, ep):
    r = getattr(client, method)(f"/api/subjects/ghost/{ep}", params={"path": "x.nii.gz"})
    assert r.status_code == 404 and r.json()["detail"] == "Subject not found"
    assert tools.calls == []


@pytest.mark.parametrize("method,ep", [("get", "nifti-mesh"), ("get", "skin-mesh"), ("post", "split-lesion")])
@pytest.mark.parametrize("sid", ["%2e%2e", "bad%20id"])
def test_invalid_subject_id_rejected(client, data_root, tools, method, ep, sid):
    r = getattr(client, method)(f"/api/subjects/{sid}/{ep}", params={"path": "x.nii.gz"})
    assert 400 <= r.status_code < 500
    assert tools.calls == []


# ------------------------------------------------- /nifti-mesh v2 (iso / labels)
def _argv(tools, name="/usr/bin/nii2mesh "):
    return tools.find(name)


def test_nifti_mesh_default_argv_unchanged_for_integer_data(client, fake_subject, tools):
    _blob(fake_subject)
    client.get(f"{BASE}/nifti-mesh", params={"path": MASK_REL})
    assert tools.assert_called("mrconvert ").cmd[3:] == ["-datatype", "int16"]
    assert tools.assert_called("/usr/bin/nii2mesh ").cmd[2:10] == ["-i", "m", "-l", "0", "-r", "0.15", "-s", "20"]


def test_nifti_mesh_float_map_not_truncated_to_int16(client, fake_subject, tools):
    x = np.linspace(0, 1, N ** 3, dtype=np.float32).reshape(N, N, N)
    fake_subject.add_nifti("sub-subj-001/anat/prob.nii.gz", shape=(N, N, N), data=x)
    r = client.get(f"{BASE}/nifti-mesh", params={"path": "sub-subj-001/anat/prob.nii.gz"})
    assert r.status_code == 200, r.text
    assert tools.assert_called("mrconvert ").cmd[3:] == ["-datatype", "float32"]


def test_nifti_mesh_iso_params_reach_argv_without_conversion(client, fake_subject, tools):
    _blob(fake_subject)
    r = client.get(f"{BASE}/nifti-mesh", params={"path": MASK_REL, "mode": "iso", "iso": 0.5, "smooth": 5,
                                                 "reduce": 0.3, "largest": 1})
    assert r.status_code == 200, r.text
    n2m = tools.assert_called("/usr/bin/nii2mesh ")
    assert n2m.cmd[1] == str(fake_subject.root / MASK_REL)  # float NIfTI read natively
    assert n2m.cmd[2:10] == ["-i", "0.5", "-l", "1", "-r", "0.3", "-s", "5"]
    tools.assert_not_called("mrconvert ")


def test_nifti_mesh_fill_adds_bubble_flag_only_when_asked(client, fake_subject, tools):
    _blob(fake_subject)
    client.get(f"{BASE}/nifti-mesh", params={"path": MASK_REL, "mode": "iso", "iso": 0.5, "fill": 1})
    assert tools.assert_called("/usr/bin/nii2mesh ").cmd[10:12] == ["-b", "1"]
    client.get(f"{BASE}/nifti-mesh", params={"path": MASK_REL})
    assert "-b" not in tools.find("/usr/bin/nii2mesh ")[-1].cmd


def test_nifti_mesh_iso_requires_value(client, fake_subject, tools):
    _blob(fake_subject)
    r = client.get(f"{BASE}/nifti-mesh", params={"path": MASK_REL, "mode": "iso"})
    assert r.status_code == 400 and tools.calls == []


@pytest.mark.parametrize("params", [{"mode": "bogus"}, {"smooth": 999}, {"reduce": 0}, {"iso": "nan", "mode": "iso"},
                                    {"labels": "1;rm -rf"}, {"largest": 2}])
def test_nifti_mesh_bad_params_rejected_before_tools(client, fake_subject, tools, params):
    _blob(fake_subject)
    r = client.get(f"{BASE}/nifti-mesh", params={"path": MASK_REL, **params})
    assert r.status_code == 422 and tools.calls == []


@pytest.mark.parametrize("labels", ["", ",", "a,b", "1,,2"])
def test_nifti_mesh_empty_or_non_numeric_labels_422(client, fake_subject, tools, labels):
    _blob(fake_subject)
    r = client.get(f"{BASE}/nifti-mesh", params={"path": MASK_REL, "mode": "labels", "labels": labels})
    assert r.status_code == 422 and tools.calls == []


def test_mesh_locks_are_a_fixed_size_stripe(client, fake_subject, tools):
    from app.routes import mesh_viewer
    n = len(mesh_viewer._mesh_locks)
    _blob(fake_subject)
    for s in range(3):
        client.get(f"{BASE}/nifti-mesh", params={"path": MASK_REL, "smooth": s})
    assert len(mesh_viewer._mesh_locks) == n


def test_nifti_mesh_cache_key_covers_path_params_and_mtime(client, fake_subject, tools):
    # same basename in two folders must not collide
    _blob(fake_subject, rel="a/seg.nii.gz", lo=(1, 1, 1), hi=(3, 3, 3))
    _blob(fake_subject, rel="b/seg.nii.gz", lo=(5, 5, 5), hi=(9, 9, 9))
    a = em.parse_obj(client.get(f"{BASE}/nifti-mesh", params={"path": "a/seg.nii.gz"}).text)[0]
    b = em.parse_obj(client.get(f"{BASE}/nifti-mesh", params={"path": "b/seg.nii.gz"}).text)[0]
    assert a.max() == 3 and b.min() == 5
    # different parameters -> different cache entry
    client.get(f"{BASE}/nifti-mesh", params={"path": "a/seg.nii.gz", "mode": "iso", "iso": 0.5})
    client.get(f"{BASE}/nifti-mesh", params={"path": "a/seg.nii.gz", "mode": "iso", "iso": 0.7})
    assert len(_cached(fake_subject, "seg")) == 4
    n = len(tools.find("/usr/bin/nii2mesh "))
    client.get(f"{BASE}/nifti-mesh", params={"path": "a/seg.nii.gz", "mode": "iso", "iso": 0.7})
    assert len(tools.find("/usr/bin/nii2mesh ")) == n  # served from cache


def test_mesh_cache_key_unit():
    from app.services.mesh import mesh_cache_key
    k = mesh_cache_key("a/x.nii.gz", 1, 2, {"smooth": 20})
    assert k == mesh_cache_key("a/x.nii.gz", 1, 2, {"smooth": 20})
    assert len({k, mesh_cache_key("b/x.nii.gz", 1, 2, {"smooth": 20}), mesh_cache_key("a/x.nii.gz", 2, 2, {"smooth": 20}),
                mesh_cache_key("a/x.nii.gz", 1, 2, {"smooth": 21})}) == 4


def _labelmap(subj, rel="sub-subj-001/anat/aseg.nii.gz"):
    data = np.zeros((N, N, N), np.float32)
    data[1:4, 1:4, 1:4] = 2
    data[8:12, 8:12, 8:12] = 7
    return subj.add_nifti(rel, shape=(N, N, N), data=data), rel


def test_nifti_mesh_labels_manifest_and_per_label_meshes(client, fake_subject, tools):
    _, rel = _labelmap(fake_subject)
    r = client.get(f"{BASE}/nifti-mesh", params={"path": rel, "mode": "labels", "smooth": 10, "reduce": 0.2})
    assert r.status_code == 200, r.text
    assert r.headers["content-type"] == "application/json"
    m = r.json()["labels"]
    assert [x["label"] for x in m] == [2, 7]
    # one cropped binary mask per label, meshed at 0.5 (nii2mesh -a is not used: it segfaults on some grids)
    runs = tools.find("/usr/bin/nii2mesh ")
    assert len(runs) == 2
    assert all(r.cmd[2:10] == ["-i", "0.5", "-l", "0", "-r", "0.2", "-s", "10"] for r in runs)
    assert sorted(Path(r.cmd[1]).name for r in runs) == ["label_2.nii.gz", "label_7.nii.gz"]
    tools.assert_not_called("mrconvert ")
    for item in m:
        got = client.get(item["url"].replace("/subjects", "/api/subjects", 1))
        assert got.status_code == 200, got.text
        V, _ = em.parse_obj(got.text)
        lo, hi = ((1, 4) if item["label"] == 2 else (8, 12))
        assert V.min() == lo and V.max() == hi
    assert len(tools.find("/usr/bin/nii2mesh ")) == 2  # manifest + both meshes came from the same two runs
    assert os.listdir(tools.scratch) == []


def test_nifti_mesh_labels_explicit_list_and_missing_label(client, fake_subject, tools):
    _, rel = _labelmap(fake_subject)
    r = client.get(f"{BASE}/nifti-mesh", params={"path": rel, "mode": "labels", "labels": "7,99"})
    assert [x["label"] for x in r.json()["labels"]] == [7]
    r = client.get(f"{BASE}/nifti-mesh", params={"path": rel, "mode": "label", "label": 99, "labels": "7,99"})
    assert r.status_code == 404


def test_nifti_mesh_labels_rejects_non_label_map(client, fake_subject, tools):
    fake_subject.add_nifti("sub-subj-001/anat/f.nii.gz", shape=(N, N, N),
                           data=np.random.default_rng(0).random((N, N, N)).astype(np.float32))
    r = client.get(f"{BASE}/nifti-mesh", params={"path": "sub-subj-001/anat/f.nii.gz", "mode": "labels"})
    assert r.status_code == 400 and tools.calls == []


def test_crop_label_masks_bbox_padding_and_world_offset(tmp_path):
    from app.services.mesh import crop_label_masks
    data = np.zeros((20, 20, 20), np.float32)
    data[5:8, 6:9, 10:12] = 3
    aff = np.diag([2.0, 2.0, 2.0, 1.0])
    aff[:3, 3] = [-10, -20, -30]
    src = tmp_path / "l.nii.gz"
    nib.save(nib.Nifti1Image(data, aff), str(src))
    out = crop_label_masks(str(src), [3, 9], tmp_path, pad=2)
    assert list(out) == [3]  # label 9 has no voxels
    img = nib.load(str(out[3]))
    assert img.shape == (7, 7, 6)  # bbox 3x3x2 + 2 voxels each side
    assert np.asarray(img.dataobj).sum() == 3 * 3 * 2
    # first cropped voxel is original voxel (3, 4, 8) -> same world position
    assert np.allclose(img.affine[:3, 3], aff[:3, :3] @ [3, 4, 8] + aff[:3, 3])


def test_nifti_mesh_label_without_output_is_omitted_and_404_without_rerun(client, fake_subject, tools):
    _, rel = _labelmap(fake_subject)
    tools.skip_inputs = {"label_7.nii.gz"}
    r = client.get(f"{BASE}/nifti-mesh", params={"path": rel, "mode": "labels"})
    assert [x["label"] for x in r.json()["labels"]] == [2]
    n = len(tools.find("/usr/bin/nii2mesh "))
    assert n == 2
    r = client.get(f"{BASE}/nifti-mesh", params={"path": rel, "mode": "label", "label": 7})
    assert r.status_code == 404
    assert len(tools.find("/usr/bin/nii2mesh ")) == n  # never regenerated
    assert not list((fake_subject.root / "processed/cache/mesh").rglob("*.part.obj"))


def test_nifti_mesh_manifest_urls_hit_the_same_cache_key(client, fake_subject, tools):
    _, rel = _labelmap(fake_subject)
    params = {"path": rel, "mode": "labels", "largest": 1, "fill": 1}
    m = client.get(f"{BASE}/nifti-mesh", params=params).json()["labels"]
    n = len(tools.find("/usr/bin/nii2mesh "))
    for item in m:
        assert client.get(item["url"].replace("/subjects", "/api/subjects", 1)).status_code == 200
    assert len(tools.find("/usr/bin/nii2mesh ")) == n


def test_nifti_mesh_labels_key_ignores_fill_and_round_trips_reduce(client, fake_subject, tools):
    _, rel = _labelmap(fake_subject)
    m = client.get(f"{BASE}/nifti-mesh", params={"path": rel, "mode": "labels", "reduce": 0.123456789}).json()["labels"]
    assert all("fill=" not in x["url"] and "reduce=0.123456789" in x["url"] for x in m)
    n = len(tools.find("/usr/bin/nii2mesh "))
    # fill never applies to per-label meshes, so it does not split their cache; reduce keeps every digit
    for item in m:
        assert client.get(item["url"].replace("/subjects", "/api/subjects", 1)).status_code == 200
    assert client.get(f"{BASE}/nifti-mesh", params={"path": rel, "mode": "labels", "reduce": 0.123456789, "fill": 1}).status_code == 200
    assert len(tools.find("/usr/bin/nii2mesh ")) == n
    assert not list((fake_subject.root / "processed/cache/mesh").rglob("*.part.obj"))


def test_nifti_mesh_labels_mgz_needs_no_conversion(client, fake_subject, tools):
    _, rel = _labelmap(fake_subject, rel="sub-subj-001/anat/aseg.mgz")
    r = client.get(f"{BASE}/nifti-mesh", params={"path": rel, "mode": "labels"})
    assert r.status_code == 200, r.text
    assert [x["label"] for x in r.json()["labels"]] == [2, 7]
    tools.assert_not_called("mrconvert ")  # the label masks are cropped from the source itself


def test_nifti_mesh_labels_param_is_bounded(client, fake_subject, tools):
    _, rel = _labelmap(fake_subject)
    too_many = ",".join(str(i) for i in range(1, 258))
    for bad in (too_many, "123456", "1,,2"):
        assert client.get(f"{BASE}/nifti-mesh", params={"path": rel, "mode": "labels", "labels": bad}).status_code == 422
    assert tools.calls == []


def test_nifti_mesh_identical_concurrent_requests_generate_once(client, fake_subject, tools):
    from concurrent.futures import ThreadPoolExecutor
    _blob(fake_subject)
    with ThreadPoolExecutor(4) as pool:
        rs = list(pool.map(lambda _: client.get(f"{BASE}/nifti-mesh", params={"path": MASK_REL, "mode": "iso", "iso": 0.5}), range(4)))
    assert [r.status_code for r in rs] == [200] * 4
    assert len(tools.find("/usr/bin/nii2mesh ")) == 1
    assert not list((fake_subject.root / "processed/cache/mesh").glob("*.part.obj"))


def test_nifti_mesh_failed_generation_cleans_part_files(client, fake_subject, tools):
    _blob(fake_subject)
    tools.skip_mesh_output = True
    r = client.get(f"{BASE}/nifti-mesh", params={"path": MASK_REL, "mode": "iso", "iso": 0.5})
    assert r.status_code == 500
    assert not list((fake_subject.root / "processed/cache/mesh").glob("*.part.obj"))


@pytest.mark.parametrize("labels", [",".join(str(i) for i in range(1, 258)), "70000", "1,65536"])
def test_nifti_mesh_explicit_labels_are_bounded(client, fake_subject, tools, labels):
    _, rel = _labelmap(fake_subject)
    r = client.get(f"{BASE}/nifti-mesh", params={"path": rel, "mode": "labels", "labels": labels})
    assert r.status_code == 422 and tools.calls == []


def test_nifti_mesh_sibling_prefix_dir_rejected_commonpath(client, fake_subject, tools, data_root):
    sib = data_root / "subj-001-evil"
    sib.mkdir()
    nib.save(nib.Nifti1Image(np.ones((4, 4, 4), np.float32), np.eye(4)), str(sib / "x.nii.gz"))
    r = client.get(f"{BASE}/nifti-mesh", params={"path": "../subj-001-evil/x.nii.gz"})
    assert r.status_code == 400
    assert tools.calls == []


@pytest.mark.parametrize("bad", ["../../etc/x.nii.gz", "/etc/x.nii.gz", "a\x00.nii.gz", "..\\..\\x.nii.gz"])
def test_nifti_mesh_rejects_bad_paths_with_400(client, fake_subject, bad):
    r = client.get("/api/subjects/subj-001/nifti-mesh", params={"path": bad})
    assert r.status_code == 400
