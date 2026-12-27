"""Unit tests for app.services.tck_matrix (lookup, scoping, tck2connectome, scilpy measures)."""
import json
import subprocess
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest
from fastapi import HTTPException

from app.services import tck_matrix as tm

SID = "subj-001"
MAT = np.array([[0, 5, 1, 0], [5, 0, 2, 3], [1, 2, 0, 4], [0, 3, 4, 0]], dtype=float)


@pytest.fixture
def sp(fake_subject):
    return fake_subject.paths


def _touch(sub, rel):
    p = sub.root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.touch()
    return p


# --------------------------------------------------------------- lookups

def test_find_tractogram_priority_and_missing(fake_subject):
    with pytest.raises(HTTPException) as e:
        tm._find_tractogram(fake_subject.paths)
    assert e.value.status_code == 404
    other = _touch(fake_subject, "processed/tracts/x_streamlines.tck")
    assert tm._find_tractogram(fake_subject.paths) == other
    tracks = _touch(fake_subject, "processed/reconstruction/tracks.tck")
    assert tm._find_tractogram(fake_subject.paths) == tracks


def test_find_nodes_mif_patterns_and_dseg_fallback(fake_subject):
    sp = fake_subject.paths
    with pytest.raises(HTTPException) as e:
        tm._find_nodes_mif(sp, "Yeo")
    assert "Yeo" in e.value.detail
    dseg = _touch(fake_subject, "processed/segmentations/sub-x_seg-Yeo_dseg.nii.gz")
    assert tm._find_nodes_mif(sp, "Yeo") == dseg
    nodes = _touch(fake_subject, "processed/connectivity/Yeo_nodes.mif")
    assert tm._find_nodes_mif(sp, "Yeo") == nodes


def test_find_sift_weights(fake_subject):
    assert tm._find_sift_weights(fake_subject.paths) is None
    w = _touch(fake_subject, "processed/reconstruction/a_streamlineweights.csv")
    assert tm._find_sift_weights(fake_subject.paths) == w


def test_canonical_paths_and_find_scalar(fake_subject):
    sp = fake_subject.paths
    assert tm._canonical_scalar_path(sp, "fa").name == "scalar_fa.nii.gz"
    assert tm._canonical_tensor_path(sp).name == f"sub-{SID}_desc-tensor_scalar.mif.gz"
    assert tm._find_scalar_mif(sp, "fa") is None
    broad = _touch(fake_subject, "processed/dwi/sub_FA.mif")
    assert tm._find_scalar_mif(sp, "fa") == broad
    canon = _touch(fake_subject, "processed/derivatives/dwi/scalar_fa.nii.gz")
    assert tm._find_scalar_mif(sp, "fa") == canon


def test_available_tck_methods(fake_subject, fake_exec):
    sp = fake_subject.paths
    assert tm._available_tck_methods(sp, "Yeo") == []
    _touch(fake_subject, "processed/reconstruction/tracks.tck")
    _touch(fake_subject, "processed/connectivity/Yeo_nodes.mif")
    fake_exec.which_missing.add("tcksample")
    assert tm._available_tck_methods(sp, "Yeo") == ["count", "meanlength"]
    _touch(fake_subject, "processed/reconstruction/w_streamlineweights.csv")
    assert tm._available_tck_methods(sp, "Yeo") == ["sift_count", "sift_invnodevol", "count", "meanlength"]
    fake_exec.which_missing.discard("tcksample")
    assert "microstructure" not in tm._available_tck_methods(sp, "Yeo")
    _touch(fake_subject, "processed/derivatives/dwi/scalar_ad.nii.gz")
    assert tm._available_tck_methods(sp, "Yeo")[-1] == "microstructure"


def test_available_methods_microstructure_computable_from_dwi(fake_subject, fake_exec):
    sp = fake_subject.paths
    _touch(fake_subject, "processed/reconstruction/tracks.tck")
    _touch(fake_subject, "processed/connectivity/Yeo_nodes.mif")
    fake_subject.add_nifti(f"processed/preprocessing/sub-{SID}_desc-preproc_dwi.nii.gz")
    assert tm._available_tck_methods(sp, "Yeo")[-1] == "microstructure"


# ---------------------------------------------------------------- labels

def test_normalise_hemisphere():
    assert tm._normalise_hemisphere(None) is None
    assert tm._normalise_hemisphere("") is None
    for v in ("both", "ALL", "none"):
        assert tm._normalise_hemisphere(v) is None
    assert tm._normalise_hemisphere(" LH ") == "left"
    assert tm._normalise_hemisphere("r") == "right"
    with pytest.raises(HTTPException) as e:
        tm._normalise_hemisphere("up")
    assert e.value.status_code == 400


@pytest.mark.parametrize("label,expected", [
    ("LH_Vis_1", "left"), ("ctx-rh-insula", "right"), ("Hippocampus_L", "left"), ("Thal-R", "right"),
    ("LEFT_Amyg", "left"), ("x_hemi-R_y", "right"), ("x_hemi_left", "left"), ("Brainstem", None),
    ("", None), (None, None),
])
def test_infer_label_hemisphere(label, expected):
    assert tm._infer_label_hemisphere(label) == expected


def test_load_atlas_labels_variants(sp):
    root = tm._connectivity_root(sp)
    root.mkdir(parents=True, exist_ok=True)
    assert tm._load_atlas_labels(sp, "A") == []
    assert tm._load_atlas_labels(sp, "A", 2) == ["", ""]
    (root / "atlas_A_region_associations.json").write_text(json.dumps({"1": "one", "2": "two", "10": "ten"}))
    assert tm._load_atlas_labels(sp, "A") == ["one", "two", "ten"]  # numeric ordering
    assert tm._load_atlas_labels(sp, "A", 2) == ["one", "two"]
    assert tm._load_atlas_labels(sp, "A", 5)[-2:] == ["", ""]
    (root / "atlas_A_ids.txt").write_text("2\n1.0\n\n")
    assert tm._load_atlas_labels(sp, "A") == ["two", "one"]
    (root / "atlas_A_ids.txt").write_text("bad\n")
    assert tm._load_atlas_labels(sp, "A") == ["one", "two", "ten"]  # ids unparseable -> falls back
    (root / "atlas_A_region_associations.json").write_text("{not json")
    assert tm._load_atlas_labels(sp, "A") == []


def _tsv(sub, rows, atlas="A"):
    p = sub.root / "processed" / "segmentations" / f"atlas-{atlas}_dseg.tsv"
    p.parent.mkdir(parents=True, exist_ok=True)
    head = "index\tname\tnetwork_label\tnetwork_label_17network\tlabel\n"
    p.write_text(head + "".join("\t".join(r) + "\n" for r in rows))
    return p


ROWS = [
    ["1", "LH_a", "Vis", "VisA", "LH_a"],
    ["2", "RH_a", "Vis", "VisB", "RH_a"],
    ["3", "LH_b", "DMN", "DMNA", "LH_b"],
    ["4", "RH_b", "DMN", "DMNB", "RH_b"],
]


def test_load_atlas_labels_v2_prefers_tsv(fake_subject):
    sp = fake_subject.paths
    _tsv(fake_subject, ROWS)
    assert tm._load_atlas_labels_v2(sp, "A") == ["LH_a", "RH_a", "LH_b", "RH_b"]
    assert tm._load_atlas_labels_v2(sp, "A", 5) == ["LH_a", "RH_a", "LH_b", "RH_b", "5"]
    assert tm._load_atlas_labels_v2(sp, "B", 2) == ["", ""]  # no tsv -> json/ids fallback


def test_atlas_tsv_rows_and_unreadable(fake_subject, monkeypatch):
    sp = fake_subject.paths
    assert tm._atlas_tsv_rows(sp, "A") == []
    _tsv(fake_subject, ROWS)
    assert len(tm._atlas_tsv_rows(sp, "A")) == 4
    monkeypatch.setattr("builtins.open", lambda *a, **k: (_ for _ in ()).throw(OSError))
    assert tm._atlas_tsv_rows(sp, "A") == []


# ------------------------------------------------------- scoped indices

def test_scoped_indices_none_without_filters(sp):
    assert tm._scoped_matrix_indices(sp, "A", 4) is None
    assert tm._scoped_matrix_indices(sp, "A", 4, hemisphere="both") is None


def test_scoped_indices_validation(fake_subject):
    sp = fake_subject.paths
    with pytest.raises(HTTPException) as e:
        tm._scoped_matrix_indices(sp, "A", 4, "bogus", "x")
    assert e.value.status_code == 400
    with pytest.raises(HTTPException) as e:
        tm._scoped_matrix_indices(sp, "A", 4, "7networks", None)
    assert "network_name" in e.value.detail
    with pytest.raises(HTTPException) as e:
        tm._scoped_matrix_indices(sp, "A", 4, "7networks", "Vis")
    assert e.value.status_code == 404 and "TSV" in e.value.detail


def test_scoped_indices_with_tsv(fake_subject):
    sp = fake_subject.paths
    _tsv(fake_subject, ROWS + [["bad", "x", "Vis", "", ""], ["9", "far", "Vis", "", ""]])
    assert tm._scoped_matrix_indices(sp, "A", 4, "7networks", "Vis") == [0, 1]
    assert tm._scoped_matrix_indices(sp, "A", 4, "17networks", "DMNB") == [3]
    assert tm._scoped_matrix_indices(sp, "A", 4, "7networks", "DMN", "left") == [2]
    assert tm._scoped_matrix_indices(sp, "A", 4, hemisphere="rh") == [1, 3]
    with pytest.raises(HTTPException) as e:
        tm._scoped_matrix_indices(sp, "A", 4, "7networks", "Nope")
    assert "7networks/Nope" in e.value.detail


def test_scoped_indices_hemisphere_without_tsv_uses_labels(sp):
    root = tm._connectivity_root(sp)
    root.mkdir(parents=True, exist_ok=True)
    (root / "atlas_A_region_associations.json").write_text(json.dumps({"1": "LH_a", "2": "RH_a", "3": "LH_b"}))
    assert tm._scoped_matrix_indices(sp, "A", 3, hemisphere="left") == [0, 2]
    with pytest.raises(HTTPException) as e:
        tm._scoped_matrix_indices(sp, "A", 3, hemisphere="right") and None
        tm._scoped_matrix_indices(sp, "Z", 3, hemisphere="left")
    assert e.value.status_code == 404


# ---------------------------------------------------- matrix csv loading

def _save_matrix(sp, atlas="A", method="count", mat=MAT):
    base = tm._connectivity_root(sp) / atlas / method
    base.mkdir(parents=True, exist_ok=True)
    np.savetxt(base / "matrix.csv", mat, delimiter=",")
    return base


def test_load_tck_matrix_scoped_payload(fake_subject):
    sp = fake_subject.paths
    _tsv(fake_subject, ROWS)
    csv = tmp = fake_subject.root / "m.csv"
    np.savetxt(csv, MAT, delimiter=",")
    out = tm._load_tck_matrix_scoped(sp, csv, "A", "count", "7networks", "DMN", "left")
    assert out["shape"] == [1, 1] and out["scope_indices"] == [3] and out["hemisphere"] == "left"
    assert out["labels"] == ["LH_b"]
    full = tm._load_tck_matrix_scoped(sp, tmp, "A", "count", None, None, None)
    assert full["scope_indices"] is None and full["shape"] == [4, 4] and len(full["labels"]) == 4


# --------------------------------------------------------- descriptive

def test_connectivity_descriptive():
    d = tm._connectivity_descriptive(MAT)
    assert d["nodes"] == 4 and d["edges"] == 5 and d["density"] == pytest.approx(5 / 6)
    assert d["total_streamlines"] == MAT.sum() / 2
    assert d["max_strength"] == 10 and d["min_strength"] == 6
    one = tm._connectivity_descriptive(np.array([5.0]))
    assert one["nodes"] == 1 and one["density"] == 0.0 and one["edges"] == 0


# ------------------------------------------------------ compute matrix

@pytest.fixture
def conn(fake_subject, fake_exec):
    for t in ("tck2connectome", "tcksample"):
        fake_exec.which_missing.discard(t)
    tck = _touch(fake_subject, "processed/reconstruction/tracks.tck")
    nodes = _touch(fake_subject, "processed/connectivity/A_nodes.mif")
    return fake_subject, fake_exec, tck, nodes


def _runner(monkeypatch, record, tcksample_rc=0, conn_rc=0):
    def run(argv, **kw):
        record.append([str(a) for a in argv])
        if argv[0] == "tcksample":
            return SimpleNamespace(returncode=tcksample_rc, stderr="tcksample err", stdout="")
        if argv[0] == "tck2connectome":
            if conn_rc == 0:
                out = Path(argv[argv.index("-force") - 1])
                np.savetxt(out, MAT + np.eye(4) * 7, delimiter=",")  # diagonal must be zeroed
            return SimpleNamespace(returncode=conn_rc, stderr="conn err", stdout="")
        return SimpleNamespace(returncode=0, stderr="", stdout="")
    monkeypatch.setattr(tm.subprocess, "run", run)


def test_compute_requires_tool_and_valid_args(conn):
    sub, ex, _, _ = conn
    sp = sub.paths
    with pytest.raises(HTTPException) as e:
        tm._compute_tck_matrix(sp, "A", "nope")
    assert e.value.status_code == 400
    with pytest.raises(HTTPException) as e:
        tm._compute_tck_matrix(sp, "A", "microstructure", scalar="zz")
    assert "Unknown scalar" in e.value.detail
    ex.which_missing.add("tck2connectome")
    with pytest.raises(HTTPException) as e:
        tm._compute_tck_matrix(sp, "A", "count")
    assert e.value.status_code == 500


def test_compute_missing_inputs(conn):
    sub, ex, _, _ = conn
    sp = sub.paths
    with pytest.raises(HTTPException) as e:
        tm._compute_tck_matrix(sp, "A", "sift_count")
    assert "sift_weights" in e.value.detail
    with pytest.raises(HTTPException) as e:
        tm._compute_tck_matrix(sp, "A", "microstructure")
    assert "Scalar map FA not found" in e.value.detail
    _touch(sub, "processed/derivatives/dwi/scalar_fa.nii.gz")
    ex.which_missing.add("tcksample")
    with pytest.raises(HTTPException) as e:
        tm._compute_tck_matrix(sp, "A", "microstructure")
    assert "tcksample" in e.value.detail
    with pytest.raises(HTTPException) as e:
        tm._compute_tck_matrix(sp, "Q", "count")  # atlas without parcellation
    assert e.value.status_code == 404


@pytest.mark.parametrize("method,flags", [
    ("count", []),
    ("meanlength", ["-scale_length", "-stat_edge", "mean"]),
    ("sift_count", ["-tck_weights_in"]),
    ("sift_invnodevol", ["-tck_weights_in", "-scale_invnodevol"]),
])
def test_compute_argv_and_caching(conn, monkeypatch, method, flags):
    sub, ex, tck, nodes = conn
    w = _touch(sub, "processed/reconstruction/w_streamlineweights.csv")
    rec = []
    _runner(monkeypatch, rec)
    csv = tm._compute_tck_matrix(sub.paths, "A", method)
    argv = rec[0]
    assert argv[:5] == ["tck2connectome", "-symmetric", "-zero_diagonal", "-assignment_radial_search", "2"]
    for f in flags:
        assert f in argv
    if "-tck_weights_in" in argv:
        assert argv[argv.index("-tck_weights_in") + 1] == str(w)
    assert argv[-4] == str(tck) and argv[-3] == str(nodes) and argv[-1] == "-force"
    assert csv.parent == sub.paths.processed / "cache" / "tck_connectivity" / "A"
    assert np.loadtxt(csv, delimiter=",").diagonal().sum() == 0
    rec.clear()
    assert tm._compute_tck_matrix(sub.paths, "A", method) == csv and rec == []  # cache hit


def test_compute_cache_invalidated_by_input_mtime(conn, monkeypatch):
    sub, _, tck, _ = conn
    rec = []
    _runner(monkeypatch, rec)
    first = tm._compute_tck_matrix(sub.paths, "A", "count")
    import os
    os.utime(tck, (1_000_000, 1_000_000))
    second = tm._compute_tck_matrix(sub.paths, "A", "count")
    assert first != second and len(rec) == 2


def test_compute_recomputes_a_truncated_cache(conn, monkeypatch):
    # A cache cut off mid-row (interrupted or racing write) is recomputed, never served.
    sub, _, _, _ = conn
    rec = []
    _runner(monkeypatch, rec)
    cached = tm._compute_tck_matrix(sub.paths, "A", "count")
    cached.write_text("0,1,2,3\n1,0,2\n")
    again = tm._compute_tck_matrix(sub.paths, "A", "count")
    assert again == cached and len(rec) == 2
    assert np.loadtxt(again, delimiter=",").shape == (4, 4)
    assert not list(again.parent.glob("*.part"))


def test_compute_tck_override(conn, monkeypatch, tmp_path):
    sub, _, _, _ = conn
    other = tmp_path / "resected.tck"
    other.touch()
    rec = []
    _runner(monkeypatch, rec)
    tm._compute_tck_matrix(sub.paths, "A", "count", tck_override=other)
    assert rec[0][-4] == str(other)


def test_compute_microstructure_pipeline(conn, monkeypatch):
    sub, _, tck, _ = conn
    scalar = _touch(sub, "processed/derivatives/dwi/scalar_ad.nii.gz")
    rec = []
    _runner(monkeypatch, rec)
    csv = tm._compute_tck_matrix(sub.paths, "A", "microstructure", scalar="ad")
    assert rec[0][:4] == ["tcksample", str(tck), str(scalar), rec[0][3]]
    assert "-stat_tck" in rec[0]
    assert "-scale_file" in rec[1] and csv.name.startswith("microstructure_ad_")


def test_compute_tool_failures(conn, monkeypatch):
    sub, _, _, _ = conn
    _touch(sub, "processed/derivatives/dwi/scalar_fa.nii.gz")
    _runner(monkeypatch, [], conn_rc=1)
    with pytest.raises(HTTPException) as e:
        tm._compute_tck_matrix(sub.paths, "A", "count")
    assert "tck2connectome [count] failed: conn err" in e.value.detail
    _runner(monkeypatch, [], tcksample_rc=1)
    with pytest.raises(HTTPException) as e:
        tm._compute_tck_matrix(sub.paths, "A", "microstructure")
    assert "tcksample failed" in e.value.detail


def test_compute_single_value_output(conn, monkeypatch):
    sub, _, _, _ = conn

    def run(argv, **kw):
        Path(argv[argv.index("-force") - 1]).write_text("3\n")
        return SimpleNamespace(returncode=0, stderr="")
    monkeypatch.setattr(tm.subprocess, "run", run)
    csv = tm._compute_tck_matrix(sub.paths, "A", "count")
    assert np.loadtxt(csv, delimiter=",").item() == 0


# -------------------------------------------------------- scilpy measures

def test_scilpy_python(monkeypatch, tmp_path):
    monkeypatch.setattr(tm, "TOOL_PATHS", SimpleNamespace(installed_environment=lambda n: None))
    assert tm._scilpy_python() is None
    (tmp_path / "bin").mkdir()
    monkeypatch.setattr(tm, "TOOL_PATHS", SimpleNamespace(installed_environment=lambda n: tmp_path))
    assert tm._scilpy_python() is None
    (tmp_path / "bin" / "python").touch()
    assert tm._scilpy_python() == tmp_path / "bin" / "python"


def test_scilpy_measures_min_parcels(sp):
    with pytest.raises(HTTPException) as e:
        tm._run_scilpy_structural_measures(np.zeros((2, 2)), sp=sp)
    assert e.value.status_code == 400


def test_scilpy_measures_not_installed(sp, fake_exec, monkeypatch):
    monkeypatch.setattr(tm, "_scilpy_python", lambda: None)
    fake_exec.which_missing.add("scil_connectivity_structural_graph_measures")
    with pytest.raises(HTTPException) as e:
        tm._run_scilpy_structural_measures(MAT, sp=sp)
    assert "scilpy is not installed" in e.value.detail


def _scilpy_run(monkeypatch, record, payload=None, rc=0, exc=None):
    def run(argv, **kw):
        record.append([str(a) for a in argv])
        if exc:
            raise exc
        if payload is not None:
            Path(argv[2 if "-m" not in argv else argv.index("-f") - 1]).write_text(payload)
        return SimpleNamespace(returncode=rc, stderr="serr", stdout="sout")
    monkeypatch.setattr(tm.subprocess, "run", run)


def test_scilpy_measures_cli_argv_and_cache(sp, fake_exec, monkeypatch):
    monkeypatch.setattr(tm, "_scilpy_python", lambda: None)
    fake_exec.which_missing.discard("scil_connectivity_structural_graph_measures")
    rec = []
    _scilpy_run(monkeypatch, rec, payload='{"density": 0.5}')
    out = tm._run_scilpy_structural_measures(MAT, MAT * 2, avg_node_wise=True, sp=sp)
    assert out == {"density": 0.5}
    cmd = rec[0]
    assert cmd[0] == "scil_connectivity_structural_graph_measures"
    assert "--length_matrix" in cmd and "--avg_node_wise" in cmd
    rec.clear()
    assert tm._run_scilpy_structural_measures(MAT, MAT * 2, avg_node_wise=True, sp=sp) == {"density": 0.5}
    assert rec == []  # served from cache
    tm._run_scilpy_structural_measures(MAT, None, avg_node_wise=False, sp=sp)
    assert "--length_matrix" not in rec[0] and "--avg_node_wise" not in rec[0]


def test_scilpy_measures_uses_env_python_and_corrupt_cache(sp, monkeypatch, tmp_path):
    py = tmp_path / "python"
    monkeypatch.setattr(tm, "_scilpy_python", lambda: py)
    rec = []
    _scilpy_run(monkeypatch, rec, payload='{"ok": 1}')
    assert tm._run_scilpy_structural_measures(MAT, sp=sp) == {"ok": 1}
    assert rec[0][:3] == [str(py), "-m", "scilpy.cli.scil_connectivity_structural_graph_measures"]
    for f in (sp.processed / "cache" / "connectivity").glob("*.json"):
        f.write_text("{corrupt")
    rec.clear()
    assert tm._run_scilpy_structural_measures(MAT, sp=sp) == {"ok": 1}
    assert len(rec) == 1  # recomputed


def test_scilpy_measures_error_paths(sp, monkeypatch, tmp_path):
    monkeypatch.setattr(tm, "_scilpy_python", lambda: tmp_path / "python")
    _scilpy_run(monkeypatch, [], exc=subprocess.TimeoutExpired("x", 1))
    with pytest.raises(HTTPException) as e:
        tm._run_scilpy_structural_measures(MAT, sp=sp)
    assert e.value.status_code == 504
    _scilpy_run(monkeypatch, [], rc=1)
    with pytest.raises(HTTPException) as e:
        tm._run_scilpy_structural_measures(MAT, sp=sp)
    assert e.value.status_code == 500 and "serr" in e.value.detail
    _scilpy_run(monkeypatch, [], payload="not json")
    with pytest.raises(HTTPException) as e:
        tm._run_scilpy_structural_measures(MAT, sp=sp)
    assert "Could not parse" in e.value.detail


# ------------------------------------------------ atlas id validation / tsv lookup

@pytest.mark.parametrize("atlas", ["../../x", "/tmp/pwn", "a/b", "", "a b", "x*"])
def test_atlas_id_allowlist(sp, atlas):
    with pytest.raises(HTTPException) as e:
        tm.validate_atlas_id(atlas)
    assert e.value.status_code == 400
    with pytest.raises(HTTPException):
        tm._compute_tck_matrix(sp, atlas, "count")
    assert not (sp.processed / "cache").exists()


def test_atlas_tsv_rows_searches_main_folder(fake_subject, sp):
    p = fake_subject.root / "derivatives" / "atlas-Tiny_dseg.tsv"
    p.parent.mkdir(parents=True)
    p.write_text("index\tlabel\n1\tA\n")
    assert tm._atlas_tsv_rows(sp, "Tiny") == [{"index": "1", "label": "A"}]


def test_compute_cached_only_never_runs_and_reads_cache(conn, monkeypatch):
    sub, _, _, _ = conn
    rec = []
    _runner(monkeypatch, rec)
    assert tm._compute_tck_matrix(sub.paths, "A", "count", cached_only=True) is None
    assert rec == [] and not (sub.paths.processed / "cache" / "tck_connectivity" / "A").exists()
    csv = tm._compute_tck_matrix(sub.paths, "A", "count")
    rec.clear()
    assert tm._compute_tck_matrix(sub.paths, "A", "count", cached_only=True) == csv and rec == []
    csv.write_text("0,1,2,3\n1,0,2\n")  # truncated cache is not served
    assert tm._compute_tck_matrix(sub.paths, "A", "count", cached_only=True) is None and rec == []
