"""Downstream outputs must not survive a regenerated upstream output (run_stamp / inputs)."""
import json

import pytest

import app.modules.autotracking as at
import app.modules.preprocessing as prep
import app.modules.reconstruction as rec
import app.modules.track_bundles as tb
from app.modules.params import resolve_params, write_params_sidecar, read_run_stamp, upstream_stamps, stale_upstream

MRTRIX = "mrtrix_singleshell_ss3t_noACT"
IMAGE = "pennlinc/qsirecon:1.0.1"
QSIPREP = prep.QSIPREP_IMAGE


@pytest.fixture
def env(fake_exec, fake_subject, monkeypatch, tmp_path):
    lic = tmp_path / "license.txt"
    lic.write_text("x")
    monkeypatch.setattr(rec, "resolve_freesurfer_license", lambda: lic)
    fake_subject.add_nifti("processed/preprocessing/sub-subj-001_desc-preproc_dwi.nii.gz", (4, 4, 4, 7))
    return fake_subject, [], {"run_id": "abcdef1234567890"}


def _preproc(subj, **params):
    """Simulate a completed preprocessing run with ``params`` (new run_stamp)."""
    resolved = resolve_params("preprocessing", {"params": params})
    return write_params_sidecar(subj.root / "processed" / "preprocessing", "preprocessing", resolved, "qsiprep", "x")


def _recon(env):
    subj, logs, ctx = env
    rec.run_reconstruction(subj.paths, logs.append, {"choice": MRTRIX}, ctx)


def _touch_tck(subj):
    p = subj.root / "processed" / MRTRIX / "d" / "ifod2_streamlines.tck"
    p.parent.mkdir(parents=True, exist_ok=True)
    p.touch()


def _n(fake_exec, image):
    return len([c for c in fake_exec.calls if image in c.cmd])


def test_stamp_changes_on_every_completed_write_and_inputs_are_recorded(env):
    subj, _, _ = env
    _preproc(subj)
    d = subj.root / "processed" / "preprocessing"
    first = read_run_stamp(d)
    assert first
    _preproc(subj)
    assert read_run_stamp(d) not in (None, first)
    assert upstream_stamps(subj.paths, "reconstruction") == {"preprocessing": read_run_stamp(d)}
    assert upstream_stamps(subj.paths, "preprocessing") == {}


def test_reconstruction_recomputes_after_upstream_change_and_skips_otherwise(env, fake_exec):
    subj, logs, _ = env
    _preproc(subj)
    _recon(env)
    assert _n(fake_exec, IMAGE) == 1
    side = json.loads((subj.root / "processed" / MRTRIX / "params.json").read_text())
    assert side["inputs"] == upstream_stamps(subj.paths, "reconstruction") and side["run_stamp"]
    _touch_tck(subj)
    _recon(env)  # unchanged upstream -> skip
    assert _n(fake_exec, IMAGE) == 1
    _preproc(subj, output_resolution=2.0)  # upstream recomputed
    _recon(env)
    assert _n(fake_exec, IMAGE) == 2
    assert any("preprocessing output changed since this was computed – recomputing" in l for l in logs)
    _touch_tck(subj)
    _recon(env)  # now consistent again
    assert _n(fake_exec, IMAGE) == 2


def test_legacy_sidecars_without_stamps_still_skip(env, fake_exec):
    subj, _, _ = env
    pre = subj.root / "processed" / "preprocessing"
    (pre / "params.json").write_text(json.dumps({"hash": "abc", "status": "complete"}))  # legacy upstream
    _touch_tck(subj)
    out = subj.root / "processed" / MRTRIX
    (out / "params.json").write_text(json.dumps(
        {"hash": resolve_params("reconstruction", {"choice": MRTRIX}).hash, "status": "complete"}))
    _recon(env)
    assert fake_exec.calls == []
    assert stale_upstream(subj.paths, "reconstruction", out) is None


def test_stamped_upstream_with_legacy_downstream_is_stale(env, fake_exec):
    subj, _, _ = env
    _touch_tck(subj)
    out = subj.root / "processed" / MRTRIX
    (out / "params.json").write_text(json.dumps(
        {"hash": resolve_params("reconstruction", {"choice": MRTRIX}).hash, "status": "complete"}))
    _preproc(subj)
    _recon(env)
    assert _n(fake_exec, IMAGE) == 1


def test_thread_only_upstream_change_does_not_invalidate(env, fake_exec):
    subj, _, _ = env
    # a thread cap hashes identically, so preprocessing skips and never writes a new stamp
    (subj.root / "processed" / "preprocessing" / "sub-subj-001_desc-preproc_T1w.nii.gz").touch()
    _preproc(subj, b0_threshold=50)
    stamp = read_run_stamp(subj.root / "processed" / "preprocessing")
    ctx = {"run_id": "abcdef1234567890"}
    prep.run_preprocessing(subj.paths, lambda m: None, {"params": {"b0_threshold": 50, "threads_cap": 2}}, ctx)
    assert _n(fake_exec, QSIPREP) == 0
    assert read_run_stamp(subj.root / "processed" / "preprocessing") == stamp


def test_mark_incomplete_invalidates_stamp(env):
    from app.modules.params import mark_params_incomplete
    subj, _, _ = env
    _preproc(subj)
    d = subj.root / "processed" / "preprocessing"
    before = read_run_stamp(d)
    mark_params_incomplete(d)
    assert read_run_stamp(d) != before


def test_preprocessing_rerun_removes_grid_dependent_caches(env, fake_exec):
    subj, logs, ctx = env
    pre = subj.root / "processed" / "preprocessing"
    (pre / "sub-subj-001_desc-preproc_T1w.nii.gz").touch()
    _preproc(subj, b0_threshold=50)
    stripped = pre / "sub-subj-001_desc-preproc_T1w_skull_stripped.nii.gz"
    stripped.touch()
    xf = subj.root / "processed" / "transformations"
    for name in ("native_to_qsiprep", "mni_average_to_qsiprep", "brainles_to_qsiprep", "qsiprep_to_fs"):
        (xf / name).mkdir(parents=True, exist_ok=True)
        (xf / name / "output0GenericAffine.mat").touch()
    (xf / "native_to_fs").mkdir()
    (xf / "native_to_fs" / "keep.mat").touch()
    prep.run_preprocessing(subj.paths, logs.append, {"params": {"b0_threshold": 60}}, ctx)
    assert _n(fake_exec, QSIPREP) == 1
    assert not stripped.exists()
    for name in ("mni_average_to_qsiprep", "brainles_to_qsiprep", "qsiprep_to_fs"):
        assert not (xf / name).exists()
    assert not (xf / "native_to_qsiprep" / "output0GenericAffine.mat").exists()  # fake ANTs does not recreate it
    assert (xf / "native_to_fs" / "keep.mat").exists()


def test_preprocessing_unchanged_keeps_caches(env, fake_exec):
    subj, logs, ctx = env
    pre = subj.root / "processed" / "preprocessing"
    (pre / "sub-subj-001_desc-preproc_T1w.nii.gz").touch()
    _preproc(subj, b0_threshold=50)
    stripped = pre / "sub-subj-001_desc-preproc_T1w_skull_stripped.nii.gz"
    stripped.touch()
    prep.run_preprocessing(subj.paths, logs.append, {"params": {"b0_threshold": 50}}, ctx)
    assert stripped.exists()


# ---- trackBundles ------------------------------------------------------------------------------

def _tb_setup(subj):
    roi = subj.root / "processed" / "segmentations" / "roi" / "AF"
    roi.mkdir(parents=True)
    subj.add_nifti("processed/segmentations/roi/AF/include1.nii.gz")
    subj.add_tck(f"processed/{MRTRIX}/derivatives/dwi/sub-x_ifod2_streamlines.tck")
    subj.add_nifti(f"processed/{MRTRIX}/derivatives/dwi/sub-subj-001_model-ss3t_param-fod_label-WM_dwimap.nii.gz")


def _recon_done(subj):
    resolved = resolve_params("reconstruction", {"choice": MRTRIX})
    write_params_sidecar(subj.root / "processed" / MRTRIX, "reconstruction", resolved, "qsirecon", IMAGE)


def test_track_bundles_retracks_when_reconstruction_changed(env, fake_exec, monkeypatch):
    subj, logs, ctx = env
    monkeypatch.setattr(tb, "get_safe_thread_count", lambda: 2)
    _tb_setup(subj)
    _recon_done(subj)
    run = lambda: tb.run_track_bundles(subj.paths, logs.append, None, ctx)  # noqa: E731
    ntck = lambda: len([c for c in fake_exec.calls if c.cmd[0] == "tckedit"])  # noqa: E731
    run()
    assert ntck() == 1
    (subj.root / "processed" / "tracts" / "AF.tck").touch()  # tckedit is faked: create the output
    run()  # unchanged -> nothing to track
    assert ntck() == 1
    _recon_done(subj)  # reconstruction regenerated
    run()
    assert ntck() == 2
    assert any("reconstruction output changed" in l for l in logs)


# ---- autotracking (BundleSeg: representative direct dependent) ----------------------------------

def test_bundleseg_skip_depends_on_upstream_stamps(env, tmp_path):
    subj, logs, _ = env
    out = subj.root / "processed" / "tracts" / "bundleseg"
    out.mkdir(parents=True)
    (out / "a.tck").touch()
    resolved = resolve_params("autotracking", {"choice": "BundleSeg"})
    _preproc(subj)
    _recon_done(subj)
    write_params_sidecar(out, "autotracking", resolved, "bundleseg", "v", inputs=upstream_stamps(subj.paths, "autotracking"))
    assert set(upstream_stamps(subj.paths, "autotracking")) == {"preprocessing", "reconstruction"}
    assert stale_upstream(subj.paths, "autotracking", out) is None
    _preproc(subj, output_resolution=2.0)
    assert stale_upstream(subj.paths, "autotracking", out) == "preprocessing"
    assert at.stale_upstream is stale_upstream


def test_edges_for_lesion_and_segmentation_modules(env):
    subj, _, _ = env
    assert upstream_stamps(subj.paths, "lesionSegmentation") == {}
    _preproc(subj)
    assert set(upstream_stamps(subj.paths, "lesionSegmentation")) == {"preprocessing"}
    lit = subj.root / "sub-subj-001" / "anat" / "LIT"
    write_params_sidecar(lit, "lesionInpainting", resolve_params("lesionInpainting", {}), "lit", "x")
    stamps = upstream_stamps(subj.paths, "segmentBrainStructures")
    assert set(stamps) == {"lesionInpainting"}
    seg = subj.root / "derivatives" / "freesurfer" / "sub-subj-001" / "mri"
    write_params_sidecar(seg, "segmentBrainStructures", resolve_params("segmentBrainStructures", {}), "synthseg", None,
                         inputs=stamps)
    assert stale_upstream(subj.paths, "segmentBrainStructures", seg) is None
    write_params_sidecar(lit, "lesionInpainting", resolve_params("lesionInpainting", {}), "lit", "x")
    assert stale_upstream(subj.paths, "segmentBrainStructures", seg) == "lesionInpainting"
