"""HTTP-level tests for app/routes/connectivity.py (MRtrix / scilpy faked).

tck2connectome and the scilpy graph-measures CLI are emulated on top of
``fake_exec`` with real arithmetic on generated NIfTI/TCK data, so matrices
are checked against hand-computed counts.

NOTE: route code skips any lesion path containing "cache", and pytest tmp paths
embed the test name, so no test name below contains that word.
"""
import json
import subprocess
from pathlib import Path
from types import SimpleNamespace

import nibabel as nib
import numpy as np
import pytest
from nibabel.streamlines import Tractogram

SID = "subj-001"
BASE = f"/api/subjects/{SID}/connectivity"
XS = "/api/connectivity/cross-subject"
ATLAS = "Tiny"
TCK_REL = "processed/tracts/whole_ifod2_streamlines.tck"
DSEG_REL = f"processed/atlases/sub-{SID}_seg-{ATLAS}_dseg.nii.gz"
TSV_REL = f"processed/atlases/atlas-{ATLAS}_dseg.tsv"

# Parcels (label = x//2 + 1 on an 8x4x4 grid): 1:{x0,1} 2:{x2,3} 3:{x4,5} 4:{x6,7}
# Streamlines (two end points each):
#   A 1<->2 len 2   B 1<->2 len 3   C 1<->3 len 4   D 3<->4 len 3   E 2<->2 (diagonal)
LINES = [
    [[0, 0, 0], [2, 0, 0]],
    [[0, 1, 0], [3, 1, 0]],
    [[0, 2, 0], [4, 2, 0]],
    [[4, 3, 0], [7, 3, 0]],
    [[2, 0, 1], [3, 0, 1]],
]
COUNT = np.array([[0, 2, 1, 0], [2, 0, 0, 0], [1, 0, 0, 1], [0, 0, 1, 0]], float)
MEANLEN = np.array([[0, 2.5, 4, 0], [2.5, 0, 0, 0], [4, 0, 0, 3], [0, 0, 3, 0]], float)
TSV = (
    "index\tlabel\tnetwork_label\tnetwork_label_17network\n"
    "1\tLH_Vis\tVis\tVisCent\n"
    "2\tRH_Vis\tVis\tVisPeri\n"
    "3\tLH_Default\tDefault\tDefaultA\n"
    "4\tRH_Default\tDefault\tDefaultB\n"
)


# NOTE: DATA_ROOT is tmp_path, which also holds the fixture-created "resources"
# and "library" dirs; list_subjects() treats them as (empty) subjects.
def _real(rows, key="subject_id"):
    return [s for s in rows if s[key].startswith("subj-")]


# ---------------------------------------------------------------- builders
def _build(subj, lines=LINES, tsv=TSV, tck=TCK_REL):
    root = subj.root
    p = root / tck
    p.parent.mkdir(parents=True, exist_ok=True)
    nib.streamlines.save(
        Tractogram([np.asarray(l, dtype=np.float32) for l in lines], affine_to_rasmm=np.eye(4)), str(p))
    seg = np.repeat(np.arange(1, 5, dtype=np.int16), 2)[:, None, None] * np.ones((8, 4, 4), np.int16)
    d = root / DSEG_REL
    d.parent.mkdir(parents=True, exist_ok=True)
    nib.save(nib.Nifti1Image(seg, np.eye(4)), str(d))
    if tsv is not None:
        (root / TSV_REL).write_text(tsv)
    return p, d


def _emulate_connectome(args):
    """tck2connectome: nearest-voxel end-point assignment, symmetric, zero diagonal."""
    args = [str(a) for a in args]
    tck, nodes, out = args[-4], args[-3], args[-2]
    seg = np.asarray(nib.load(nodes).dataobj)
    n = int(seg.max())
    weights = None
    if "-tck_weights_in" in args:
        weights = np.loadtxt(args[args.index("-tck_weights_in") + 1]).ravel()
    mat = np.zeros((n, n))
    nums = np.zeros((n, n))
    for i, s in enumerate(nib.streamlines.load(tck).streamlines):
        s = np.asarray(s)
        a, b = (int(seg[tuple(np.rint(s[k]).astype(int))]) for k in (0, -1))
        if 0 in (a, b) or a == b:
            continue
        length = float(np.linalg.norm(np.diff(s, axis=0), axis=1).sum())
        w = 1.0 if weights is None else float(weights[i])
        val = length if "-scale_length" in args else w
        for x, y in ((a - 1, b - 1), (b - 1, a - 1)):
            mat[x, y] += val
            nums[x, y] += 1
    if "-scale_length" in args:
        mat = np.divide(mat, nums, out=np.zeros_like(mat), where=nums > 0)
    np.savetxt(out, mat, delimiter=",")


@pytest.fixture
def mrtrix(fake_exec, monkeypatch):
    """fake_exec + tck2connectome + scilpy CLI emulation."""
    for t in ("tck2connectome", "scil_connectivity_structural_graph_measures"):
        fake_exec.which_missing.discard(t)
    base_run = subprocess.run

    def run(args, *a, **kw):
        res = base_run(args, *a, **kw)
        if res.returncode != 0:
            return res
        name = Path(str(args[0])).name
        if name == "tck2connectome":
            _emulate_connectome(args)
        elif name == "scil_connectivity_structural_graph_measures":
            m = np.load(args[1])
            Path(args[2]).write_text(json.dumps({"strength": m.sum(axis=1).tolist(), "n_nodes": int(m.shape[0])}))
        return res

    monkeypatch.setattr(subprocess, "run", run)
    fake_exec.which_missing.discard("tcksample")
    return fake_exec


@pytest.fixture
def sub(fake_subject):
    _build(fake_subject)
    return fake_subject


def _matrix(client, method="count", **extra):
    return client.get(f"{BASE}/matrix", params={"atlas": ATLAS, "method": method, **extra})


# ------------------------------------------------------------ /matrix
def test_matrix_count_known_values_symmetric(client, sub, mrtrix):
    r = _matrix(client)
    assert r.status_code == 200, r.text
    d = r.json()
    m = np.array(d["matrix"])
    assert d["shape"] == [4, 4] and m.shape == (4, 4)
    assert np.array_equal(m, COUNT) and np.array_equal(m, m.T)
    assert np.all(np.diag(m) == 0)  # streamline E (2<->2) never counted
    assert d["labels"] == ["LH_Vis", "RH_Vis", "LH_Default", "RH_Default"]
    assert d["scope_indices"] is None and d["hemisphere"] is None
    call = mrtrix.assert_called("tck2connectome")
    assert "-symmetric -zero_diagonal -assignment_radial_search 2" in call.line


def test_matrix_meanlength_known_values(client, sub, mrtrix):
    m = np.array(_matrix(client, "meanlength").json()["matrix"])
    assert np.allclose(m, MEANLEN)
    assert "-scale_length -stat_edge mean" in mrtrix.assert_called("tck2connectome").line


def test_matrix_sift_count_uses_weights(client, sub, mrtrix):
    (sub.root / "processed/tracts/sub-x_streamlineweights.csv").write_text("1\n2\n3\n4\n5\n")
    m = np.array(_matrix(client, "sift_count").json()["matrix"])
    assert m[0, 1] == 1 + 2 and m[0, 2] == 3 and m[2, 3] == 4
    assert "-tck_weights_in" in mrtrix.assert_called("tck2connectome").line


def test_matrix_second_call_served_from_disk_memo(client, sub, mrtrix):
    first = _matrix(client).json()
    assert len(mrtrix.find("tck2connectome")) == 1
    assert _matrix(client).json() == first
    assert len(mrtrix.find("tck2connectome")) == 1


def test_matrix_network_scope_7networks(client, sub, mrtrix):
    d = _matrix(client, network_type="7networks", network_name="Default").json()
    assert d["scope_indices"] == [3, 4]
    assert d["labels"] == ["LH_Default", "RH_Default"]
    assert d["matrix"] == [[0, 1], [1, 0]]


def test_matrix_network_scope_17networks(client, sub, mrtrix):
    d = _matrix(client, network_type="17networks", network_name="VisPeri").json()
    assert d["scope_indices"] == [2] and d["matrix"] == [[0.0]]
    assert d["labels"] == ["RH_Vis"]


def test_matrix_hemisphere_scope(client, sub, mrtrix):
    d = _matrix(client, hemisphere="left").json()
    assert d["scope_indices"] == [1, 3] and d["hemisphere"] == "left"
    assert d["matrix"] == [[0, 1], [1, 0]]  # parcels 1 and 3 share streamline C
    assert _matrix(client, hemisphere="both").json()["scope_indices"] is None


@pytest.mark.parametrize("extra,status,detail", [
    ({"method": "bogus"}, 400, "Unknown method"),
    ({"hemisphere": "up"}, 400, "hemisphere must be left or right"),
    ({"network_type": "9networks", "network_name": "x"}, 400, "network_type must be"),
    ({"network_type": "7networks"}, 400, "network_name is required"),
    ({"network_type": "7networks", "network_name": "Nope"}, 404, "No parcels found for scope"),
    ({"method": "sift_count"}, 400, "sift_weights.txt not found"),
    ({"method": "microstructure"}, 400, "Scalar map FA not found"),
    ({"method": "microstructure", "scalar": "zz"}, 400, "Unknown scalar"),
    ({"atlas": "Ghost"}, 404, "Parcellation not found for atlas Ghost"),
])
def test_matrix_error_paths(client, sub, mrtrix, extra, status, detail):
    params = {"atlas": ATLAS, "method": "count", **extra}
    r = client.get(f"{BASE}/matrix", params=params)
    assert r.status_code == status and detail in r.json()["detail"]


def test_matrix_missing_tractogram_404(client, fake_subject, mrtrix):
    r = _matrix(client)
    assert r.status_code == 404 and "Whole-brain tractogram not found" in r.json()["detail"]


def test_matrix_tck2connectome_failure_500(client, sub, mrtrix):
    mrtrix.script("tck2connectome", returncode=1)
    r = _matrix(client)
    assert r.status_code == 500 and "tck2connectome [count] failed" in r.json()["detail"]


def test_matrix_tool_missing_500(client, sub, fake_exec):
    fake_exec.which_missing.add("tck2connectome")
    r = _matrix(client)
    assert r.status_code == 500 and "tck2connectome" in r.json()["detail"]
    assert fake_exec.calls == []


def test_matrix_missing_params_422(client, sub):
    assert client.get(f"{BASE}/matrix", params={"atlas": ATLAS}).status_code == 422
    assert client.get(f"{BASE}/matrix", params={"method": "count"}).status_code == 422


# ------------------------------------------------------------ /measures
def test_measures_count_and_meanlength(client, sub, mrtrix):
    r = client.get(f"{BASE}/measures", params={"atlas": ATLAS})
    assert r.status_code == 200, r.text
    d = r.json()
    assert d["method"] == "count" and d["length_method"] == "meanlength"
    assert d["labels"] == ["LH_Vis", "RH_Vis", "LH_Default", "RH_Default"]
    assert d["measures"] == {"strength": [3.0, 2.0, 2.0, 1.0], "n_nodes": 4}
    assert d["descriptive"]["nodes"] == 4 and d["descriptive"]["edges"] == 3
    assert d["descriptive"]["density"] == pytest.approx(3 / 6)
    assert d["descriptive"]["total_streamlines"] == 4.0
    cmd = mrtrix.assert_called("scil_connectivity_structural_graph_measures")
    assert "--length_matrix" in cmd.line and "--avg_node_wise" in cmd.line


def test_measures_prefers_sift_when_weights_present(client, sub, mrtrix):
    (sub.root / "processed/tracts/sub-x_streamlineweights.csv").write_text("1\n1\n1\n1\n1\n")
    d = client.get(f"{BASE}/measures", params={"atlas": ATLAS, "avg_node_wise": "false"}).json()
    assert d["method"] == "sift_count"
    assert "--avg_node_wise" not in mrtrix.assert_called("scil_connectivity").line


def test_measures_scoped_too_small_400(client, sub, mrtrix):
    r = client.get(f"{BASE}/measures", params={"atlas": ATLAS, "network_type": "7networks",
                                               "network_name": "Vis"})
    assert r.status_code == 400 and "At least 3 parcels" in r.json()["detail"]


def test_measures_unknown_method_400(client, sub, mrtrix):
    r = client.get(f"{BASE}/measures", params={"atlas": ATLAS, "method": "nope"})
    assert r.status_code == 400 and "Unknown method" in r.json()["detail"]


def test_measures_scilpy_missing_500(client, sub, mrtrix):
    mrtrix.which_missing.add("scil_connectivity_structural_graph_measures")
    r = client.get(f"{BASE}/measures", params={"atlas": ATLAS})
    assert r.status_code == 500 and r.json()["detail"] == "scilpy is not installed"


def test_measures_scilpy_failure_500(client, sub, mrtrix):
    mrtrix.script("scil_connectivity", returncode=2)
    r = client.get(f"{BASE}/measures", params={"atlas": ATLAS})
    assert r.status_code == 500 and "scilpy measures failed" in r.json()["detail"]


def test_measures_second_call_served_from_disk_memo(client, sub, mrtrix):
    first = client.get(f"{BASE}/measures", params={"atlas": ATLAS}).json()
    n = len(mrtrix.find("scil_connectivity"))
    assert n == 1
    assert client.get(f"{BASE}/measures", params={"atlas": ATLAS}).json() == first
    assert len(mrtrix.find("scil_connectivity")) == n


# ------------------------------------------------------------ /atlases
def test_atlases_lists_networks_and_methods(client, sub, mrtrix):
    r = client.get(f"{BASE}/atlases")
    assert r.status_code == 200
    (a,) = r.json()["atlases"]
    assert a["atlas_id"] == ATLAS and a["labels"] == {}
    assert [m["name"] for m in a["methods"]] == ["count", "meanlength"]
    for m in a["methods"]:
        assert m["networks_7"] == ["Default", "Vis"]
        assert m["networks_17"] == ["DefaultA", "DefaultB", "VisCent", "VisPeri"]


def test_atlases_sift_adds_methods(client, sub, mrtrix):
    (sub.root / "processed/tracts/sub-x_streamlineweights.csv").write_text("1\n")
    names = [m["name"] for m in client.get(f"{BASE}/atlases").json()["atlases"][0]["methods"]]
    assert names == ["sift_count", "sift_invnodevol", "count", "meanlength"]


def test_atlases_without_tsv_has_empty_networks(client, fake_subject, mrtrix):
    _build(fake_subject, tsv=None)
    m = client.get(f"{BASE}/atlases").json()["atlases"][0]["methods"][0]
    assert m["networks_7"] == [] and m["networks_17"] == []


def test_atlases_skipped_without_tractogram(client, fake_subject, mrtrix):
    _, dseg = _build(fake_subject)
    (fake_subject.root / TCK_REL).unlink()
    assert client.get(f"{BASE}/atlases").json() == {"atlases": []}


def test_atlases_empty_subject_returns_empty_list(client, data_root):
    assert client.get(f"{BASE}/atlases").json() == {"atlases": []}


# ------------------------------------------------- microstructure scalars
def test_scalars_status_empty_subject(client, data_root):
    d = client.get(f"{BASE}/microstructure-scalars").json()
    assert d["scalars"] == [{"name": n, "label": n.upper(), "exists": False} for n in ("fa", "ad", "rd", "adc")]
    assert d["tensor_exists"] is False and d["can_compute"] is False


def test_scalars_status_reports_existing_scalar(client, fake_subject, fake_exec):
    fake_subject.add_nifti("processed/derivatives/dwi/scalar_fa.nii.gz")
    d = client.get(f"{BASE}/microstructure-scalars").json()
    assert {s["name"]: s["exists"] for s in d["scalars"]} == {"fa": True, "ad": False, "rd": False, "adc": False}


def _preproc_dwi(subj, gradient=True):
    p = subj.add_nifti(f"processed/preprocessing/sub-{SID}_desc-preproc_dwi.nii.gz", shape=(4, 4, 4, 3))
    if gradient:
        (p.parent / f"sub-{SID}_desc-preproc_dwi.b").write_text("0 0 1 0\n")
    return p


def test_scalars_can_compute_requires_tools_dwi_and_gradient(client, fake_subject, fake_exec):
    for t in ("dwi2tensor", "tensor2metric", "tcksample"):
        fake_exec.which_missing.discard(t)
    _preproc_dwi(fake_subject)
    assert client.get(f"{BASE}/microstructure-scalars").json()["can_compute"] is True
    fake_exec.which_missing.add("tcksample")
    assert client.get(f"{BASE}/microstructure-scalars").json()["can_compute"] is False


def test_scalars_can_compute_false_without_gradient_file(client, fake_subject, fake_exec):
    for t in ("dwi2tensor", "tensor2metric", "tcksample"):
        fake_exec.which_missing.discard(t)
    _preproc_dwi(fake_subject, gradient=False)
    assert client.get(f"{BASE}/microstructure-scalars").json()["can_compute"] is False


def test_scalars_create_computes_tensor_then_each_metric(client, fake_subject, fake_exec):
    for t in ("dwi2tensor", "tensor2metric"):
        fake_exec.which_missing.discard(t)
    _preproc_dwi(fake_subject)
    r = client.post(f"{BASE}/microstructure-scalars/create")
    assert r.status_code == 200, r.text
    assert r.json() == {"created": [{"name": n, "label": n.upper(), "status": "created"}
                                    for n in ("fa", "ad", "rd", "adc")], "errors": []}
    assert len(fake_exec.find("dwi2tensor")) == 1
    assert [c.cmd[2] for c in fake_exec.find("tensor2metric")] == ["-fa", "-ad", "-rd", "-adc"]
    assert "-grad" in fake_exec.assert_called("dwi2tensor").line


def test_scalars_create_existing_not_recomputed(client, fake_subject, fake_exec):
    for t in ("dwi2tensor", "tensor2metric"):
        fake_exec.which_missing.discard(t)
    _preproc_dwi(fake_subject)
    d = fake_subject.root / "processed/derivatives/dwi"
    fake_subject.add_nifti("processed/derivatives/dwi/scalar_fa.nii.gz")
    (d / f"sub-{SID}_desc-tensor_scalar.mif.gz").write_bytes(b"x")
    out = client.post(f"{BASE}/microstructure-scalars/create").json()
    assert out["created"][0] == {"name": "fa", "label": "FA", "status": "existed"}
    fake_exec.assert_not_called("dwi2tensor")
    assert len(fake_exec.find("tensor2metric")) == 3


def test_scalars_create_inlier_mask_passed(client, fake_subject, fake_exec):
    for t in ("dwi2tensor", "tensor2metric"):
        fake_exec.which_missing.discard(t)
    _preproc_dwi(fake_subject)
    fake_subject.add_nifti("processed/preprocessing/x_inliermask.nii.gz")
    client.post(f"{BASE}/microstructure-scalars/create")
    assert "-mask" in fake_exec.find("tensor2metric")[0].line


def test_scalars_create_partial_failure_reported(client, fake_subject, fake_exec):
    for t in ("dwi2tensor", "tensor2metric"):
        fake_exec.which_missing.discard(t)
    _preproc_dwi(fake_subject)
    fake_exec.script("-rd", returncode=1)
    out = client.post(f"{BASE}/microstructure-scalars/create").json()
    assert [c["name"] for c in out["created"]] == ["fa", "ad", "adc"]
    assert [e["name"] for e in out["errors"]] == ["rd"]


def test_scalars_create_all_metrics_fail_500(client, fake_subject, fake_exec):
    for t in ("dwi2tensor", "tensor2metric"):
        fake_exec.which_missing.discard(t)
    _preproc_dwi(fake_subject)
    fake_exec.script("tensor2metric", returncode=1)
    r = client.post(f"{BASE}/microstructure-scalars/create")
    assert r.status_code == 500 and "All tensor metrics failed" in r.json()["detail"]


def test_scalars_create_dwi2tensor_failure_500(client, fake_subject, fake_exec):
    for t in ("dwi2tensor", "tensor2metric"):
        fake_exec.which_missing.discard(t)
    _preproc_dwi(fake_subject)
    fake_exec.script("dwi2tensor", returncode=1)
    r = client.post(f"{BASE}/microstructure-scalars/create")
    assert r.status_code == 500 and "dwi2tensor failed" in r.json()["detail"]
    fake_exec.assert_not_called("tensor2metric")


def test_scalars_create_error_paths(client, fake_subject, fake_exec):
    # tools missing
    fake_exec.which_missing.add("tensor2metric")
    r = client.post(f"{BASE}/microstructure-scalars/create")
    assert r.status_code == 500 and "tensor2metric" in r.json()["detail"]
    fake_exec.which_missing.discard("tensor2metric")
    # no preprocessed DWI
    r = client.post(f"{BASE}/microstructure-scalars/create")
    assert r.status_code == 404 and r.json()["detail"] == "Preprocessed DWI not found"
    # no gradient file
    _preproc_dwi(fake_subject, gradient=False)
    r = client.post(f"{BASE}/microstructure-scalars/create")
    assert r.status_code == 404 and "Gradient file" in r.json()["detail"]
    assert fake_exec.calls == []


# ----------------------------------------------- unknown/invalid subjects
@pytest.mark.parametrize("method,path,kw", [
    ("get", "microstructure-scalars", {}),
    ("post", "microstructure-scalars/create", {}),
    ("get", "atlases", {}),
    ("get", "matrix", {"params": {"atlas": ATLAS, "method": "count"}}),
    ("get", "measures", {"params": {"atlas": ATLAS}}),
])
def test_unknown_subject_404_and_no_tool_run(client, data_root, fake_exec, method, path, kw):
    r = getattr(client, method)(f"/api/subjects/ghost/connectivity/{path}", **kw)
    assert r.status_code == 404 and r.json()["detail"] == "Subject not found"
    assert fake_exec.calls == []


@pytest.mark.parametrize("sid", ["%2e%2e", "bad%20id", "..%2Fsubj-002"])
def test_invalid_subject_id_rejected_4xx(client, data_root, fake_exec, sid):
    r = client.get(f"/api/subjects/{sid}/connectivity/atlases")
    assert 400 <= r.status_code < 500
    assert fake_exec.calls == []


def test_matrix_atlas_traversal_cannot_escape_subject(client, sub, mrtrix, tmp_path):
    (tmp_path / "subj-002" / "seg-X_dseg.nii.gz").write_bytes(b"")
    r = _matrix(client, atlas="../subj-002/x")
    assert r.status_code == 400
    mrtrix.assert_not_called("subj-002")


# ------------------------------------------------- cross-subject options
@pytest.fixture
def two_subjects(sub, mrtrix, data_root):
    """subj-001 (full) and subj-002 (full, same geometry, extra weights file)."""
    s2 = SimpleNamespace(root=data_root / "subj-002")
    _build(s2)
    (s2.root / "processed/tracts/sub-x_streamlineweights.csv").write_text("1\n1\n1\n1\n1\n")
    return sub, s2


def test_xs_options_aggregates_atlas_across_subjects(client, two_subjects, mrtrix):
    r = client.get(f"{XS}/options", params={"subjects": "subj-001,subj-002"})
    assert r.status_code == 200
    d = r.json()
    assert d["subjects_requested"] == ["subj-001", "subj-002"] and d["skipped"] == []
    (a,) = d["atlases"]
    assert a["atlas_id"] == ATLAS and a["subjects"] == ["subj-001", "subj-002"] and a["subject_count"] == 2
    assert a["methods"] == ["count", "meanlength", "sift_count", "sift_invnodevol"]
    assert a["networks_7"] == ["Default", "Vis"]
    assert a["networks_17"] == ["DefaultA", "DefaultB", "VisCent", "VisPeri"]


def test_xs_options_unknown_subject_skipped_with_404(client, sub, mrtrix):
    d = client.get(f"{XS}/options", params={"subjects": "subj-001,ghost"}).json()
    assert d["skipped"] == [{"subject_id": "ghost", "reason": "Subject not found", "status": 404}]
    assert d["atlases"][0]["subjects"] == ["subj-001"]


def test_xs_options_default_discovers_all_subjects(client, sub, mrtrix):
    d = client.get(f"{XS}/options").json()
    assert {"subj-001", "subj-002"} <= set(d["subjects_requested"])
    assert d["atlases"][0]["subjects"] == ["subj-001"]  # subj-002 has no atlas
    assert _real(d["skipped"]) == []


def test_xs_options_empty_subjects_empty_lists(client, data_root):
    d = client.get(f"{XS}/options", params={"subjects": "subj-001"}).json()
    assert d["atlases"] == [] and d["skipped"] == []


# ------------------------------------------------- cross-subject measures
def test_xs_measures_aggregates_known_values(client, two_subjects, mrtrix):
    r = client.post(f"{XS}/measures", json={"atlas": ATLAS, "subjects": ["subj-001", "subj-002"],
                                            "method": "count"})
    assert r.status_code == 200, r.text
    d = r.json()
    assert d["n_subjects"] == 2 and d["skipped"] == []
    assert d["method"] == "count" and d["length_method"] == "meanlength"
    assert [s["subject_id"] for s in d["subjects"]] == ["subj-001", "subj-002"]
    mat = d["matrix"]
    assert mat["shape"] == [4, 4] and mat["mean"] == COUNT.tolist()
    assert mat["std"] == np.zeros((4, 4)).tolist()  # identical subjects
    assert d["descriptive_summary"]["nodes"] == {"mean": 4.0, "std": 0.0, "min": 4.0, "max": 4.0, "n": 2}
    assert d["descriptive_summary"]["edges"]["mean"] == 3.0
    assert d["measures_summary"]["n_nodes"]["mean"] == 4.0
    # per-node list is averaged to a scalar: mean([3,2,2,1]) = 2
    assert d["measures_summary"]["strength"]["mean"] == pytest.approx(2.0)
    assert d["measures_summary"]["strength"]["n"] == 2


def test_xs_measures_skips_unknown_subject_and_shape_mismatch(client, two_subjects, mrtrix, data_root):
    s3 = SimpleNamespace(root=data_root / "subj-003")
    # 5-parcel atlas -> different matrix shape
    _build(s3)
    seg = np.repeat(np.arange(1, 6, dtype=np.int16), 2)[:, None, None] * np.ones((10, 4, 4), np.int16)
    nib.save(nib.Nifti1Image(seg, np.eye(4)), str(s3.root / DSEG_REL))
    d = client.post(f"{XS}/measures", json={"atlas": ATLAS, "method": "count",
                                            "subjects": ["subj-001", "ghost", "subj-003"]}).json()
    assert d["n_subjects"] == 1
    by = {s["subject_id"]: s for s in d["skipped"]}
    assert by["ghost"]["status"] == 404
    assert by["subj-003"]["status"] == 400 and "does not match expected" in by["subj-003"]["reason"]


def test_xs_measures_per_subject_failure_recorded(client, two_subjects, mrtrix):
    s1, s2 = two_subjects
    (s2.root / TCK_REL).unlink()
    d = client.post(f"{XS}/measures", json={"atlas": ATLAS, "method": "count",
                                            "subjects": ["subj-001", "subj-002"]}).json()
    assert d["n_subjects"] == 1
    assert d["skipped"][0]["subject_id"] == "subj-002" and d["skipped"][0]["status"] == 404


def test_xs_measures_all_skipped_gives_empty_summary(client, data_root, mrtrix):
    d = client.post(f"{XS}/measures", json={"atlas": ATLAS, "subjects": ["ghost"]}).json()
    assert d["n_subjects"] == 0 and d["matrix"] == {"shape": [0, 0], "mean": [], "std": [], "labels": []}
    assert d["descriptive_summary"] == {} and d["measures_summary"] == {}


def test_xs_measures_default_subjects_use_all(client, sub, mrtrix):
    d = client.post(f"{XS}/measures", json={"atlas": ATLAS, "method": "count"}).json()
    assert d["n_subjects"] == 1 and d["subjects"][0]["subject_id"] == "subj-001"
    assert "subj-002" in d["subjects_requested"]
    assert {s["subject_id"] for s in _real(d["skipped"])} == {"subj-002"}


def test_xs_measures_unknown_method_recorded_as_skip(client, sub, mrtrix):
    d = client.post(f"{XS}/measures", json={"atlas": ATLAS, "method": "nope", "subjects": ["subj-001"]}).json()
    assert d["n_subjects"] == 0
    assert d["skipped"][0]["status"] == 400 and "Unknown method" in d["skipped"][0]["reason"]


def test_xs_measures_invalid_hemisphere_400(client, sub, mrtrix):
    r = client.post(f"{XS}/measures", json={"atlas": ATLAS, "hemisphere": "up", "subjects": ["subj-001"]})
    assert r.status_code == 400 and "hemisphere" in r.json()["detail"]


@pytest.mark.parametrize("body,detail", [
    ({"atlas": ATLAS, "subjects": []}, "No subjects to process"),
    ({"atlas": ATLAS, "subjects": ["  ", ""]}, "No subjects to process"),
    ({"atlas": "  ", "subjects": ["subj-001"]}, "atlas is required"),
])
def test_xs_measures_validation_400(client, sub, mrtrix, body, detail):
    r = client.post(f"{XS}/measures", json=body)
    assert r.status_code == 400 and r.json()["detail"] == detail


@pytest.mark.parametrize("body", [{}, {"atlas": 5}, {"atlas": ATLAS, "subjects": "subj-001"},
                                  {"atlas": ATLAS, "avg_node_wise": "maybe"}])
def test_xs_measures_invalid_body_422(client, sub, body):
    assert client.post(f"{XS}/measures", json=body).status_code == 422


def test_xs_measures_invalid_subject_id_in_body_does_not_crash_or_run(client, sub, fake_exec):
    r = client.post(f"{XS}/measures", json={"atlas": ATLAS, "subjects": ["../subj-002"]})
    # A bad id is a per-subject failure like any other: reported in `skipped`, nothing executed.
    assert r.status_code == 200
    assert r.json()["skipped"] == [{"subject_id": "../subj-002", "reason": "Invalid subject id", "status": 400}]
    assert r.json()["n_subjects"] == 0
    assert fake_exec.calls == []


def test_xs_measures_group_uses_one_method_for_everyone(client, two_subjects, mrtrix):
    s1, s2 = two_subjects  # only subj-002 has SIFT weights
    d = client.post(f"{XS}/measures", json={"atlas": ATLAS, "subjects": ["subj-001", "subj-002"]}).json()
    assert d["method"] == "count" and d["n_subjects"] == 2  # never a SIFT2/raw-count mix
    (s1.root / "processed/tracts/sub-x_streamlineweights.csv").write_text("1\n1\n1\n1\n1\n")
    d = client.post(f"{XS}/measures", json={"atlas": ATLAS, "subjects": ["subj-001", "subj-002"]}).json()
    assert d["method"] == "sift_count" and d["n_subjects"] == 2
