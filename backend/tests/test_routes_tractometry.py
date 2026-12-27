"""HTTP-level tests for app/routes/tractometry.py (MRtrix / scilpy faked).

Cache files are named ``<stem>_<hash of subject-relative tract path>_<metric>_n<N>.json``;
``_memo`` finds them without hard-coding the hash.
"""
import json
import subprocess
from pathlib import Path

import nibabel as nib
import numpy as np
import pytest
from nibabel.streamlines import Tractogram

SID = "subj-001"

def _memo(root, stem, rest):
    found = sorted((Path(root) / 'processed/tractometry').glob(f'{stem}_*_{rest}.json'))
    return found[0] if found else Path(root) / 'processed/tractometry/missing.json'


BASE = f"/api/subjects/{SID}"
TRACT = "processed/tracts/line.tck"


# NOTE: DATA_ROOT is tmp_path, which also holds the fixture-created "resources"
# and "library" dirs; list_subjects() treats them as (empty) subjects, so
# auto-discovery results contain them as extra skipped entries.
def _real(skipped):
    return [s for s in skipped if s["subject_id"].startswith("subj-")]


# ---------------------------------------------------------------- builders
def _write_tck(root, rel, lines):
    path = Path(root) / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    nib.streamlines.save(Tractogram([np.asarray(l, dtype=np.float32) for l in lines],
                                    affine_to_rasmm=np.eye(4)), str(path))
    return path


def _hline(y, z=0.0, x0=0.0, x1=9.0, n=10):
    return [[x, y, z] for x in np.linspace(x0, x1, n)]


def _write_scalar(root, rel="processed/reconstruction/scalar_fa.nii.gz", offset=0.0):
    """value(i, j, k) = i + 10*j + offset on a 10x4x4 grid."""
    i, j, _ = np.meshgrid(np.arange(10), np.arange(4), np.arange(4), indexing="ij")
    arr = (i + 10 * j + offset).astype(np.float32)
    path = Path(root) / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    nib.save(nib.Nifti1Image(arr, np.eye(4)), str(path))
    return path


def _write_mask(root, rel, voxels, shape=(10, 4, 4)):
    a = np.zeros(shape, dtype=np.uint8)
    for v in voxels:
        a[v] = 1
    path = Path(root) / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    nib.save(nib.Nifti1Image(a, np.eye(4)), str(path))
    return path


def _sample_tck(tck, scalar, n_points, out_txt):
    """Emulate tcksample: nearest-voxel scalar at n_points along each streamline."""
    img = nib.load(scalar)
    data = np.asarray(img.dataobj)
    rows = []
    for s in nib.streamlines.load(tck).streamlines:
        s = np.asarray(s)
        seg = np.r_[0, np.cumsum(np.linalg.norm(np.diff(s, axis=0), axis=1))]
        t = np.linspace(0, seg[-1], n_points)
        pts = np.stack([np.interp(t, seg, s[:, d]) for d in range(3)], axis=1)
        idx = np.rint(pts).astype(int)
        rows.append([float(data[tuple(v)]) for v in idx])
    Path(out_txt).write_text("# header\n" + "\n".join(" ".join(map(str, r)) for r in rows) + "\n")


@pytest.fixture
def mrtrix(fake_exec, monkeypatch):
    """fake_exec plus tckresample/tcksample emulation (real values from real data)."""
    fake_exec.which_missing.discard("tckresample")
    fake_exec.which_missing.discard("tcksample")
    base_run = subprocess.run
    state = {"n_points": None}

    def run(args, *a, **kw):
        res = base_run(args, *a, **kw)  # records + honours scripted returncode
        if res.returncode != 0:
            return res
        name = Path(args[0]).name
        if name == "tckresample":
            state["n_points"] = int(args[args.index("-num_points") + 1])
            Path(args[-1]).write_bytes(Path(args[-2]).read_bytes())
        elif name == "tcksample":
            _sample_tck(args[-3], args[-2], state["n_points"], args[-1])
        return res

    monkeypatch.setattr(subprocess, "run", run)
    return fake_exec


# ---------------------------------------------------------------- /tractometry
def test_tractometry_profile_matches_known_values(client, fake_subject, mrtrix):
    _write_tck(fake_subject.root, TRACT, [_hline(0), _hline(2)])
    _write_scalar(fake_subject.root)
    r = client.get(f"{BASE}/tractometry", params={"tract": TRACT, "metric": "fa", "n_points": 10})
    assert r.status_code == 200, r.text
    d = r.json()
    # streamline A samples i, B samples i+20 -> mean i+10, sample std 20/sqrt(2)
    assert d["mean"] == pytest.approx([i + 10 for i in range(10)])
    assert d["std"] == pytest.approx([20 / np.sqrt(2)] * 10)
    assert (d["n_streamlines"], d["n_points"], d["metric"]) == (2, 10, "fa")
    assert d["tract_basename"] == "line"
    assert d["scalar_path"] == "processed/reconstruction/scalar_fa.nii.gz"
    cmd = mrtrix.assert_called("tckresample")
    assert "-num_points 10" in cmd.line
    mrtrix.assert_called("tcksample")


def test_tractometry_single_streamline_has_zero_std(client, fake_subject, mrtrix):
    _write_tck(fake_subject.root, TRACT, [_hline(1)])
    _write_scalar(fake_subject.root)
    d = client.get(f"{BASE}/tractometry", params={"tract": TRACT, "n_points": 10}).json()
    assert d["mean"] == pytest.approx([i + 10 for i in range(10)])
    assert d["std"] == [0.0] * 10


def test_tractometry_md_uses_adc_scalar(client, fake_subject, mrtrix):
    _write_tck(fake_subject.root, TRACT, [_hline(0)])
    _write_scalar(fake_subject.root, "processed/reconstruction/scalar_adc.nii.gz", offset=100)
    r = client.get(f"{BASE}/tractometry", params={"tract": TRACT, "metric": "MD", "n_points": 10})
    assert r.status_code == 200
    assert r.json()["metric"] == "md"
    assert r.json()["mean"][0] == pytest.approx(100.0)
    assert r.json()["scalar_path"].endswith("scalar_adc.nii.gz")


def test_tractometry_second_call_served_from_disk_memo(client, fake_subject, mrtrix):
    _write_tck(fake_subject.root, TRACT, [_hline(0)])
    _write_scalar(fake_subject.root)
    params = {"tract": TRACT, "n_points": 10}
    first = client.get(f"{BASE}/tractometry", params=params).json()
    n_calls = len(mrtrix.calls)
    assert n_calls == 2
    second = client.get(f"{BASE}/tractometry", params=params).json()
    assert second == first and len(mrtrix.calls) == n_calls
    memo = _memo(fake_subject.root, "line", "fa_n10")
    assert json.loads(memo.read_text())["mean"] == first["mean"]


def test_tractometry_changed_tract_mtime_recomputes(client, fake_subject, mrtrix):
    tck = _write_tck(fake_subject.root, TRACT, [_hline(0)])
    _write_scalar(fake_subject.root)
    params = {"tract": TRACT, "n_points": 10}
    client.get(f"{BASE}/tractometry", params=params)
    import os
    st = tck.stat()
    os.utime(tck, (st.st_atime, st.st_mtime + 100))
    client.get(f"{BASE}/tractometry", params=params)
    assert len(mrtrix.find("tckresample")) == 2


def test_tractometry_corrupt_memo_recomputes(client, fake_subject, mrtrix):
    _write_tck(fake_subject.root, TRACT, [_hline(0)])
    _write_scalar(fake_subject.root)
    from app.routes.tractometry import _cache_key_name
    base, h = _cache_key_name(str(fake_subject.root / TRACT), str(fake_subject.root))
    memo = fake_subject.root / "processed/tractometry" / f"{base}_{h}_fa_n10.json"
    memo.parent.mkdir(parents=True)
    memo.write_text("{not json")
    r = client.get(f"{BASE}/tractometry", params={"tract": TRACT, "n_points": 10})
    assert r.status_code == 200 and len(mrtrix.find("tckresample")) == 1
    assert json.loads(memo.read_text())["n_streamlines"] == 1  # rewritten


@pytest.mark.parametrize("params,detail", [
    ({"metric": "xx"}, "Unsupported metric"),
    ({"n_points": 9}, "n_points must be in"),
    ({"n_points": 501}, "n_points must be in"),
])
def test_tractometry_param_validation_400(client, fake_subject, mrtrix, params, detail):
    r = client.get(f"{BASE}/tractometry", params={"tract": TRACT, **params})
    assert r.status_code == 400 and detail in r.json()["detail"]
    assert mrtrix.calls == []


def test_tractometry_missing_tract_param_422(client, fake_subject):
    assert client.get(f"{BASE}/tractometry").status_code == 422
    assert client.get(f"{BASE}/tractometry", params={"tract": TRACT, "n_points": "abc"}).status_code == 422


def test_tractometry_unknown_subject_404(client, data_root):
    r = client.get("/api/subjects/ghost/tractometry", params={"tract": TRACT})
    assert r.status_code == 404 and r.json()["detail"] == "Subject not found"


def test_tractometry_invalid_subject_id_400(client, data_root):
    assert client.get("/api/subjects/%2e%2e/tractometry", params={"tract": TRACT}).status_code == 400


@pytest.mark.parametrize("tract", ["../subj-002/x.tck", "/etc/passwd.tck", "processed/../../x.tck"])
def test_tractometry_path_traversal_rejected(client, fake_subject, mrtrix, tract):
    r = client.get(f"{BASE}/tractometry", params={"tract": tract})
    assert r.status_code == 400 and r.json()["detail"] == "Invalid tract path"
    assert mrtrix.calls == []


def test_tractometry_non_tck_400_and_missing_file_404(client, fake_subject, mrtrix):
    r = client.get(f"{BASE}/tractometry", params={"tract": "processed/tracts/a.trk"})
    assert r.status_code == 400 and "Only .tck" in r.json()["detail"]
    r = client.get(f"{BASE}/tractometry", params={"tract": TRACT})
    assert r.status_code == 404 and r.json()["detail"] == "Tract file not found"


def test_tractometry_missing_scalar_404(client, fake_subject, mrtrix):
    _write_tck(fake_subject.root, TRACT, [_hline(0)])
    r = client.get(f"{BASE}/tractometry", params={"tract": TRACT, "metric": "rd"})
    assert r.status_code == 404 and "Scalar RD map not found" in r.json()["detail"]
    assert mrtrix.calls == []


def test_tractometry_mrtrix_missing_500(client, fake_subject, fake_exec):
    _write_tck(fake_subject.root, TRACT, [_hline(0)])
    _write_scalar(fake_subject.root)
    fake_exec.which_missing.add("tcksample")
    r = client.get(f"{BASE}/tractometry", params={"tract": TRACT})
    assert r.status_code == 500 and "MRtrix3" in r.json()["detail"]
    assert fake_exec.calls == []


def test_tractometry_mrtrix_failure_500(client, fake_subject, mrtrix):
    _write_tck(fake_subject.root, TRACT, [_hline(0)])
    _write_scalar(fake_subject.root)
    mrtrix.script("tckresample", returncode=1, stdout="boom")
    r = client.get(f"{BASE}/tractometry", params={"tract": TRACT})
    assert r.status_code == 500 and "MRtrix command failed" in r.json()["detail"]
    mrtrix.assert_not_called("tcksample")
    assert not _memo(fake_subject.root, "line", "fa_n100").exists()


def test_tractometry_no_valid_samples_500(client, fake_exec, fake_subject, monkeypatch):
    _write_tck(fake_subject.root, TRACT, [_hline(0)])
    _write_scalar(fake_subject.root)
    fake_exec.which_missing.difference_update({"tckresample", "tcksample"})
    base = subprocess.run

    def run(args, *a, **kw):
        res = base(args, *a, **kw)
        if Path(args[0]).name == "tckresample":
            Path(args[-1]).write_bytes(Path(args[-2]).read_bytes())
        if Path(args[0]).name == "tcksample":
            Path(args[-1]).write_text("# only a comment\nnot numbers\n1 2 3\n")  # wrong width
        return res

    monkeypatch.setattr(subprocess, "run", run)
    r = client.get(f"{BASE}/tractometry", params={"tract": TRACT, "n_points": 10})
    assert r.status_code == 500 and "no valid samples" in r.json()["detail"]


# ------------------------------------------------------ /tract-lesion-distance
def _lesion_setup(subj, voxels, name="tumorcore"):
    _write_tck(subj.root, TRACT, [_hline(0)])  # x = 0..9 at y=z=0
    return _write_mask(subj.root, f"processed/segmentations/sub-x_{name}_mask.nii.gz", voxels)


def test_lesion_distance_known_geometry(client, fake_subject):
    _lesion_setup(fake_subject, [(5, 3, 0), (5, 3, 4 - 1)])
    r = client.get(f"{BASE}/tract-lesion-distance", params={"tract": TRACT})
    assert r.status_code == 200, r.text
    d = r.json()
    # nearest tract point to voxel (5,3,0) is (5,0,0): 3 mm; to (5,3,3) is sqrt(18)
    assert d["min_distance_mm"] == pytest.approx(3.0)
    tc = d["distances"]["tumorcore"]
    assert tc["min_distance_mm"] == pytest.approx(3.0)
    assert tc["mean_lesion_voxel_distance_mm"] == pytest.approx((3 + np.sqrt(18)) / 2, rel=1e-5)
    assert tc["lesion_voxels"] == 2 and tc["intersects"] is False
    assert d["intersects"] is False and d["tract_points"] == 10
    assert tc["lesion_mask"].endswith("_tumorcore_mask.nii.gz")


def test_lesion_distance_intersecting_voxel(client, fake_subject):
    _lesion_setup(fake_subject, [(4, 0, 0)])
    d = client.get(f"{BASE}/tract-lesion-distance", params={"tract": TRACT}).json()
    assert d["min_distance_mm"] == pytest.approx(0.0)
    assert d["intersects"] is True and d["distances"]["tumorcore"]["intersects"] is True


def test_lesion_distance_resolves_bare_basename(client, fake_subject):
    _lesion_setup(fake_subject, [(5, 3, 0)])
    d = client.get(f"{BASE}/tract-lesion-distance", params={"tract": "line"}).json()
    assert d["tract"] == TRACT and d["min_distance_mm"] == pytest.approx(3.0)


def test_lesion_distance_multiple_labels_min_across_labels(client, fake_subject):
    _lesion_setup(fake_subject, [(5, 3, 0)])
    _write_mask(fake_subject.root, "processed/segmentations/edema.nii.gz", [(5, 1, 0)])
    d = client.get(f"{BASE}/tract-lesion-distance", params={"tract": TRACT}).json()
    assert d["distances"]["edema"]["min_distance_mm"] == pytest.approx(1.0)
    assert d["distances"]["tumorcore"]["min_distance_mm"] == pytest.approx(3.0)
    assert d["min_distance_mm"] == pytest.approx(1.0)
    assert "necrosis" not in d["distances"]


def test_lesion_distance_generic_lesion_fallback_prefers_processed(client, fake_subject):
    _write_tck(fake_subject.root, TRACT, [_hline(0)])
    _write_mask(fake_subject.root, f"sub-{SID}/anat/lesion.nii.gz", [(5, 0, 0)])
    _write_mask(fake_subject.root, "processed/lesion_mask.nii.gz", [(5, 2, 0)])
    d = client.get(f"{BASE}/tract-lesion-distance", params={"tract": TRACT}).json()
    assert list(d["distances"]) == ["lesion"]
    assert d["distances"]["lesion"]["lesion_mask"] == "processed/lesion_mask.nii.gz"
    assert d["min_distance_mm"] == pytest.approx(2.0)


def test_lesion_distance_empty_mask_gives_null(client, fake_subject):
    _lesion_setup(fake_subject, [])
    r = client.get(f"{BASE}/tract-lesion-distance", params={"tract": TRACT})
    assert r.status_code == 200
    d = r.json()
    assert d["distances"] == {"tumorcore": None}
    assert d["min_distance_mm"] is None and d["intersects"] is False


def test_lesion_distance_second_call_uses_disk_memo(client, fake_subject, monkeypatch):
    _lesion_setup(fake_subject, [(5, 3, 0)])
    first = client.get(f"{BASE}/tract-lesion-distance", params={"tract": TRACT}).json()
    memo = fake_subject.root / "processed/tractometry/lesion_distances.json"
    payload = json.loads(memo.read_text())
    assert payload["tracts"][TRACT]["min_distance_mm"] == pytest.approx(3.0)
    # poison the stored value: a hit must return the stored dict verbatim
    payload["tracts"][TRACT]["min_distance_mm"] = 123.0
    memo.write_text(json.dumps(payload))
    second = client.get(f"{BASE}/tract-lesion-distance", params={"tract": TRACT}).json()
    assert second["min_distance_mm"] == 123.0 and first["min_distance_mm"] == pytest.approx(3.0)


def test_lesion_distance_recomputes_when_lesion_changes(client, fake_subject):
    mask = _lesion_setup(fake_subject, [(5, 3, 0)])
    assert client.get(f"{BASE}/tract-lesion-distance", params={"tract": TRACT}).json()[
        "min_distance_mm"] == pytest.approx(3.0)
    _write_mask(fake_subject.root, "processed/segmentations/sub-x_tumorcore_mask.nii.gz", [(5, 2, 0)])
    import os
    os.utime(mask, (mask.stat().st_atime, mask.stat().st_mtime + 50))
    assert client.get(f"{BASE}/tract-lesion-distance", params={"tract": TRACT}).json()[
        "min_distance_mm"] == pytest.approx(2.0)


def test_lesion_distance_no_masks_404(client, fake_subject):
    _write_tck(fake_subject.root, TRACT, [_hline(0)])
    r = client.get(f"{BASE}/tract-lesion-distance", params={"tract": TRACT})
    assert r.status_code == 404 and "No lesion masks" in r.json()["detail"]


def test_lesion_distance_empty_tractogram_400(client, fake_subject):
    _write_tck(fake_subject.root, TRACT, [])
    _write_mask(fake_subject.root, "processed/segmentations/tumorcore.nii.gz", [(1, 1, 1)])
    r = client.get(f"{BASE}/tract-lesion-distance", params={"tract": TRACT})
    assert r.status_code == 400 and "no streamlines" in r.json()["detail"]


def test_lesion_distance_corrupt_tck_500(client, fake_subject):
    (fake_subject.root / TRACT).write_bytes(b"garbage")
    _write_mask(fake_subject.root, "processed/segmentations/tumorcore.nii.gz", [(1, 1, 1)])
    r = client.get(f"{BASE}/tract-lesion-distance", params={"tract": TRACT})
    assert r.status_code == 500 and "Failed to load tractogram" in r.json()["detail"]


def test_lesion_distance_missing_tract_404_and_422(client, fake_subject):
    _write_mask(fake_subject.root, "processed/segmentations/tumorcore.nii.gz", [(1, 1, 1)])
    r = client.get(f"{BASE}/tract-lesion-distance", params={"tract": "processed/tracts/x.tck"})
    assert r.status_code == 404 and r.json()["detail"] == "Tract file not found"
    # undiscoverable bare name stays non-.tck -> 400
    assert client.get(f"{BASE}/tract-lesion-distance", params={"tract": "nothing"}).status_code == 400
    assert client.get(f"{BASE}/tract-lesion-distance").status_code == 422


def test_lesion_distance_path_traversal_rejected(client, fake_subject):
    r = client.get(f"{BASE}/tract-lesion-distance", params={"tract": "../subj-002/x.tck"})
    assert r.status_code == 400


def test_lesion_distance_absolute_path_rejected_4xx(client, fake_subject):
    r = client.get(f"{BASE}/tract-lesion-distance", params={"tract": "/etc/passwd.tck"})
    assert r.status_code == 400


def test_lesion_distance_unknown_subject_404(client, data_root):
    assert client.get("/api/subjects/ghost/tract-lesion-distance",
                      params={"tract": "x.tck"}).status_code == 404


# ------------------------------------------------------------- /tract-profile
LABEL_SCRIPTS = {
    "scil_bundle_diameter": {"b": {"diameter": {"1": {"mean": 2.0, "std": 0.1},
                                                "2": {"mean": 3.0, "std": 0.2}}}},
    "scil_bundle_volume_per_label": {"b": {"volume": {"1": 10.0, "2": 20.0}}},
    "scil_bundle_mean_std": {"b": {"scalar": {"1": {"mean": 0.5, "std": 0.05},
                                              "2": {"mean": 0.6, "std": 0.06}}}},
    "scil_volume_stats_in_labels": {"L001": {"ROI-idx": 1, "nb-vx-roi": 7},
                                    "L002": {"ROI-idx": 2, "nb-vx-roi": 9}},
}


@pytest.fixture
def scilpy(fake_exec, monkeypatch):
    """fake_exec scripted as a scilpy pipeline; label_map writes its output file."""
    monkeypatch.setattr("app.routes.tractometry._scilpy_python", lambda: Path("/fake/scilpy/bin/python"))
    for mod, out in LABEL_SCRIPTS.items():
        fake_exec.script(mod, stdout=json.dumps(out))
    base = subprocess.run

    def run(args, *a, **kw):
        res = base(args, *a, **kw)
        if res.returncode == 0 and args[2].endswith("scil_bundle_label_map"):
            out = Path(args[5])
            out.mkdir(parents=True, exist_ok=True)
            nib.save(nib.Nifti1Image(np.zeros((2, 2, 2), dtype=np.float32), np.eye(4)),
                     str(out / "labels_map.nii.gz"))
        return res

    monkeypatch.setattr(subprocess, "run", run)
    return fake_exec


def _profile_ready(subj):
    _write_tck(subj.root, TRACT, [_hline(0)])
    _write_scalar(subj.root)


def test_tract_profile_assembles_labels_from_scilpy_outputs(client, fake_subject, scilpy):
    _profile_ready(fake_subject)
    r = client.get(f"{BASE}/tract-profile", params={"tract": TRACT, "n_labels": 5})
    assert r.status_code == 200, r.text
    d = r.json()
    assert (d["n_labels"], d["metric"], d["tract_basename"]) == (5, "fa", "line")
    assert [l["label"] for l in d["labels"]] == [1, 2, 3, 4, 5]
    assert d["labels"][0] == {"label": 1, "mean": 0.5, "std": 0.05, "n_voxels": 7, "volume_mm3": 10.0,
                              "diameter_mm": 2.0, "diameter_fit_error": 0.1}
    assert d["labels"][1]["volume_mm3"] == 20.0 and d["labels"][1]["n_voxels"] == 9
    assert d["labels"][2] == {"label": 3, "mean": None, "std": None, "n_voxels": None,
                              "volume_mm3": None, "diameter_mm": None, "diameter_fit_error": None}
    order = [c.line.split("scilpy.cli.")[1].split()[0] for c in scilpy.calls]
    assert order == ["scil_bundle_uniformize_endpoints", "scil_bundle_compute_centroid",
                     "scil_bundle_label_map", "scil_bundle_diameter",
                     "scil_bundle_volume_per_label", "scil_bundle_mean_std",
                     "scil_volume_stats_in_labels"]
    assert "--nb_points 5" in scilpy.calls[1].line
    assert d["scalar_path"] == "processed/reconstruction/scalar_fa.nii.gz"


def test_tract_profile_bare_basename_and_disk_memo(client, fake_subject, scilpy):
    _profile_ready(fake_subject)
    first = client.get(f"{BASE}/tract-profile", params={"tract": "line", "n_labels": 5}).json()
    assert first["tract"] == TRACT
    n = len(scilpy.calls)
    second = client.get(f"{BASE}/tract-profile", params={"tract": "line", "n_labels": 5}).json()
    assert second == first and len(scilpy.calls) == n
    assert _memo(fake_subject.root, "line", "fa_profile_n5").is_file()


def test_tract_profile_malformed_scilpy_json_degrades_to_none(client, fake_subject, scilpy):
    _profile_ready(fake_subject)
    scilpy.script("scil_bundle_diameter", stdout="not json")
    scilpy.script("scil_volume_stats_in_labels", stdout="")
    d = client.get(f"{BASE}/tract-profile", params={"tract": TRACT, "n_labels": 5}).json()
    assert d["labels"][0]["diameter_mm"] is None and d["labels"][0]["n_voxels"] is None
    assert d["labels"][0]["mean"] == 0.5 and d["labels"][0]["volume_mm3"] == 10.0


def test_tract_profile_scilpy_step_failure_500(client, fake_subject, scilpy):
    _profile_ready(fake_subject)
    scilpy.script("scil_bundle_compute_centroid", returncode=2, stdout="centroid broke")
    r = client.get(f"{BASE}/tract-profile", params={"tract": TRACT, "n_labels": 5})
    assert r.status_code == 500
    assert "scil_bundle_compute_centroid failed" in r.json()["detail"]
    scilpy.assert_not_called("scil_bundle_label_map")


def test_tract_profile_no_label_map_500(client, fake_subject, scilpy, monkeypatch):
    _profile_ready(fake_subject)
    # restore plain fake run (no label-map side effect)
    monkeypatch.setattr(subprocess, "run", lambda args, *a, **kw: subprocess.CompletedProcess(args, 0, "{}", ""))
    r = client.get(f"{BASE}/tract-profile", params={"tract": TRACT, "n_labels": 5})
    assert r.status_code == 500 and "no label map" in r.json()["detail"]


def test_tract_profile_scilpy_unavailable_500(client, fake_subject, fake_exec, monkeypatch):
    _profile_ready(fake_subject)
    monkeypatch.setattr("app.routes.tractometry._scilpy_python", lambda: None)
    r = client.get(f"{BASE}/tract-profile", params={"tract": TRACT})
    assert r.status_code == 500 and "scilpy not available" in r.json()["detail"]
    assert fake_exec.calls == []


@pytest.mark.parametrize("params,detail", [
    ({"metric": "zz"}, "Unsupported metric"),
    ({"n_labels": 4}, "n_labels must be in"),
    ({"n_labels": 51}, "n_labels must be in"),
])
def test_tract_profile_param_validation_400(client, fake_subject, scilpy, params, detail):
    _profile_ready(fake_subject)
    r = client.get(f"{BASE}/tract-profile", params={"tract": TRACT, **params})
    assert r.status_code == 400 and detail in r.json()["detail"]
    assert scilpy.calls == []


def test_tract_profile_missing_scalar_404_and_missing_tract_404(client, fake_subject, scilpy):
    r = client.get(f"{BASE}/tract-profile", params={"tract": TRACT})
    assert r.status_code == 404 and r.json()["detail"] == "Tract file not found"
    _write_tck(fake_subject.root, TRACT, [_hline(0)])
    r = client.get(f"{BASE}/tract-profile", params={"tract": TRACT})
    assert r.status_code == 404 and "Scalar FA map not found" in r.json()["detail"]
    assert scilpy.calls == []


def test_tract_profile_path_traversal_rejected(client, fake_subject, scilpy):
    r = client.get(f"{BASE}/tract-profile", params={"tract": "../subj-002/x.tck"})
    assert r.status_code == 400 and scilpy.calls == []


def test_tract_profile_absolute_path_rejected_4xx(client, fake_subject, scilpy):
    r = client.get(f"{BASE}/tract-profile", params={"tract": "/etc/passwd.tck"})
    assert r.status_code == 400 and scilpy.calls == []


def test_tract_profile_unknown_subject_404_and_missing_param_422(client, data_root, scilpy):
    assert client.get("/api/subjects/ghost/tract-profile", params={"tract": "x.tck"}).status_code == 404
    assert client.get(f"/api/subjects/{SID}/tract-profile").status_code == 422


# ------------------------------------------------------- cross-subject (FA)
def _two_subjects(data_root, tract_rel="processed/tracts/line.tck"):
    for sid, y, off in (("subj-001", 0, 0.0), ("subj-002", 2, 0.0)):
        root = data_root / sid
        _write_tck(root, tract_rel, [_hline(y)])
        _write_scalar(root, offset=off)


def test_cross_subject_group_aggregation_known_values(client, data_root, mrtrix):
    _two_subjects(data_root)
    r = client.post("/api/tractometry/cross-subject", json={"tract_name": "line", "n_points": 10})
    assert r.status_code == 200, r.text
    d = r.json()
    # subj-001 profile i, subj-002 profile i+20
    assert d["n_subjects"] == 2 and _real(d["skipped"]) == []
    assert [s["subject_id"] for s in d["subjects"]] == ["subj-001", "subj-002"]
    assert d["subjects"][0]["mean"] == pytest.approx(list(range(10)))
    assert d["group_mean"] == pytest.approx([i + 10 for i in range(10)])
    assert d["group_std"] == pytest.approx([20 / np.sqrt(2)] * 10)
    assert d["group_sem"] == pytest.approx([10.0] * 10)
    assert d["x"] == list(range(10)) and d["average_lesion_distance_mm"] is None


def test_cross_subject_skips_subject_without_tract_or_scalar(client, data_root, mrtrix):
    _write_tck(data_root / "subj-001", "processed/tracts/line.tck", [_hline(0)])
    _write_scalar(data_root / "subj-001")
    _write_tck(data_root / "subj-002", "processed/tracts/line.tck", [_hline(0)])  # no scalar
    d = client.post("/api/tractometry/cross-subject",
                    json={"tract_name": "line.tck", "n_points": 10}).json()
    assert d["n_subjects"] == 1
    assert d["group_std"] == [0.0] * 10  # single subject
    assert _real(d["skipped"]) == [{"subject_id": "subj-002", "status": 404,
                             "reason": "Scalar FA map not found. Run reconstruction first."}]


def test_cross_subject_all_skipped_returns_empty_aggregate(client, data_root, mrtrix):
    d = client.post("/api/tractometry/cross-subject",
                    json={"tract_name": "nope", "n_points": 20}).json()
    assert d["n_subjects"] == 0 and d["group_mean"] == [] and d["x"] == list(range(20))
    assert {"subj-001", "subj-002"} <= {s["subject_id"] for s in d["skipped"]}
    assert all(s["status"] == 404 and "not found" in s["reason"] for s in d["skipped"])


def test_cross_subject_explicit_subjects_and_paths(client, data_root, mrtrix):
    _two_subjects(data_root, "processed/tracts/sub/custom.tck")
    d = client.post("/api/tractometry/cross-subject", json={
        "tract_name": "anything", "n_points": 10, "subjects": ["subj-002"],
        "paths": ["processed/tracts/sub/custom.tck"]}).json()
    assert [s["subject_id"] for s in d["subjects"]] == ["subj-002"]
    assert d["group_mean"] == pytest.approx([i + 20 for i in range(10)])


def test_cross_subject_discovers_tract_in_subdirectory(client, data_root, mrtrix):
    _two_subjects(data_root, "processed/tracts/deep/dir/line.tck")
    d = client.post("/api/tractometry/cross-subject", json={"tract_name": "line", "n_points": 10}).json()
    assert d["n_subjects"] == 2


def test_cross_subject_traversal_path_recorded_as_skipped(client, data_root, mrtrix):
    d = client.post("/api/tractometry/cross-subject", json={
        "tract_name": "t", "n_points": 10, "subjects": ["subj-001"], "paths": ["../subj-002/x.tck"]}).json()
    assert d["skipped"] == [{"subject_id": "subj-001", "reason": "Invalid tract path", "status": 400}]
    assert mrtrix.calls == []


def test_cross_subject_with_lesion_distance(client, data_root, mrtrix):
    _two_subjects(data_root)
    _write_mask(data_root / "subj-001", "processed/segmentations/tumorcore.nii.gz", [(5, 3, 0)])
    d = client.post("/api/tractometry/cross-subject", json={
        "tract_name": "line", "n_points": 10, "compute_lesion_distance": True}).json()
    s1, s2 = d["subjects"]
    assert s1["lesion_distance"]["min_distance_mm"] == pytest.approx(3.0)
    assert s2["lesion_distance"] is None
    assert s2["lesion_distance_error"]["status"] == 404
    assert d["average_lesion_distance_mm"] == pytest.approx(3.0) and d["lesion_distance_subjects"] == 1


@pytest.mark.parametrize("body,status,detail", [
    ({"tract_name": "t", "metric": "bad"}, 400, "Unsupported metric"),
    ({"tract_name": "t", "n_points": 5}, 400, "n_points must be in"),
    ({"tract_name": "   "}, 400, "tract_name is required"),
    ({"tract_name": "t", "subjects": ["a", "b"], "paths": ["x"]}, 400, "same length"),
    ({"tract_name": "t", "subjects": []}, 400, "No subjects"),
])
def test_cross_subject_validation_400(client, data_root, mrtrix, body, status, detail):
    r = client.post("/api/tractometry/cross-subject", json=body)
    assert r.status_code == status and detail in r.json()["detail"]
    assert mrtrix.calls == []


def test_cross_subject_invalid_body_422(client, data_root):
    assert client.post("/api/tractometry/cross-subject", json={}).status_code == 422
    assert client.post("/api/tractometry/cross-subject",
                       json={"tract_name": "t", "n_points": "x"}).status_code == 422


# ------------------------------------------------- cross-subject-profile
def test_cross_subject_profile_group_stats(client, data_root, scilpy):
    for sid in ("subj-001", "subj-002"):
        _write_tck(data_root / sid, TRACT, [_hline(0)])
        _write_scalar(data_root / sid)
    d = client.post("/api/tractometry/cross-subject-profile",
                    json={"tract_name": "line", "n_labels": 5}).json()
    assert d["n_subjects"] == 2 and _real(d["skipped"]) == []
    assert len(d["group_labels"]) == 5
    g1 = d["group_labels"][0]
    assert g1["label"] == 1
    assert g1["mean"] == {"mean": 0.5, "std": 0.0}
    assert g1["volume_mm3"] == {"mean": 10.0, "std": 0.0}
    assert g1["diameter_mm"]["mean"] == 2.0
    assert d["group_labels"][4]["mean"] == {"mean": None, "std": None}
    assert [s["subject_id"] for s in d["subjects"]] == ["subj-001", "subj-002"]


def test_cross_subject_profile_between_subject_std(client, data_root, scilpy):
    for sid in ("subj-001", "subj-002"):
        _write_tck(data_root / sid, TRACT, [_hline(0)])
        _write_scalar(data_root / sid)
    # seed memo for subj-002 with a different volume so values differ across subjects
    first = client.post("/api/tractometry/cross-subject-profile",
                        json={"tract_name": "line", "n_labels": 5}).json()
    memo = _memo(data_root / "subj-002", "line", "fa_profile_n5")
    stored = json.loads(memo.read_text())
    stored["labels"][0]["volume_mm3"] = 14.0
    memo.write_text(json.dumps(stored))
    d = client.post("/api/tractometry/cross-subject-profile",
                    json={"tract_name": "line", "n_labels": 5}).json()
    assert first["group_labels"][0]["volume_mm3"]["std"] == 0.0
    vol = d["group_labels"][0]["volume_mm3"]
    assert vol["mean"] == pytest.approx(12.0) and vol["std"] == pytest.approx(np.sqrt(8))


def test_cross_subject_profile_skips_and_empty(client, data_root, scilpy):
    d = client.post("/api/tractometry/cross-subject-profile",
                    json={"tract_name": "ghost", "n_labels": 5}).json()
    assert d["n_subjects"] == 0 and len(_real(d["skipped"])) == 2
    assert all(g["mean"] == {"mean": None, "std": None} for g in d["group_labels"])
    assert scilpy.calls == []


def test_cross_subject_profile_scilpy_failure_is_skipped(client, data_root, scilpy):
    _write_tck(data_root / "subj-001", TRACT, [_hline(0)])
    _write_scalar(data_root / "subj-001")
    scilpy.script("scil_bundle_uniformize_endpoints", returncode=1, stdout="bad")
    d = client.post("/api/tractometry/cross-subject-profile", json={
        "tract_name": "line", "n_labels": 5, "subjects": ["subj-001"]}).json()
    assert d["n_subjects"] == 0
    assert d["skipped"][0]["status"] == 500 and "uniformize_endpoints failed" in d["skipped"][0]["reason"]


@pytest.mark.parametrize("body,detail", [
    ({"tract_name": "t", "metric": "bad"}, "Unsupported metric"),
    ({"tract_name": "t", "n_labels": 4}, "n_labels must be in"),
    ({"tract_name": ""}, "tract_name is required"),
    ({"tract_name": "t", "subjects": ["a"], "paths": []}, "same length"),
    ({"tract_name": "t", "subjects": []}, "No subjects"),
])
def test_cross_subject_profile_validation_400(client, data_root, scilpy, body, detail):
    r = client.post("/api/tractometry/cross-subject-profile", json=body)
    assert r.status_code == 400 and detail in r.json()["detail"]
    assert scilpy.calls == []


def test_cross_subject_profile_invalid_body_422(client, data_root):
    assert client.post("/api/tractometry/cross-subject-profile", json={"n_labels": 5}).status_code == 422


# --------------------------------------------------------- available-tracts
def test_available_tracts_groups_by_min_subjects(client, data_root):
    for sid, names in (("subj-001", ["a", "b"]), ("subj-002", ["a", "sub/c", "b"])):
        for n in names:
            _write_tck(data_root / sid, f"processed/tracts/{n}.tck", [_hline(0)])
    (data_root / "subj-001/processed/tracts/skip.trk").write_bytes(b"")
    d = client.get("/api/tractometry/available-tracts").json()
    assert d["total_subjects"] == 4  # subj-001/002 + fixture dirs "resources", "library"
    assert d["groups"] == [{"name": "a", "subjects": ["subj-001", "subj-002"], "count": 2},
                           {"name": "b", "subjects": ["subj-001", "subj-002"], "count": 2}]
    d1 = client.get("/api/tractometry/available-tracts", params={"min_subjects": 1}).json()
    assert {g["name"]: g["count"] for g in d1["groups"]} == {"a": 2, "b": 2, "c": 1}
    assert [g["name"] for g in d1["groups"]] == ["a", "b", "c"]  # count desc, then name


def test_available_tracts_empty_library_returns_empty(client, data_root):
    d = client.get("/api/tractometry/available-tracts").json()
    assert d == {"groups": [], "total_subjects": 4}


def test_available_tracts_invalid_min_subjects_422(client, data_root):
    assert client.get("/api/tractometry/available-tracts", params={"min_subjects": "x"}).status_code == 422


@pytest.mark.parametrize("name", ["../../x", "a/../x", "a\\..\\x", "\\x", "C:x", "C:\\x"])
def test_discover_tract_path_rejects_traversal(name):
    from fastapi import HTTPException
    from app.routes.tractometry import _discover_tract_path
    with pytest.raises(HTTPException) as e:
        _discover_tract_path("subj-001", name)
    assert e.value.status_code == 400


# ------------------------------------------------ non-finite samples / path probing
def test_tractometry_nan_samples_never_reach_json_or_cache(client, fake_subject, mrtrix, monkeypatch):
    _write_tck(fake_subject.root, TRACT, [_hline(0), _hline(2)])
    _write_scalar(fake_subject.root)
    base_run = subprocess.run

    def run(args, *a, **kw):
        res = base_run(args, *a, **kw)
        if Path(args[0]).name == "tcksample":
            Path(args[-1]).write_text("1 2 nan 4\nnan nan nan inf\n3 4 nan 6\n")
        return res

    monkeypatch.setattr(subprocess, "run", run)
    r = client.get(f"{BASE}/tractometry", params={"tract": TRACT, "metric": "fa", "n_points": 10})
    # n_points=10 does not match the 4-column rows: no valid rows -> clean 500, not a crash
    assert r.status_code == 500 and "NaN" not in r.text

    def run10(args, *a, **kw):
        res = base_run(args, *a, **kw)
        if Path(args[0]).name == "tcksample":
            Path(args[-1]).write_text(
                " ".join(["1"] * 9 + ["nan"]) + "\n" + " ".join(["nan"] * 10) + "\n" + " ".join(["3"] * 9 + ["inf"]) + "\n")
        return res

    monkeypatch.setattr(subprocess, "run", run10)
    r = client.get(f"{BASE}/tractometry", params={"tract": TRACT, "metric": "fa", "n_points": 10})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["n_streamlines"] == 2 and body["mean"][:9] == [2.0] * 9 and body["mean"][9] == 0.0
    json.dumps(body, allow_nan=False)
    json.dumps(json.loads(_memo(fake_subject.root, "line", "fa_n10").read_text()), allow_nan=False)


@pytest.mark.parametrize("ep", ["tract-lesion-distance", "tract-profile"])
@pytest.mark.parametrize("bad", ["/etc/passwd.tck", "../../x.tck", "a/../../b.tck"])
def test_tract_endpoints_reject_traversal_before_probing(client, fake_subject, ep, bad):
    r = client.get(f"{BASE}/{ep}", params={"tract": bad})
    assert r.status_code == 400
