"""HTTP-level tests for app/routes/resection.py (MRtrix tools faked)."""
import json
import types

import nibabel as nib
from pathlib import Path

import numpy as np
import pytest

SID = "subj-001"
BASE = f"/api/subjects/{SID}"
REF = f"sub-{SID}/anat/sub-{SID}_T1w.nii.gz"
PLANS = "processed/resection_plans"


def _mask_arr(shape, voxels):
    a = np.zeros(shape, dtype=np.uint8)
    for v in voxels:
        a[v] = 1
    return a


def _add_mask(subj, rel, voxels, shape=(5, 5, 5), affine=None):
    path = subj.root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    nib.save(nib.Nifti1Image(_mask_arr(shape, voxels), np.eye(4) if affine is None else affine),
             str(path))
    return path


def _add_plan(subj, name, voxels, history=None, shape=(5, 5, 5)):
    _add_mask(subj, f"{PLANS}/{name}.nii.gz", voxels, shape)
    hist = subj.root / PLANS / f"{name}_history.json"
    hist.write_text(json.dumps(history if history is not None else {"volumePath": REF}))
    return hist


def _save(client, name="Plan A", bitmap=None, dims=(4, 4, 4), ref=REF, history=b'{"ops": [1]}',
          sid=SID, dims_raw=None):
    if bitmap is None:
        bitmap = np.zeros(dims, dtype=np.uint8)
    return client.post(
        f"/api/subjects/{sid}/save-resection-plan",
        data={"name": name, "ref_volume": ref,
              "draw_dims": dims_raw if dims_raw is not None else json.dumps(list(dims))},
        files={"mask": ("mask.bin", np.asarray(bitmap, dtype=np.uint8).tobytes(order="F")),
               "history": ("h.json", history)},
    )


# ------------------------------------------------------------- list
def test_list_empty_subject_returns_empty_list(client, data_root):
    r = client.get("/api/subjects/subj-002/resection-plans")
    assert r.status_code == 200 and r.json() == []


def test_list_plans_sorted_with_history_meta(client, fake_subject):
    _add_plan(fake_subject, "B_plan", [(1, 1, 1)], {"volumePath": "x/y.nii.gz"})
    _add_plan(fake_subject, "A_plan", [(2, 2, 2)])
    r = client.get(f"{BASE}/resection-plans")
    assert r.status_code == 200
    assert r.json() == [
        {"name": "A_plan", "maskPath": f"{PLANS}/A_plan.nii.gz",
         "historyPath": f"{PLANS}/A_plan_history.json", "volumePath": REF},
        {"name": "B_plan", "maskPath": f"{PLANS}/B_plan.nii.gz",
         "historyPath": f"{PLANS}/B_plan_history.json", "volumePath": "x/y.nii.gz"},
    ]


def test_list_skips_mask_without_history_and_tolerates_bad_history(client, fake_subject):
    _add_mask(fake_subject, f"{PLANS}/orphan.nii.gz", [(0, 0, 0)])
    _add_plan(fake_subject, "ok", [(0, 0, 0)])
    (fake_subject.root / PLANS / "ok_history.json").write_text("{broken")
    r = client.get(f"{BASE}/resection-plans")
    assert [p["name"] for p in r.json()] == ["ok"]
    assert r.json()[0]["volumePath"] == ""


def test_list_unknown_subject_404(client, data_root):
    assert client.get("/api/subjects/ghost/resection-plans").status_code == 404


def test_invalid_subject_id_400(client, data_root):
    assert client.get("/api/subjects/%2e%2e/resection-plans").status_code == 400


# ------------------------------------------------------------- save
def test_save_identity_orientation_stores_exact_voxels(client, fake_subject):
    bitmap = np.zeros((4, 4, 4), dtype=np.uint8)
    bitmap[1, 2, 3] = 1
    bitmap[0, 0, 0] = 255  # any nonzero is binarised
    r = _save(client, bitmap=bitmap)
    assert r.status_code == 200
    assert r.json() == {"status": "ok", "name": "Plan_A",
                        "maskPath": f"{PLANS}/Plan_A.nii.gz",
                        "historyPath": f"{PLANS}/Plan_A_history.json"}
    img = nib.load(str(fake_subject.root / PLANS / "Plan_A.nii.gz"))
    data = np.asarray(img.dataobj)
    assert data.dtype == np.uint8 and data.shape == (4, 4, 4)
    assert data.sum() == 2 and data[1, 2, 3] == 1 and data[0, 0, 0] == 1
    assert json.loads((fake_subject.root / PLANS / "Plan_A_history.json").read_text()) == {"ops": [1]}


def test_save_reorients_ras_bitmap_to_native_las(client, fake_subject):
    """Native LAS (x flipped): RAS voxel (1,2,3) lands at native (2,2,3) on a 4-wide axis."""
    aff = np.diag([-1.0, 1.0, 1.0, 1.0])
    fake_subject.add_nifti("processed/las_ref.nii.gz", shape=(4, 4, 4))
    nib.save(nib.Nifti1Image(np.zeros((4, 4, 4), dtype=np.float32), aff),
             str(fake_subject.root / "processed/las_ref.nii.gz"))
    bitmap = np.zeros((4, 4, 4), dtype=np.uint8)
    bitmap[1, 2, 3] = 1
    assert _save(client, bitmap=bitmap, ref="processed/las_ref.nii.gz").status_code == 200
    img = nib.load(str(fake_subject.root / PLANS / "Plan_A.nii.gz"))
    data = np.asarray(img.dataobj)
    assert data.sum() == 1 and data[2, 2, 3] == 1
    assert np.allclose(img.affine, aff)


def test_save_then_list_mask_ras_and_history_roundtrip(client, fake_subject):
    aff = np.diag([-1.0, 1.0, 1.0, 1.0])
    nib.save(nib.Nifti1Image(np.zeros((4, 4, 4), dtype=np.float32), aff),
             str(fake_subject.root / "processed/las_ref.nii.gz"))
    bitmap = np.zeros((4, 4, 4), dtype=np.uint8)
    bitmap[1, 2, 3] = 1
    bitmap[3, 0, 1] = 1
    _save(client, name="rt", bitmap=bitmap, ref="processed/las_ref.nii.gz",
          history=b'{"volumePath": "processed/las_ref.nii.gz"}')
    listed = client.get(f"{BASE}/resection-plans").json()
    assert listed[0]["name"] == "rt" and listed[0]["volumePath"] == "processed/las_ref.nii.gz"
    r = client.get(f"{BASE}/resection-plans/rt/mask-ras")
    assert r.status_code == 200
    assert r.headers["content-type"] == "application/octet-stream"
    assert r.content == bitmap.tobytes(order="F")  # exact RAS round trip
    h = client.get(f"{BASE}/resection-plans/rt/history")
    assert h.status_code == 200 and h.json() == {"volumePath": "processed/las_ref.nii.gz"}


def test_save_name_sanitised(client, fake_subject):
    r = _save(client, name="my plan:v1/x")
    assert r.status_code == 200 and r.json()["name"] == "my_plan_v1_x"
    assert (fake_subject.root / PLANS / "my_plan_v1_x.nii.gz").exists()


@pytest.mark.parametrize("name", ["", "..", "   ", "___"])
def test_save_invalid_name(client, fake_subject, name):
    r = _save(client, name=name)
    assert r.status_code in (400, 422)
    assert not list((fake_subject.root / PLANS).glob("*.nii.gz"))


def test_save_traversal_name_stays_in_plans_dir(client, fake_subject):
    r = _save(client, name="../../evil")
    assert r.status_code == 200
    assert r.json()["name"] == ".._.._evil"  # separators neutralised, name stays a single filename
    assert not (fake_subject.root.parent / "evil.nii.gz").exists()
    assert (fake_subject.root / PLANS / ".._.._evil.nii.gz").exists()


@pytest.mark.parametrize("ref", ["../subj-002/x.nii.gz", "/etc/hosts"])
def test_save_traversal_ref_rejected(client, fake_subject, ref):
    r = _save(client, ref=ref)
    assert r.status_code == 400
    assert not list((fake_subject.root / PLANS).glob("*.nii.gz"))


def test_save_missing_ref_404(client, fake_subject):
    r = _save(client, ref="processed/nope.nii.gz")
    assert r.status_code == 404 and "Reference volume" in r.json()["detail"]


@pytest.mark.parametrize("raw", ["[4,4]", "abc", '["a",1,1]', '{"x": 1}'])
def test_save_bad_draw_dims_400(client, fake_subject, raw):
    r = _save(client, dims_raw=raw)
    assert r.status_code == 400 and "draw_dims" in r.json()["detail"]


def test_save_mask_size_mismatch_400(client, fake_subject):
    r = client.post(f"{BASE}/save-resection-plan",
                    data={"name": "p", "ref_volume": REF, "draw_dims": "[4,4,4]"},
                    files={"mask": ("m", b"\x01" * 10), "history": ("h", b"{}")})
    assert r.status_code == 400 and "Mask size 10 != expected 64" in r.json()["detail"]


def test_save_converted_shape_mismatch_400(client, fake_subject):
    r = _save(client, dims=(2, 2, 2))
    assert r.status_code == 400 and "does not match reference shape" in r.json()["detail"]


def test_save_invalid_history_json_400(client, fake_subject):
    r = _save(client, history=b"{nope")
    assert r.status_code == 400 and "Invalid history JSON" in r.json()["detail"]


def test_save_missing_fields_422(client, fake_subject):
    r = client.post(f"{BASE}/save-resection-plan", data={"name": "p"})
    assert r.status_code == 422


def test_save_unknown_subject_404(client, fake_subject):
    assert _save(client, sid="ghost").status_code == 404


def test_save_overwrites_existing_plan(client, fake_subject):
    first = np.zeros((4, 4, 4), dtype=np.uint8)
    first[0, 0, 0] = 1
    second = np.zeros((4, 4, 4), dtype=np.uint8)
    second[3, 3, 3] = 1
    _save(client, name="p", bitmap=first)
    _save(client, name="p", bitmap=second)
    data = np.asarray(nib.load(str(fake_subject.root / PLANS / "p.nii.gz")).dataobj)
    assert data.sum() == 1 and data[3, 3, 3] == 1


# ------------------------------------------------------------- delete
def test_delete_removes_both_files(client, fake_subject):
    _add_plan(fake_subject, "gone", [(0, 0, 0)])
    r = client.delete(f"{BASE}/resection-plans/gone")
    assert r.status_code == 200 and r.json() == {"status": "ok"}
    assert not (fake_subject.root / PLANS / "gone.nii.gz").exists()
    assert not (fake_subject.root / PLANS / "gone_history.json").exists()
    assert client.get(f"{BASE}/resection-plans").json() == []


def test_delete_only_history_present(client, fake_subject):
    (fake_subject.root / PLANS).mkdir(parents=True)
    (fake_subject.root / PLANS / "h_history.json").write_text("{}")
    assert client.delete(f"{BASE}/resection-plans/h").status_code == 200
    assert not (fake_subject.root / PLANS / "h_history.json").exists()


def test_delete_leaves_other_plans(client, fake_subject):
    _add_plan(fake_subject, "a", [(0, 0, 0)])
    _add_plan(fake_subject, "b", [(0, 0, 0)])
    client.delete(f"{BASE}/resection-plans/a")
    assert [p["name"] for p in client.get(f"{BASE}/resection-plans").json()] == ["b"]


def test_delete_unknown_plan_404(client, fake_subject):
    assert client.delete(f"{BASE}/resection-plans/nope").status_code == 404


def test_delete_unknown_subject_404(client, data_root):
    assert client.delete("/api/subjects/ghost/resection-plans/x").status_code == 404


def test_delete_traversal_name_cannot_escape(client, fake_subject):
    victim = fake_subject.root / "victim.nii.gz"
    victim.write_bytes(b"x")
    r = client.delete(f"{BASE}/resection-plans/..%2Fvictim")
    assert r.status_code in (400, 404)
    assert victim.exists()


def test_delete_dotdot_name_rejected(client, fake_subject):
    r = client.delete(f"{BASE}/resection-plans/..")
    assert r.status_code in (400, 404)


# ------------------------------------------------------------- mask-ras / history
def test_mask_ras_identity_known_layout(client, fake_subject):
    _add_plan(fake_subject, "m", [(0, 0, 0), (1, 0, 0), (0, 1, 0)], shape=(2, 2, 2))
    r = client.get(f"{BASE}/resection-plans/m/mask-ras")
    # Fortran order over (2,2,2): index = x + 2y + 4z
    assert r.content == bytes([1, 1, 1, 0, 0, 0, 0, 0])


def test_mask_ras_canonicalises_non_ras_affine(client, fake_subject):
    """LAS mask with voxel (0,0,0) -> RAS flat index of x=1 (flipped)."""
    path = fake_subject.root / PLANS / "las.nii.gz"
    path.parent.mkdir(parents=True)
    nib.save(nib.Nifti1Image(_mask_arr((2, 2, 2), [(0, 0, 0)]), np.diag([-1.0, 1, 1, 1])), str(path))
    r = client.get(f"{BASE}/resection-plans/las/mask-ras")
    assert r.content == bytes([0, 1, 0, 0, 0, 0, 0, 0])


def test_mask_ras_missing_and_invalid(client, fake_subject):
    assert client.get(f"{BASE}/resection-plans/nope/mask-ras").status_code == 404
    assert client.get(f"{BASE}/resection-plans/../mask-ras").status_code in (400, 404)
    assert client.get("/api/subjects/ghost/resection-plans/x/mask-ras").status_code == 404


def test_history_missing_404(client, fake_subject):
    r = client.get(f"{BASE}/resection-plans/nope/history")
    assert r.status_code == 404 and r.json()["detail"] == "History not found"


def test_history_traversal_cannot_escape(client, fake_subject):
    (fake_subject.root / "secret_history.json").write_text('{"s": 1}')
    r = client.get(f"{BASE}/resection-plans/..%2Fsecret/history")
    assert r.status_code in (400, 404)


def test_history_unknown_subject_404(client, data_root):
    assert client.get("/api/subjects/ghost/resection-plans/x/history").status_code == 404


# ------------------------------------------------------------- tract impact
def _tracts(subj):
    # add_tck: streamline i runs (i,0,0)->(i,1,0)->(i,2,0)
    subj.add_tck("processed/tracts/a.tck", 2)
    subj.add_tck("processed/tracts/sub/b.tck", 4)
    subj.add_tck("processed/tracts/c.tck", 2)


def test_plan_tract_impact_exact_counts_sorted(client, fake_subject):
    _tracts(fake_subject)
    # voxel (1,1,0): hits streamline 1 of every tract; (3,2,0): streamline 3 of b only
    _add_plan(fake_subject, "p", [(1, 1, 0), (3, 2, 0)])
    r = client.get(f"{BASE}/resection-plans/p/tract-impact")
    assert r.status_code == 200
    by = {t["name"]: t for t in r.json()["tracts"]}
    assert by["b"] == {"name": "b", "original_count": 4, "resected_count": 2, "pct_removed": 50.0}
    assert by["a"]["resected_count"] == 1 and by["a"]["pct_removed"] == 50.0
    assert by["c"]["resected_count"] == 1


def test_plan_tract_impact_sorted_by_pct_desc(client, fake_subject):
    _tracts(fake_subject)
    # x=1 voxel hits streamline 1 in every tract: a,c -> 1/2=50%; b -> 1/4=25%
    _add_plan(fake_subject, "p", [(1, 1, 0)])
    tracts = client.get(f"{BASE}/resection-plans/p/tract-impact").json()["tracts"]
    assert [t["pct_removed"] for t in tracts] == [50.0, 50.0, 25.0]
    assert tracts[-1]["name"] == "b" and tracts[-1]["resected_count"] == 1


def test_plan_tract_impact_mask_outside_tracts_zero(client, fake_subject):
    _tracts(fake_subject)
    _add_plan(fake_subject, "p", [(4, 4, 4)])
    tracts = client.get(f"{BASE}/resection-plans/p/tract-impact").json()["tracts"]
    assert len(tracts) == 3
    assert all(t["resected_count"] == 0 and t["pct_removed"] == 0.0 for t in tracts)


def test_plan_tract_impact_empty_mask(client, fake_subject):
    _tracts(fake_subject)
    _add_plan(fake_subject, "p", [])
    assert client.get(f"{BASE}/resection-plans/p/tract-impact").json() == {"tracts": []}


def test_plan_tract_impact_no_tracts_dir(client, data_root):
    plans = data_root / "subj-002" / PLANS
    plans.mkdir(parents=True)
    nib.save(nib.Nifti1Image(_mask_arr((3, 3, 3), [(1, 1, 1)]), np.eye(4)), str(plans / "p.nii.gz"))
    assert client.get("/api/subjects/subj-002/resection-plans/p/tract-impact").json() == {"tracts": []}


def test_plan_tract_impact_skips_empty_and_corrupt_tracts(client, fake_subject):
    fake_subject.add_tck("processed/tracts/good.tck", 2)
    fake_subject.add_tck("processed/tracts/empty.tck", 0)
    (fake_subject.root / "processed/tracts/corrupt.tck").write_bytes(b"garbage")
    _add_plan(fake_subject, "p", [(1, 1, 0)])
    tracts = client.get(f"{BASE}/resection-plans/p/tract-impact").json()["tracts"]
    assert [t["name"] for t in tracts] == ["good"]


def test_plan_tract_impact_respects_mask_affine(client, fake_subject):
    """0.5 mm mask voxels: world point (1,1,0) is voxel (2,2,0); only streamline 1 reaches it."""
    fake_subject.add_tck("processed/tracts/a.tck", 2)
    aff = np.diag([0.5, 0.5, 0.5, 1.0])
    path = fake_subject.root / PLANS / "p.nii.gz"
    path.parent.mkdir(parents=True)
    nib.save(nib.Nifti1Image(_mask_arr((5, 5, 5), [(2, 2, 0)]), aff), str(path))
    r = client.get(f"{BASE}/resection-plans/p/tract-impact")
    assert r.json()["tracts"] == [
        {"name": "a", "original_count": 2, "resected_count": 1, "pct_removed": 50.0}]


def test_plan_tract_impact_missing_plan_404(client, fake_subject):
    r = client.get(f"{BASE}/resection-plans/nope/tract-impact")
    assert r.status_code == 404 and "mask not found" in r.json()["detail"]


def test_plan_tract_impact_unknown_subject_404(client, data_root):
    assert client.get("/api/subjects/ghost/resection-plans/x/tract-impact").status_code == 404


# ------------------------------------------------------------- mask-tract-impact
def test_mask_tract_impact_exact(client, fake_subject):
    _tracts(fake_subject)
    _add_mask(fake_subject, "processed/lesion.nii.gz", [(0, 0, 0), (2, 1, 0), (3, 2, 0)])
    r = client.get(f"{BASE}/mask-tract-impact", params={"mask_path": "processed/lesion.nii.gz"})
    assert r.status_code == 200
    by = {t["name"]: t for t in r.json()["tracts"]}
    # streamlines 0, 2, 3 hit; a/c have only 0 and 1 -> 1 of 2 ; b has 0..3 -> 3 of 4
    assert by["a"] == {"name": "a", "original_count": 2, "resected_count": 1, "pct_removed": 50.0}
    assert by["c"]["resected_count"] == 1
    assert by["b"] == {"name": "b", "original_count": 4, "resected_count": 3, "pct_removed": 75.0}
    assert r.json()["tracts"][0]["name"] == "b"


def test_mask_tract_impact_empty_mask(client, fake_subject):
    _tracts(fake_subject)
    _add_mask(fake_subject, "processed/empty.nii.gz", [])
    r = client.get(f"{BASE}/mask-tract-impact", params={"mask_path": "processed/empty.nii.gz"})
    assert r.json() == {"tracts": []}


def test_mask_tract_impact_no_tracts(client, data_root):
    p = data_root / "subj-002" / "m.nii.gz"
    nib.save(nib.Nifti1Image(_mask_arr((3, 3, 3), [(1, 1, 1)]), np.eye(4)), str(p))
    r = client.get("/api/subjects/subj-002/mask-tract-impact", params={"mask_path": "m.nii.gz"})
    assert r.json() == {"tracts": []}


def test_mask_tract_impact_missing_mask_404(client, fake_subject):
    r = client.get(f"{BASE}/mask-tract-impact", params={"mask_path": "nope.nii.gz"})
    assert r.status_code == 404 and r.json()["detail"] == "Mask file not found"


@pytest.mark.parametrize("mp", ["../subj-002/x.nii.gz", "/etc/hosts",
                                "processed/../../subj-002/x.nii.gz"])
def test_mask_tract_impact_traversal_rejected(client, fake_subject, mp):
    assert client.get(f"{BASE}/mask-tract-impact", params={"mask_path": mp}).status_code == 400


def test_mask_tract_impact_requires_mask_path_422(client, fake_subject):
    assert client.get(f"{BASE}/mask-tract-impact").status_code == 422


def test_mask_tract_impact_unknown_subject_404(client, data_root):
    r = client.get("/api/subjects/ghost/mask-tract-impact", params={"mask_path": "a"})
    assert r.status_code == 404


# ------------------------------------------------------------- connectivity matrices
MAT = np.array([[5, 2, 0], [2, 7, 1], [0, 1, 3]], dtype=float)
EXPECTED = [[0.0, 2.0, 0.0], [2.0, 0.0, 1.0], [0.0, 1.0, 0.0]]  # diagonal zeroed


@pytest.fixture
def conn(fake_subject, fake_exec, monkeypatch, tmp_path):
    """Whole-brain tractogram + atlas nodes; tck2connectome/tckedit faked.

    tck2connectome writes into a TemporaryDirectory; swap it for a fixed dir that
    already holds the matrix the 'tool' would have produced.
    """
    fake_subject.add_tck("processed/tracts/tracks.tck", 4)
    nodes = fake_subject.root / "processed/connectivity/test_nodes.mif"
    nodes.parent.mkdir(parents=True, exist_ok=True)
    nodes.touch()
    fixed = tmp_path / "tck_out"
    fixed.mkdir()
    np.savetxt(fixed / "matrix.csv", MAT, delimiter=",")

    class _TD:
        def __enter__(self):
            return str(fixed)

        def __exit__(self, *a):
            return False

    monkeypatch.setattr("app.services.tck_matrix._tempfile",
                        types.SimpleNamespace(TemporaryDirectory=lambda: _TD()))
    fake_exec.strict = True
    fake_exec.script("tck2connectome")
    fake_exec.script("tckedit", creates=[])
    fake_subject.fixed = fixed
    return fake_subject


def _script_tckedit(fake_exec, *_):
    """tckedit output name carries a hash; create it by scanning on call."""
    orig = fake_exec._record

    def rec(args, cwd=None, env=None):
        if str(args[0]) == "tckedit":
            out = args[-2]
            fake_exec.script("tckedit", creates=[out])
        return orig(args, cwd, env)

    fake_exec._record = rec


def test_from_tractogram_count_matrix_and_command(client, conn, fake_exec):
    r = client.get(f"{BASE}/connectivity/matrix/from-tractogram",
                   params={"atlas": "test", "method": "count"})
    assert r.status_code == 200
    j = r.json()
    assert j["matrix"] == EXPECTED and j["shape"] == [3, 3]
    assert j["atlas"] == "test" and j["method"] == "count"
    assert j["scope_indices"] is None and j["hemisphere"] is None
    assert j["labels"] == ["", "", ""]
    call = fake_exec.assert_called("tck2connectome")
    assert "-symmetric -zero_diagonal -assignment_radial_search 2" in call.line
    assert str(conn.root / "processed/tracts/tracks.tck") in call.line
    assert str(conn.root / "processed/connectivity/test_nodes.mif") in call.line


def test_from_tractogram_cached_second_call_skips_tool(client, conn, fake_exec):
    p = {"atlas": "test", "method": "count"}
    client.get(f"{BASE}/connectivity/matrix/from-tractogram", params=p)
    assert len(fake_exec.find("tck2connectome")) == 1
    r = client.get(f"{BASE}/connectivity/matrix/from-tractogram", params=p)
    assert r.json()["matrix"] == EXPECTED
    assert len(fake_exec.find("tck2connectome")) == 1


def test_from_tractogram_meanlength_flags(client, conn, fake_exec):
    r = client.get(f"{BASE}/connectivity/matrix/from-tractogram",
                   params={"atlas": "test", "method": "meanlength"})
    assert r.status_code == 200
    assert "-scale_length -stat_edge mean" in fake_exec.assert_called("tck2connectome").line


def test_from_tractogram_hemisphere_scoping_from_labels(client, conn):
    (conn.root / "processed/connectivity/atlas_test_region_associations.json").write_text(
        json.dumps({"1": "LH_A", "2": "RH_B", "3": "LH_C"}))
    (conn.root / "processed/connectivity/atlas_test_ids.txt").write_text("1\n2\n3\n")
    r = client.get(f"{BASE}/connectivity/matrix/from-tractogram",
                   params={"atlas": "test", "method": "count", "hemisphere": "left"})
    j = r.json()
    assert r.status_code == 200
    assert j["scope_indices"] == [1, 3] and j["hemisphere"] == "left"
    assert j["labels"] == ["LH_A", "LH_C"]
    assert j["matrix"] == [[0.0, 0.0], [0.0, 0.0]]  # parcels 1 and 3 share no edge


def test_from_tractogram_network_scope_via_tsv(client, conn):
    (conn.root / "processed/connectivity/atlas-test_dseg.tsv").write_text(
        "index\tlabel\tnetwork_label\n1\tLH_A\tVis\n2\tRH_B\tVis\n3\tLH_C\tDMN\n")
    r = client.get(f"{BASE}/connectivity/matrix/from-tractogram",
                   params={"atlas": "test", "method": "count",
                           "network_type": "7networks", "network_name": "Vis"})
    j = r.json()
    assert r.status_code == 200
    assert j["scope_indices"] == [1, 2] and j["shape"] == [2, 2]
    assert j["matrix"] == [[0.0, 2.0], [2.0, 0.0]]
    assert len(j["labels"]) == 2


@pytest.mark.parametrize("params,detail", [
    ({"network_type": "bogus", "network_name": "x"}, "network_type must be"),
    ({"network_type": "7networks"}, "network_name is required"),
    ({"hemisphere": "up"}, "hemisphere must be"),
])
def test_from_tractogram_scope_errors_400(client, conn, params, detail):
    r = client.get(f"{BASE}/connectivity/matrix/from-tractogram",
                   params={"atlas": "test", "method": "count", **params})
    assert r.status_code == 400 and detail in r.json()["detail"]


def test_from_tractogram_scope_without_parcels_404(client, conn):
    (conn.root / "processed/connectivity/atlas-test_dseg.tsv").write_text(
        "index\tlabel\tnetwork_label\n1\tLH_A\tVis\n")
    r = client.get(f"{BASE}/connectivity/matrix/from-tractogram",
                   params={"atlas": "test", "method": "count",
                           "network_type": "7networks", "network_name": "Nope"})
    assert r.status_code == 404 and "No parcels found" in r.json()["detail"]


def test_from_tractogram_unknown_method_400(client, conn, fake_exec):
    r = client.get(f"{BASE}/connectivity/matrix/from-tractogram",
                   params={"atlas": "test", "method": "bogus"})
    assert r.status_code == 400 and "Unknown method" in r.json()["detail"]
    fake_exec.assert_not_called("tck2connectome")


def test_from_tractogram_sift_without_weights_400(client, conn):
    r = client.get(f"{BASE}/connectivity/matrix/from-tractogram",
                   params={"atlas": "test", "method": "sift_count"})
    assert r.status_code == 400 and "sift_weights" in r.json()["detail"]


def test_from_tractogram_sift_uses_weights(client, conn, fake_exec):
    w = conn.root / "processed/connectivity/sub_streamlineweights.csv"
    w.write_text("1\n1\n1\n1\n")
    r = client.get(f"{BASE}/connectivity/matrix/from-tractogram",
                   params={"atlas": "test", "method": "sift_invnodevol"})
    assert r.status_code == 200
    line = fake_exec.assert_called("tck2connectome").line
    assert f"-tck_weights_in {w}" in line and "-scale_invnodevol" in line


def test_from_tractogram_microstructure_bad_scalar_400(client, conn):
    r = client.get(f"{BASE}/connectivity/matrix/from-tractogram",
                   params={"atlas": "test", "method": "microstructure", "scalar": "zz"})
    assert r.status_code == 400 and "Unknown scalar" in r.json()["detail"]


def test_from_tractogram_microstructure_missing_scalar_400(client, conn):
    r = client.get(f"{BASE}/connectivity/matrix/from-tractogram",
                   params={"atlas": "test", "method": "microstructure"})
    assert r.status_code == 400 and "Scalar map FA not found" in r.json()["detail"]


def test_from_tractogram_microstructure_runs_tcksample(client, conn, fake_exec):
    conn.add_nifti("processed/derivatives/dwi/scalar_fa.nii.gz")
    fake_exec.script("tcksample")
    r = client.get(f"{BASE}/connectivity/matrix/from-tractogram",
                   params={"atlas": "test", "method": "microstructure"})
    assert r.status_code == 200
    fake_exec.assert_called("tcksample")
    assert "-scale_file" in fake_exec.assert_called("tck2connectome").line


def test_from_tractogram_microstructure_tcksample_failure_500(client, conn, fake_exec):
    conn.add_nifti("processed/derivatives/dwi/scalar_fa.nii.gz")
    fake_exec.script("tcksample", returncode=1)
    r = client.get(f"{BASE}/connectivity/matrix/from-tractogram",
                   params={"atlas": "test", "method": "microstructure"})
    assert r.status_code == 500 and "tcksample failed" in r.json()["detail"]
    fake_exec.assert_not_called("tck2connectome")


def test_from_tractogram_tool_missing_500(client, conn, fake_exec):
    fake_exec.which_missing.add("tck2connectome")
    r = client.get(f"{BASE}/connectivity/matrix/from-tractogram",
                   params={"atlas": "test", "method": "count"})
    assert r.status_code == 500 and "tck2connectome" in r.json()["detail"]


def test_from_tractogram_tool_failure_500(client, conn, fake_exec):
    fake_exec.script("tck2connectome", returncode=1)
    r = client.get(f"{BASE}/connectivity/matrix/from-tractogram",
                   params={"atlas": "test", "method": "count"})
    assert r.status_code == 500 and "tck2connectome [count] failed" in r.json()["detail"]


def test_from_tractogram_missing_tractogram_404(client, fake_subject, fake_exec):
    r = client.get(f"{BASE}/connectivity/matrix/from-tractogram",
                   params={"atlas": "test", "method": "count"})
    assert r.status_code == 404 and "tractogram not found" in r.json()["detail"]


def test_from_tractogram_missing_parcellation_404(client, fake_subject, fake_exec):
    fake_subject.add_tck("processed/tracts/tracks.tck", 2)
    r = client.get(f"{BASE}/connectivity/matrix/from-tractogram",
                   params={"atlas": "nope", "method": "count"})
    assert r.status_code == 404 and "Parcellation not found" in r.json()["detail"]


def test_from_tractogram_missing_params_422(client, conn):
    assert client.get(f"{BASE}/connectivity/matrix/from-tractogram",
                      params={"atlas": "test"}).status_code == 422


def test_from_tractogram_unknown_subject_404(client, conn, fake_exec):
    r = client.get("/api/subjects/ghost/connectivity/matrix/from-tractogram",
                   params={"atlas": "test", "method": "count"})
    assert r.status_code == 404


# -- post-resection matrix
def test_plan_matrix_runs_tckedit_exclude_then_connectome(client, conn, fake_exec):
    _add_plan(conn, "p", [(1, 1, 0)])
    _script_tckedit(fake_exec, conn, "_filtered", "p")
    r = client.get(f"{BASE}/resection-plans/p/connectivity/matrix",
                   params={"atlas": "test", "method": "count"})
    assert r.status_code == 200 and r.json()["matrix"] == EXPECTED
    edit = fake_exec.assert_called("tckedit")
    assert f"-exclude {conn.root / PLANS / 'p.nii.gz'}" in edit.line
    assert str(conn.root / "processed/tracts/tracks.tck") in edit.line
    part = edit.cmd[-2]
    assert "_filtered" in part and part.endswith(".part.tck")  # written to a temp, swapped in on success
    # (the fake's "tckedit" substring match also re-touches the part for tck2connectome via the tmp dir name)
    final = [str(f) for f in (conn.root / "processed/cache/tck_connectivity/_filtered").glob("*.tck")
             if ".part" not in f.name]
    assert len(final) == 1
    # connectome runs on the filtered tractogram, not the original
    assert final[0] in fake_exec.assert_called("tck2connectome").line


def test_plan_matrix_filter_cache_reused(client, conn, fake_exec):
    _add_plan(conn, "p", [(1, 1, 0)])
    _script_tckedit(fake_exec, conn, "_filtered", "p")
    p = {"atlas": "test", "method": "count"}
    client.get(f"{BASE}/resection-plans/p/connectivity/matrix", params=p)
    client.get(f"{BASE}/resection-plans/p/connectivity/matrix", params=p)
    assert len(fake_exec.find("tckedit")) == 1
    assert len(fake_exec.find("tck2connectome")) == 1


def test_plan_matrix_tckedit_missing_500(client, conn, fake_exec):
    _add_plan(conn, "p", [(1, 1, 0)])
    fake_exec.which_missing.add("tckedit")
    r = client.get(f"{BASE}/resection-plans/p/connectivity/matrix",
                   params={"atlas": "test", "method": "count"})
    assert r.status_code == 500 and "tckedit" in r.json()["detail"]


def test_plan_matrix_tckedit_failure_500(client, conn, fake_exec):
    _add_plan(conn, "p", [(1, 1, 0)])
    fake_exec.script("tckedit", returncode=1)
    r = client.get(f"{BASE}/resection-plans/p/connectivity/matrix",
                   params={"atlas": "test", "method": "count"})
    assert r.status_code == 500 and "tckedit failed" in r.json()["detail"]
    fake_exec.assert_not_called("tck2connectome")


def test_plan_matrix_tckedit_timeout_or_failure_leaves_no_cache_file(client, conn, fake_exec, monkeypatch):
    import subprocess as sp
    _add_plan(conn, "p", [(1, 1, 0)])
    cache = conn.root / "processed/cache/tck_connectivity/_filtered"

    def boom(args, *a, **k):
        if str(args[0]) == "tckedit":
            Path(args[-2]).write_bytes(b"truncated")  # partial output before the kill
            raise sp.TimeoutExpired(args, 1)
        raise AssertionError("unexpected")
    monkeypatch.setattr("app.routes.resection.subprocess.run", boom)
    p = {"atlas": "test", "method": "count"}
    r = client.get(f"{BASE}/resection-plans/p/connectivity/matrix", params=p)
    assert r.status_code == 504
    assert not list(cache.glob("*"))  # neither a truncated cache entry nor a stray temp
    fake_exec.assert_not_called("tck2connectome")


def test_plan_matrix_missing_plan_404(client, conn, fake_exec):
    r = client.get(f"{BASE}/resection-plans/nope/connectivity/matrix",
                   params={"atlas": "test", "method": "count"})
    assert r.status_code == 404 and "Resection mask not found" in r.json()["detail"]
    fake_exec.assert_not_called("tckedit")


def test_plan_matrix_missing_tractogram_404(client, fake_subject, fake_exec):
    _add_plan(fake_subject, "p", [(1, 1, 0)])
    r = client.get(f"{BASE}/resection-plans/p/connectivity/matrix",
                   params={"atlas": "test", "method": "count"})
    assert r.status_code == 404 and "tractogram not found" in r.json()["detail"]


def test_plan_matrix_invalid_name_and_subject(client, conn, fake_exec):
    p = {"atlas": "test", "method": "count"}
    assert client.get(f"{BASE}/resection-plans/___/connectivity/matrix", params=p).status_code == 400
    assert client.get("/api/subjects/ghost/resection-plans/p/connectivity/matrix",
                      params=p).status_code == 404
    assert client.get(f"{BASE}/resection-plans/p/connectivity/matrix",
                      params={"atlas": "test"}).status_code == 422
    fake_exec.assert_not_called("tckedit")


# -- post-mask matrix
def test_mask_matrix_exclude_and_matrix(client, conn, fake_exec):
    _add_mask(conn, "processed/lesion.nii.gz", [(1, 1, 0)])
    _script_tckedit(fake_exec, conn, "_filtered_mask", "mask")
    r = client.get(f"{BASE}/mask-connectivity/matrix",
                   params={"mask_path": "processed/lesion.nii.gz", "atlas": "test", "method": "count"})
    assert r.status_code == 200 and r.json()["matrix"] == EXPECTED
    edit = fake_exec.assert_called("tckedit")
    assert f"-exclude {conn.root / 'processed/lesion.nii.gz'}" in edit.line
    assert "_filtered_mask" in edit.cmd[-2] and edit.cmd[-2].endswith(".part.tck")
    final = [str(f) for f in (conn.root / "processed/cache/tck_connectivity/_filtered_mask").glob("*.tck")
             if ".part" not in f.name]
    assert len(final) == 1
    assert final[0] in fake_exec.assert_called("tck2connectome").line


def test_mask_matrix_cache_reused(client, conn, fake_exec):
    _add_mask(conn, "processed/lesion.nii.gz", [(1, 1, 0)])
    _script_tckedit(fake_exec, conn, "_filtered_mask", "mask")
    p = {"mask_path": "processed/lesion.nii.gz", "atlas": "test", "method": "count"}
    client.get(f"{BASE}/mask-connectivity/matrix", params=p)
    client.get(f"{BASE}/mask-connectivity/matrix", params=p)
    assert len(fake_exec.find("tckedit")) == 1


def test_mask_matrix_tckedit_missing_500(client, conn, fake_exec):
    fake_exec.which_missing.add("tckedit")
    r = client.get(f"{BASE}/mask-connectivity/matrix",
                   params={"mask_path": "x", "atlas": "test", "method": "count"})
    assert r.status_code == 500


def test_mask_matrix_tckedit_failure_500(client, conn, fake_exec):
    _add_mask(conn, "processed/lesion.nii.gz", [(1, 1, 0)])
    fake_exec.script("tckedit", returncode=1)
    r = client.get(f"{BASE}/mask-connectivity/matrix",
                   params={"mask_path": "processed/lesion.nii.gz", "atlas": "test", "method": "count"})
    assert r.status_code == 500 and "tckedit failed" in r.json()["detail"]


def test_mask_matrix_missing_mask_404(client, conn, fake_exec):
    r = client.get(f"{BASE}/mask-connectivity/matrix",
                   params={"mask_path": "nope.nii.gz", "atlas": "test", "method": "count"})
    assert r.status_code == 404
    fake_exec.assert_not_called("tckedit")


@pytest.mark.parametrize("mp", ["../subj-002/x.nii.gz", "/etc/hosts"])
def test_mask_matrix_traversal_rejected(client, conn, fake_exec, mp):
    r = client.get(f"{BASE}/mask-connectivity/matrix",
                   params={"mask_path": mp, "atlas": "test", "method": "count"})
    assert r.status_code == 400
    assert fake_exec.calls == []


def test_mask_matrix_missing_params_422(client, conn):
    assert client.get(f"{BASE}/mask-connectivity/matrix",
                      params={"mask_path": "a", "atlas": "test"}).status_code == 422


@pytest.mark.parametrize("verb,suffix", [
    ("delete", ""), ("get", "/mask-ras"), ("get", "/history"), ("get", "/tract-impact"),
])
def test_name_sanitising_to_empty_is_400(client, fake_subject, verb, suffix):
    r = getattr(client, verb)(f"{BASE}/resection-plans/___{suffix}")
    assert r.status_code == 400 and r.json()["detail"] == "Invalid plan name"


# ------------------------------------------- SIFT2 weights follow the filtered tractogram

def _sift_env(fake_subject, monkeypatch):
    import subprocess
    import shutil
    from app.services import tck_matrix as tm

    fake_subject.add_tck("processed/tracts/tracks.tck")
    (fake_subject.root / "processed" / "x_streamlineweights.csv").write_text("1\n2\n")
    (fake_subject.root / "processed" / "nodes_Tiny.mif").write_bytes(b"")
    _add_plan(fake_subject, "P", [(1, 1, 1)])
    calls = []

    def run(argv, **kw):
        argv = [str(a) for a in argv]
        calls.append(argv)
        if argv[0] == "tckedit":
            Path(argv[4]).write_bytes(b"tck")
            if "-tck_weights_out" in argv:
                Path(argv[argv.index("-tck_weights_out") + 1]).write_text("2\n")
        elif argv[0] == "tck2connectome":
            np.savetxt(argv[-2], np.eye(2), delimiter=",")
        return types.SimpleNamespace(returncode=0, stdout="", stderr="")

    monkeypatch.setattr(subprocess, "run", run)
    monkeypatch.setattr(shutil, "which", lambda n, *a, **k: f"/usr/bin/{n}")
    monkeypatch.setattr(tm, "_load_atlas_labels_v2", lambda *a, **k: ["a", "b"])
    return calls


def test_resection_connectivity_filters_sift_weights_with_tractogram(client, fake_subject, monkeypatch):
    calls = _sift_env(fake_subject, monkeypatch)
    r = client.get(f"{BASE}/resection-plans/P/connectivity/matrix", params={"atlas": "Tiny", "method": "sift_count"})
    assert r.status_code == 200, r.text
    edit = next(c for c in calls if c[0] == "tckedit")
    assert edit[edit.index("-tck_weights_in") + 1].endswith("x_streamlineweights.csv")
    assert "-tck_weights_out" in edit
    conn = next(c for c in calls if c[0] == "tck2connectome")
    w = conn[conn.index("-tck_weights_in") + 1]
    assert w.endswith(".weights.txt") and "x_streamlineweights" not in w
    assert Path(w).read_text() == "2\n"  # the filtered weights, not the original file
    assert conn[conn.index("-tck_weights_in") + 2].endswith(".tck") and "_filtered" in conn[conn.index("-tck_weights_in") + 2]


def test_mask_connectivity_filters_sift_weights_and_caches(client, fake_subject, monkeypatch):
    calls = _sift_env(fake_subject, monkeypatch)
    params = {"mask_path": f"{PLANS}/P.nii.gz", "atlas": "Tiny", "method": "sift_invnodevol"}
    assert client.get(f"{BASE}/mask-connectivity/matrix", params=params).status_code == 200
    edit = next(c for c in calls if c[0] == "tckedit")
    assert "-tck_weights_in" in edit and "-tck_weights_out" in edit
    n = len(calls)
    assert client.get(f"{BASE}/mask-connectivity/matrix", params=params).status_code == 200
    assert len(calls) == n  # filtered tck, weights and matrix all cached


def test_resection_connectivity_count_method_still_filters_without_breaking(client, fake_subject, monkeypatch):
    calls = _sift_env(fake_subject, monkeypatch)
    r = client.get(f"{BASE}/resection-plans/P/connectivity/matrix", params={"atlas": "Tiny", "method": "count"})
    assert r.status_code == 200
    conn = next(c for c in calls if c[0] == "tck2connectome")
    assert "-tck_weights_in" not in conn


@pytest.mark.parametrize("atlas", ["../../x", "/tmp/pwn", "a/b"])
def test_resection_connectivity_rejects_bad_atlas(client, fake_subject, monkeypatch, atlas):
    calls = _sift_env(fake_subject, monkeypatch)
    r = client.get(f"{BASE}/resection-plans/P/connectivity/matrix", params={"atlas": atlas, "method": "count"})
    assert r.status_code == 400 and calls == []
