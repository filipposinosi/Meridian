"""Tests for app.modules.lesion_segmentation (brainles preprocessing + GlioMODA + QSIPrep-space transform).

GlioMODA / brainles_preprocessing / torch are never imported: the module only writes helper
scripts and runs them with a Python interpreter via run_cmd, which fake_exec intercepts.
"""
import os
import sys
from pathlib import Path

import nibabel as nib
import numpy as np
import pytest

import app.modules.exec_utils as eu
import app.modules.lesion_segmentation as ls
from app.modules import MODULE_EXECUTORS
from app.services import lesion_labels

SID = "subj-001"
PY = Path("/fake/gliomoda/bin/python")


@pytest.fixture
def env(fake_exec, fake_subject, monkeypatch):
    sp = fake_subject.paths
    state = {"py": PY}
    monkeypatch.setattr(ls, "_resolve_gliomoda_python", lambda log=None: state["py"])
    skull = sp.processed / "preprocessing" / f"sub-{SID}_desc-preproc_T1w_skull_stripped.nii.gz"
    skull_calls = []

    def fake_skull(sp_, log, ctx):
        skull_calls.append(1)
        return skull

    monkeypatch.setattr(ls, "ensure_skull_stripped_t1", fake_skull)
    progress = []
    ctx = {"run_id": "lesrun", "set_progress": progress.append}
    brainles = sp.processed / "brainles_preprocessing"
    out = sp.segmentations / "lesion"
    return type("E", (), dict(
        subj=fake_subject, sp=sp, logs=[], ctx=ctx, progress=progress, state=state,
        skull=skull, skull_calls=skull_calls, brainles=brainles, out=out,
        anat=sp.native_anat,
        seg=out / f"sub-{SID}_space-brainles_desc-gliomoda_lesion.nii.gz",
        qlesion=out / f"sub-{SID}_space-qsiprep_desc-gliomoda_lesion.nii.gz",
        xdir=sp.transformations / "brainles_to_qsiprep",
    ))()


def _run(e, opts=None, ctx=True):
    return ls.run_lesion_segmentation(e.sp, e.logs.append, opts, e.ctx if ctx else None)


def _seed_brainles(e, mods=("t1c",)):
    for m in mods:
        e.subj.add_nifti(f"processed/brainles_preprocessing/{m}_bet_normalized.nii.gz")


def _seed_qsiprep_t1(e):
    e.subj.add_nifti(f"processed/preprocessing/sub-{SID}_desc-preproc_T1w.nii.gz")
    e.subj.add_nifti(f"processed/preprocessing/sub-{SID}_desc-preproc_T1w_skull_stripped.nii.gz")


def _names(fake_exec):
    return [Path(c.cmd[0]).name for c in fake_exec.calls]


def test_registered_executor():
    assert MODULE_EXECUTORS["lesionSegmentation"] is ls.run_lesion_segmentation


# ---- brainles preprocessing stage ---------------------------------------------

def test_runs_brainles_preprocessing_when_outputs_missing(env, fake_exec):
    fake_exec.script("run_brainles_preprocessing.py", creates=[env.brainles / "t1c_bet_normalized.nii.gz"])
    fake_exec.script("run_gliomoda_inference.py", creates=[env.seg])
    _run(env)
    pre = fake_exec.assert_called("run_brainles_preprocessing.py")
    assert pre.cmd == [str(PY), str(env.brainles / "run_brainles_preprocessing.py")]
    script = (env.brainles / "run_brainles_preprocessing.py").read_text()
    compile(script, "brainles.py", "exec")  # generated script is valid Python
    t1 = env.anat / f"sub-{SID}_T1w.nii.gz"
    assert f"t1c_path={str(t1)!r}" in script
    assert f"output_dir={str(env.brainles)!r}" in script
    assert "t1n_path=" not in script and "t2f_path=" not in script and "t2w_path=" not in script
    assert any("running brainles preprocessing" in l for l in env.logs)


def test_brainles_script_includes_all_native_modalities(env, fake_exec):
    t1c = env.subj.add_nifti(f"sub-{SID}/anat/sub-{SID}_ce-gd_T1w.nii.gz")
    t1n = env.subj.add_nifti(f"sub-{SID}/anat/sub-{SID}_t1n.nii.gz")
    flair = env.subj.add_nifti(f"sub-{SID}/anat/sub-{SID}_FLAIR.nii.gz")
    t2 = env.subj.add_nifti(f"sub-{SID}/anat/sub-{SID}_T2w.nii.gz")
    mods = ("t1c", "t1n", "t2f", "t2w")
    fake_exec.script("run_brainles_preprocessing.py",
                     creates=[env.brainles / f"{m}_bet_normalized.nii.gz" for m in mods])
    fake_exec.script("run_gliomoda_inference.py", creates=[env.seg])
    _run(env)
    script = (env.brainles / "run_brainles_preprocessing.py").read_text()
    compile(script, "brainles.py", "exec")
    assert f"t1c_path={str(t1c)!r}" in script
    assert f"t1n_path={str(t1n)!r}" in script
    assert f"t2f_path={str(flair)!r}" in script
    assert f"t2w_path={str(t2)!r}" in script
    gscript = (env.out / "run_gliomoda_inference.py").read_text()
    compile(gscript, "gliomoda.py", "exec")
    assert gscript.index("_patch_gliomoda_zenodo()") < gscript.index("from gliomoda import Inferer")
    for m in mods:
        assert f"{m}=" in gscript


@pytest.mark.parametrize("avail,expected", [
    (["t1c", "t2f", "t1n"], ["t1c", "t2f"]),
    (["t1c", "t2f", "t2w", "t1n"], ["t1c", "t2f", "t2w", "t1n"]),
    (["t1c", "t2w", "t2f"], ["t1c", "t2f"]),
    (["t1c"], ["t1c"]),
    (["t1n", "t2w", "t1c"], ["t1c", "t2w", "t1n"]),
])
def test_gliomoda_combination(avail, expected):
    assert ls._gliomoda_combination(avail) == expected


def test_gliomoda_combination_empty_raises():
    with pytest.raises(RuntimeError, match="no model"):
        ls._gliomoda_combination([])


def test_gliomoda_script_drops_unsupported_t1n(env, fake_exec):
    env.subj.add_nifti(f"sub-{SID}/anat/sub-{SID}_t1n.nii.gz")
    env.subj.add_nifti(f"sub-{SID}/anat/sub-{SID}_FLAIR.nii.gz")
    mods = ("t1c", "t1n", "t2f")
    fake_exec.script("run_brainles_preprocessing.py",
                     creates=[env.brainles / f"{m}_bet_normalized.nii.gz" for m in mods])
    fake_exec.script("run_gliomoda_inference.py", creates=[env.seg])
    _run(env)
    gscript = (env.out / "run_gliomoda_inference.py").read_text()
    assert "t1c=" in gscript and "t2f=" in gscript and "t1n=" not in gscript
    assert any("dropping t1n" in l for l in env.logs)


def test_brainles_outputs_not_created_raises(env, fake_exec):
    fake_exec.script("run_brainles_preprocessing.py")  # exits 0 but writes nothing
    with pytest.raises(RuntimeError, match="expected output was not created"):
        _run(env)
    fake_exec.assert_not_called("run_gliomoda_inference.py")


def test_brainles_extra_modality_output_missing_raises(env, fake_exec):
    env.subj.add_nifti(f"sub-{SID}/anat/sub-{SID}_FLAIR.nii.gz")
    fake_exec.script("run_brainles_preprocessing.py", creates=[env.brainles / "t1c_bet_normalized.nii.gz"])
    with pytest.raises(RuntimeError, match="t2f_bet_normalized"):
        _run(env)


def test_brainles_failure_propagates(env, fake_exec):
    fake_exec.script("run_brainles_preprocessing.py", returncode=1, stdout="boom\n")
    with pytest.raises(RuntimeError, match="Command failed"):
        _run(env)
    fake_exec.assert_not_called("run_gliomoda_inference.py")


def test_no_native_t1_raises_before_spawn(env, fake_exec):
    (env.anat / f"sub-{SID}_T1w.nii.gz").unlink()
    with pytest.raises(RuntimeError, match="Missing required T1 image"):
        _run(env)
    assert fake_exec.calls == []


def test_no_native_anat_folder_raises(env, fake_exec):
    import shutil
    shutil.rmtree(env.anat)
    with pytest.raises(RuntimeError, match="Missing required T1 image"):
        _run(env)
    assert any("Native anat folder not found" in l for l in env.logs)
    assert fake_exec.calls == []


def test_non_bids_anat_folder_fallback(env, fake_exec):
    import shutil
    shutil.rmtree(env.anat)
    t1 = env.subj.add_nifti("anat/T1.nii.gz")
    fake_exec.script("run_brainles_preprocessing.py", creates=[env.brainles / "t1c_bet_normalized.nii.gz"])
    fake_exec.script("run_gliomoda_inference.py", creates=[env.seg])
    _run(env)
    script = (env.brainles / "run_brainles_preprocessing.py").read_text()
    assert f"t1c_path={str(t1)!r}" in script


def test_gliomoda_python_missing_in_preprocessing_raises(env, fake_exec):
    env.state["py"] = None
    with pytest.raises(RuntimeError, match="GlioMODA is not installed"):
        _run(env)
    assert fake_exec.calls == []


def test_gliomoda_python_missing_after_preprocessing_exists_raises(env, fake_exec):
    _seed_brainles(env)
    env.state["py"] = None
    with pytest.raises(RuntimeError, match="GlioMODA is not installed"):
        _run(env)
    assert fake_exec.calls == []


def test_existing_brainles_outputs_skip_preprocessing(env, fake_exec):
    _seed_brainles(env)
    fake_exec.script("run_gliomoda_inference.py", creates=[env.seg])
    _run(env)
    fake_exec.assert_not_called("run_brainles_preprocessing.py")
    assert any("Found existing brainles preprocessed images" in l for l in env.logs)


def test_existing_brainles_with_distinct_native_t1n_reruns(env, fake_exec):
    env.subj.add_nifti(f"sub-{SID}/anat/sub-{SID}_ce-gd_T1w.nii.gz")
    env.subj.add_nifti(f"sub-{SID}/anat/sub-{SID}_t1n.nii.gz")
    _seed_brainles(env)
    fake_exec.script("run_brainles_preprocessing.py",
                     creates=[env.brainles / "t1c_bet_normalized.nii.gz", env.brainles / "t1n_bet_normalized.nii.gz"])
    fake_exec.script("run_gliomoda_inference.py", creates=[env.seg])
    _run(env)
    fake_exec.assert_called("run_brainles_preprocessing.py")
    assert any("re-running brainles preprocessing" in l for l in env.logs)


def test_existing_brainles_with_t1n_already_processed_skips(env, fake_exec):
    env.subj.add_nifti(f"sub-{SID}/anat/sub-{SID}_ce-gd_T1w.nii.gz")
    env.subj.add_nifti(f"sub-{SID}/anat/sub-{SID}_t1n.nii.gz")
    _seed_brainles(env, ("t1c", "t1n"))
    fake_exec.script("run_gliomoda_inference.py", creates=[env.seg])
    _run(env)
    fake_exec.assert_not_called("run_brainles_preprocessing.py")


def test_missing_t1c_after_preprocessing_raises(env, fake_exec, monkeypatch):
    _seed_brainles(env)
    monkeypatch.setattr(ls, "_resolve_modalities", lambda sp, space, log: {"t1c": None, "t2f": Path("x")})
    with pytest.raises(RuntimeError, match="Missing required T1 image \\(t1c\\) after brainles"):
        _run(env)
    assert fake_exec.calls == []


# ---- GlioMODA stage -------------------------------------------------------------

def test_gliomoda_script_and_command(env, fake_exec):
    _seed_brainles(env, ("t1c", "t2f"))
    fake_exec.script("run_gliomoda_inference.py", creates=[env.seg])
    _run(env)
    cmd = fake_exec.assert_called("run_gliomoda_inference.py").cmd
    assert cmd == [str(PY), str(env.out / "run_gliomoda_inference.py")]
    script = (env.out / "run_gliomoda_inference.py").read_text()
    compile(script, "gliomoda.py", "exec")
    assert "from gliomoda import Inferer" in script
    assert f"t1c={str(env.brainles / 't1c_bet_normalized.nii.gz')!r}" in script
    assert f"t2f={str(env.brainles / 't2f_bet_normalized.nii.gz')!r}" in script
    assert "t1n=" not in script and "t2w=" not in script
    assert f"segmentation_file={str(env.seg)!r}" in script
    assert any("Space: brainles" in l for l in env.logs)


def test_gliomoda_output_missing_raises(env, fake_exec):
    _seed_brainles(env)
    fake_exec.script("run_gliomoda_inference.py")
    with pytest.raises(RuntimeError, match="output segmentation was not created"):
        _run(env)
    assert "antsRegistrationSyNQuick.sh" not in _names(fake_exec)


def test_gliomoda_failure_propagates(env, fake_exec):
    _seed_brainles(env)
    fake_exec.script("run_gliomoda_inference.py", returncode=1, stdout="CUDA OOM\n")
    with pytest.raises(RuntimeError, match="Command failed"):
        _run(env)
    assert env.progress == [5, 20]


def test_opts_none_and_dict_equivalent(env, fake_exec):
    _seed_brainles(env)
    fake_exec.script("run_gliomoda_inference.py", creates=[env.seg])
    _run(env, {"choice": "anything"})
    assert len(fake_exec.find("run_gliomoda_inference.py")) == 1


def test_no_ctx_defaults_and_default_logger(env, fake_exec, capsys):
    _seed_brainles(env)
    fake_exec.script("run_gliomoda_inference.py", creates=[env.seg])
    ls.run_lesion_segmentation(env.sp, None, None, None)
    assert "[lesionSegmentation subj-001]" in capsys.readouterr().out


# ---- transform stage: skip branches ------------------------------------------------

def test_transform_skipped_when_no_qsiprep_t1(env, fake_exec):
    _seed_brainles(env)
    fake_exec.script("run_gliomoda_inference.py", creates=[env.seg])
    _run(env)
    assert any("QSIPrep preprocessed T1 not found" in l for l in env.logs)
    assert env.skull_calls == []
    assert env.progress == [5, 20, 90, 100]
    assert env.seg.exists()  # brainles-space mask is kept
    assert env.brainles.exists()


def test_transform_skipped_when_brainles_t1_missing(env, fake_exec):
    env.out.mkdir(parents=True)
    ls._transform_lesion_to_qsiprep(env.sp, env.seg, env.out, env.logs.append, {})
    assert any("Brainles preprocessed T1 not found" in l for l in env.logs)
    assert fake_exec.calls == []


def test_skull_stripped_t1_missing_raises(env, fake_exec):
    _seed_brainles(env)
    env.subj.add_nifti(f"processed/preprocessing/sub-{SID}_desc-preproc_T1w.nii.gz")
    fake_exec.script("run_gliomoda_inference.py", creates=[env.seg])
    with pytest.raises(RuntimeError, match="Failed to generate skull-stripped QSIPrep T1w"):
        _run(env)
    assert env.skull_calls == [1]


# ---- transform stage: ANTs ---------------------------------------------------------

def _ants_setup(env, fake_exec):
    _seed_brainles(env)
    _seed_qsiprep_t1(env)
    fake_exec.script("run_gliomoda_inference.py", creates=[env.seg])
    fake_exec.script("antsRegistrationSyNQuick.sh", creates=[env.xdir / "output0GenericAffine.mat"])
    fake_exec.script("antsApplyTransforms", creates=[env.qlesion])


def test_ants_register_and_apply_commands(env, fake_exec):
    _ants_setup(env, fake_exec)
    _run(env)
    reg = fake_exec.assert_called("antsRegistrationSyNQuick.sh").cmd
    assert reg == ["antsRegistrationSyNQuick.sh", "-d", "3",
                   "-f", str(env.skull), "-m", str(env.brainles / "t1c_bet_normalized.nii.gz"),
                   "-o", str(env.xdir / "output"), "-t", "a"]
    app_cmd = fake_exec.assert_called("antsApplyTransforms").cmd
    assert app_cmd == ["antsApplyTransforms", "-d", "3", "-i", str(env.seg), "-r", str(env.skull),
                       "-t", str(env.xdir / "output0GenericAffine.mat"), "-o", str(env.qlesion),
                       "-n", "NearestNeighbor"]
    assert fake_exec.calls.index(fake_exec.find("antsRegistrationSyNQuick.sh")[0]) < \
        fake_exec.calls.index(fake_exec.find("antsApplyTransforms")[0])
    assert env.progress == [5, 20, 90, 95, 100]
    assert env.logs[-1] == "Lesion segmentation finished"


def test_ants_existing_transform_reused(env, fake_exec):
    _ants_setup(env, fake_exec)
    env.xdir.mkdir(parents=True)
    (env.xdir / "output0GenericAffine.mat").touch()
    _run(env)
    assert "antsRegistrationSyNQuick.sh" not in _names(fake_exec)
    fake_exec.assert_called("antsApplyTransforms")
    assert any("Found existing brainles_to_qsiprep transformation" in l for l in env.logs)


def test_ants_registration_no_output_raises(env, fake_exec):
    _ants_setup(env, fake_exec)
    fake_exec.script("antsRegistrationSyNQuick.sh")  # later script wins: creates nothing
    with pytest.raises(RuntimeError, match="ANTs failed to produce"):
        _run(env)
    assert "antsApplyTransforms" not in _names(fake_exec)


def test_ants_registration_failure_propagates(env, fake_exec):
    _ants_setup(env, fake_exec)
    fake_exec.script("antsRegistrationSyNQuick.sh", returncode=1)
    with pytest.raises(RuntimeError, match="Command failed"):
        _run(env)


def test_ants_apply_no_output_raises(env, fake_exec):
    _ants_setup(env, fake_exec)
    fake_exec.script("antsApplyTransforms")
    with pytest.raises(RuntimeError, match="ANTs apply did not produce output"):
        _run(env)


def test_existing_qsiprep_lesion_short_circuits(env, fake_exec):
    _ants_setup(env, fake_exec)
    env.out.mkdir(parents=True, exist_ok=True)
    env.qlesion.touch()
    _run(env)
    assert "antsApplyTransforms" not in _names(fake_exec)
    assert env.brainles.exists()  # cleanup is skipped on the early return
    assert any("already exists" in l for l in env.logs)


def test_successful_run_splits_labels_and_cleans_up(env, fake_exec, monkeypatch):
    _ants_setup(env, fake_exec)
    arr = np.zeros((4, 4, 4), dtype=np.float32)
    arr[0, 0, 0] = 1
    arr[1, 0, 0] = 1
    arr[2, 0, 0] = 3
    orig_run = ls.run_cmd

    def run_cmd(cmd, log, ctx=None, **kw):
        rc = orig_run(cmd, log, ctx, **kw)
        if cmd[0] == "antsApplyTransforms":
            nib.save(nib.Nifti1Image(arr, np.eye(4)), str(env.qlesion))
        return rc

    monkeypatch.setattr(ls, "run_cmd", run_cmd)
    _run(env)
    core = env.out / f"sub-{SID}_space-qsiprep_desc-gliomoda_tumorcore.nii.gz"
    necro = env.out / f"sub-{SID}_space-qsiprep_desc-gliomoda_necrosis.nii.gz"
    edema = env.out / f"sub-{SID}_space-qsiprep_desc-gliomoda_edema.nii.gz"
    enhancing = env.out / f"sub-{SID}_space-qsiprep_desc-gliomoda_enhancing.nii.gz"
    # GlioMODA: 1 = necrotic / non-enhancing core, 3 = enhancing, tumour core = both
    assert int(np.asarray(nib.load(str(core)).dataobj).sum()) == 3
    assert int(np.asarray(nib.load(str(necro)).dataobj).sum()) == 2
    assert int(np.asarray(nib.load(str(enhancing)).dataobj).sum()) == 1
    assert not edema.exists()
    assert any("Region edema has no voxels, skipping" in l for l in env.logs)
    assert nib.load(str(core)).get_data_dtype() == np.uint8
    # cleanup: brainles dir and brainles-space mask are removed, qsiprep mask kept
    assert not env.brainles.exists()
    assert not env.seg.exists()
    assert env.qlesion.exists()


def test_cleanup_failures_only_warn(env, fake_exec, monkeypatch):
    _ants_setup(env, fake_exec)

    def bad_rmtree(path, *a, **k):
        raise OSError("busy")

    monkeypatch.setattr(ls.shutil, "rmtree", bad_rmtree)
    orig_unlink = Path.unlink

    def bad_unlink(self, *a, **k):
        if self == env.seg:
            raise OSError("locked")
        return orig_unlink(self, *a, **k)

    monkeypatch.setattr(Path, "unlink", bad_unlink)
    _run(env)
    assert any("could not delete brainles lesion mask" in l for l in env.logs)
    assert any("could not delete brainles_preprocessing folder" in l for l in env.logs)
    assert env.logs[-1] == "Lesion segmentation finished"


# ---- _split_lesion_labels --------------------------------------------------------------

def test_masks_with_outdated_label_names_are_rebuilt(env):
    env.out.mkdir(parents=True)
    arr = np.zeros((3, 3, 3), dtype=np.uint8)
    arr[0, 0, 0], arr[1, 0, 0] = 1, 3
    nib.save(nib.Nifti1Image(arr, np.eye(4)), str(env.qlesion))
    def region(r):
        return env.out / f"sub-{SID}_space-qsiprep_desc-gliomoda_{r}.nii.gz"
    # what older builds wrote: enhancing tumour under the name "necrosis"
    nib.save(nib.Nifti1Image((arr == 3).astype(np.uint8), np.eye(4)), str(region("necrosis")))
    lesion_labels.refresh_outdated_split(env.sp.segmentations, env.sp.processed, SID)
    assert np.array_equal(np.asarray(nib.load(region("necrosis")).dataobj), arr == 1)
    assert np.array_equal(np.asarray(nib.load(region("enhancing")).dataobj), arr == 3)
    before = region("necrosis").stat().st_mtime_ns
    lesion_labels.refresh_outdated_split(env.sp.segmentations, env.sp.processed, SID)
    assert region("necrosis").stat().st_mtime_ns == before  # once only


def test_split_labels_corrupt_file_warns(env):
    env.out.mkdir(parents=True)
    env.qlesion.write_text("not a nifti")
    ls._split_lesion_labels(env.qlesion, env.out, SID, env.logs.append)
    assert any("label splitting failed" in l for l in env.logs)
    assert list(env.out.glob("*tumorcore*")) == []


def test_split_labels_all_empty_creates_nothing(env):
    env.out.mkdir(parents=True)
    nib.save(nib.Nifti1Image(np.zeros((3, 3, 3), dtype=np.float32), np.eye(4)), str(env.qlesion))
    ls._split_lesion_labels(env.qlesion, env.out, SID, env.logs.append)
    assert sum("has no voxels" in l for l in env.logs) == 4
    assert "Label splitting complete" in env.logs


# ---- native modality resolution -----------------------------------------------------------

def _anat(tmp_path, names):
    d = tmp_path / "anat"
    d.mkdir()
    for n in names:
        (d / n).touch()
    return d


@pytest.mark.parametrize("names,t1c,t1n", [
    ([], None, None),
    (["sub-subj-001_T1w.nii.gz"], "sub-subj-001_T1w.nii.gz", None),
    (["sub-subj-001_ce-gd_T1w.nii.gz"], "sub-subj-001_ce-gd_T1w.nii.gz", None),
    (["x_T1w.nii.gz", "x_T1c.nii.gz"], "x_T1c.nii.gz", "x_T1w.nii.gz"),
    (["x_T1w.nii.gz", "x_T1n.nii.gz"], "x_T1w.nii.gz", "x_T1n.nii.gz"),
    (["x_T1n.nii.gz"], "x_T1n.nii.gz", None),
    (["x_T1c.nii.gz", "x_t1n.nii.gz"], "x_T1c.nii.gz", "x_t1n.nii.gz"),
    (["x_noncontrast_T1.nii.gz", "x_contrast_T1.nii.gz"], "x_contrast_T1.nii.gz", "x_noncontrast_T1.nii.gz"),
    (["x_T1w_lesion.nii.gz", "x_T1w_mask.nii.gz", "x_T1w_seg.nii.gz", "notes.txt"], None, None),
])
def test_resolve_t1_pair(tmp_path, names, t1c, t1n):
    res = ls._resolve_t1_pair(_anat(tmp_path, names), lambda m: None, "subj-001")
    assert (res["t1c"].name if res["t1c"] else None) == t1c
    assert (res["t1n"].name if res["t1n"] else None) == t1n


def test_resolve_t1_pair_prefers_subject_match_then_shorter_name(tmp_path):
    anat = _anat(tmp_path, ["other_T1w.nii.gz", "sub-subj-001_run-01_T1w.nii.gz", "sub-subj-001_T1w.nii.gz"])
    res = ls._resolve_t1_pair(anat, lambda m: None, "subj-001")
    assert res["t1c"].name == "sub-subj-001_T1w.nii.gz"


@pytest.mark.parametrize("sid", ["pt01_postop", "segal", "t1c-study"])
def test_subject_id_is_not_read_as_a_modality(tmp_path, sid):
    anat = _anat(tmp_path, [f"sub-{sid}_T1w.nii.gz", f"sub-{sid}_ce-gd_T1w.nii.gz", f"sub-{sid}_T1w_mask.nii.gz"])
    res = ls._resolve_t1_pair(anat, lambda m: None, sid)
    assert res["t1c"].name == f"sub-{sid}_ce-gd_T1w.nii.gz"
    assert res["t1n"].name == f"sub-{sid}_T1w.nii.gz"


def test_resolve_t1_pair_nonexistent_folder(tmp_path):
    assert ls._resolve_t1_pair(tmp_path / "nope", lambda m: None, "s") == {"t1c": None, "t1n": None}


@pytest.mark.parametrize("modality,names,expected", [
    ("t2f", ["a_FLAIR.nii.gz", "a_T2w.nii.gz"], "a_FLAIR.nii.gz"),
    ("t2f", ["a_T2w.nii.gz"], None),
    ("t2w", ["a_FLAIR.nii.gz", "a_T2w.nii.gz"], "a_T2w.nii.gz"),
    ("t2w", ["a_T2f.nii.gz"], None),
    ("t2w", ["a_T2w_mask.nii.gz", "a_T2w_lesion.nii.gz"], None),
    ("t1n", ["a_t1n.nii.gz", "a_T1c.nii.gz"], "a_t1n.nii.gz"),
    ("t2w", ["a_T2w.json"], None),
])
def test_find_native_modality(tmp_path, modality, names, expected):
    res = ls._find_native_modality(_anat(tmp_path, names), modality, lambda m: None, "subj-001")
    assert (res.name if res else None) == expected


def test_find_native_modality_ignores_subdirs_and_prefers_subject(tmp_path):
    anat = _anat(tmp_path, ["z_T2w.nii.gz", "sub-subj-001_run2_T2w.nii.gz"])
    (anat / "LIT").mkdir()
    (anat / "LIT" / "T2w.nii.gz").touch()
    res = ls._find_native_modality(anat, "t2w", lambda m: None, "subj-001")
    assert res.name == "sub-subj-001_run2_T2w.nii.gz"


def test_find_native_modality_missing_folder(tmp_path):
    assert ls._find_native_modality(tmp_path / "nope", "t2w", lambda m: None, "s") is None


# ---- brainles-space and legacy-space modality resolution --------------------------------------

def test_resolve_modalities_brainles_finds_each(env):
    _seed_brainles(env, ("t1c", "t1n", "t2f", "t2w"))
    res = ls._resolve_modalities(env.sp, "brainles", env.logs.append)
    assert set(res) == {"t1c", "t1n", "t2f", "t2w"}
    assert res["t2f"] == env.brainles / "t2f_bet_normalized.nii.gz"


def test_resolve_modalities_brainles_dir_absent(env):
    assert ls._resolve_modalities(env.sp, "brainles", env.logs.append) == {}


def test_resolve_modalities_preprocessed_space(env):
    pre = env.subj.add_nifti(f"processed/preprocessing/sub-{SID}_desc-preproc_T1w.nii.gz")
    res = ls._resolve_modalities(env.sp, "preprocessed", env.logs.append)
    assert res["t2f"] is None and res["t2w"] is None
    assert res["t1c"] == pre  # alias list includes t1w
    assert res["t1n"] == pre
    assert any("Using QSIPrep preprocessed T1w as t1n" in l for l in env.logs)


def test_find_modality_scoring_and_exclusions(env):
    good = env.subj.add_nifti(f"processed/preprocessing/sub-{SID}_desc-preproc_FLAIR.nii.gz")
    env.subj.add_nifti(f"sub-{SID}/anat/{SID}_FLAIR.nii.gz")
    env.subj.add_nifti(f"processed/segmentations/{SID}_FLAIR.nii.gz")
    env.subj.add_nifti(f"processed/tracts/{SID}_FLAIR_tract.nii.gz")
    env.subj.add_nifti(f"processed/preprocessing/{SID}_FLAIR_mask.nii.gz")
    env.subj.add_nifti(f"processed/preprocessing/{SID}_FLAIR_aseg.nii.gz")
    assert ls._find_modality(env.sp, "t2f", "preprocessed") == good


def test_find_modality_t2w_excludes_flair_and_none_when_empty(env):
    env.subj.add_nifti(f"processed/preprocessing/{SID}_FLAIR_t2.nii.gz")
    assert ls._find_modality(env.sp, "t2w", "preprocessed") is None


def test_find_modality_t1n_excludes_contrast_aliases(env):
    # t1n alias "t1n" only; contrast tokens are rejected even when the name also says t1n
    env.subj.add_nifti(f"processed/preprocessing/{SID}_t1n_post.nii.gz")
    assert ls._find_modality(env.sp, "t1n", "preprocessed") is None


# ---- tool/python discovery ------------------------------------------------------------------------

def test_which_python_found_and_missing(fake_exec):
    assert ls._which_python("python3") == Path("/usr/bin/python3")
    fake_exec.which_missing.add("python3")
    assert ls._which_python("python3") is None


class _TP:
    def __init__(self, env_dir):
        self.env_dir = env_dir

    def installed_environment(self, name):
        return self.env_dir


def test_resolve_gliomoda_python_tools_venv(fake_exec, tmp_path, monkeypatch):
    venv = tmp_path / "venv"
    (venv / "bin").mkdir(parents=True)
    (venv / "bin" / "python").touch()
    monkeypatch.setattr(eu, "TOOL_PATHS", _TP(venv))
    assert ls._resolve_gliomoda_python() == venv / "bin" / "python"
    assert fake_exec.assert_called("import gliomoda").cmd[-1] == "import gliomoda"


def test_resolve_brainles_python_import_failure_still_uses_tools_venv(fake_exec, tmp_path, monkeypatch):
    venv = tmp_path / "venv"
    (venv / "bin").mkdir(parents=True)
    (venv / "bin" / "python").touch()
    monkeypatch.setattr(eu, "TOOL_PATHS", _TP(venv))
    fake_exec.script("import brainles_preprocessing", returncode=1)
    assert ls._resolve_brainles_python() == venv / "bin" / "python"


def test_resolve_gliomoda_python_falls_back_to_current_python(fake_exec, monkeypatch):
    monkeypatch.setattr(eu, "TOOL_PATHS", _TP(None))
    assert ls._resolve_gliomoda_python() == Path(sys.executable)


def test_resolve_gliomoda_python_falls_back_to_path(fake_exec, monkeypatch):
    monkeypatch.setattr(eu, "TOOL_PATHS", _TP(None))
    fake_exec.script(sys.executable, returncode=1)
    assert ls._resolve_gliomoda_python() == Path("/usr/bin/python3")


def test_resolve_gliomoda_python_not_found(fake_exec, monkeypatch):
    monkeypatch.setattr(eu, "TOOL_PATHS", _TP(None))
    fake_exec.script("import gliomoda", returncode=1)
    fake_exec.which_missing.update({"python3", "python"})
    assert ls._resolve_gliomoda_python() is None


def test_native_resolution_ignores_non_nifti_and_directories(tmp_path):
    anat = _anat(tmp_path, ["a_T1w.nii.json", "a_T2w.nii.json", "a_T1w.nii.gz"])
    (anat / "dir_T1w.nii").mkdir()
    assert ls._resolve_t1_pair(anat, lambda m: None, "s")["t1c"].name == "a_T1w.nii.gz"
    assert ls._find_native_modality(anat, "t2w", lambda m: None, "s") is None


def test_find_native_modality_t1n_rejects_contrast_tokens(tmp_path):
    anat = _anat(tmp_path, ["a_t1n_post.nii.gz"])
    assert ls._find_native_modality(anat, "t1n", lambda m: None, "s") is None


def test_find_modality_ignores_non_nifti_json(env):
    (env.subj.root / "processed" / "preprocessing" / "x_FLAIR.nii.json").write_text("{}")
    assert ls._find_modality(env.sp, "t2f", "preprocessed") is None


# ---- parameters ---------------------------------------------------------------
import json as _json

from app.core import get_module_options
from app.modules.params import read_params_hash, resolve_params


def _glio_script(env):
    return (env.out / "run_gliomoda_inference.py").read_text()


def test_gliomoda_zero_diff_script(env, fake_exec):
    _ants_setup(env, fake_exec)
    _run(env, {"params": {}})
    s = _glio_script(env)
    assert "    inferer = Inferer()\n" in s and "use_ResEncL" not in s
    compile(s, "g.py", "exec")


def test_gliomoda_params_in_script(env, fake_exec):
    _ants_setup(env, fake_exec)
    _run(env, {"params": {"use_resencl": True, "device": "cpu"}})
    s = _glio_script(env)
    assert "Inferer(device='cpu')" in s and "use_ResEncL=True," in s
    compile(s, "g.py", "exec")


def test_gliomoda_invalid_device_falls_back(env, fake_exec):
    _ants_setup(env, fake_exec)
    _run(env, {"params": {"device": "cuda; rm -rf /"}})
    assert "Inferer()" in _glio_script(env)


def test_gliomoda_sidecar_and_log(env, fake_exec):
    _ants_setup(env, fake_exec)
    _run(env, {"params": {"use_resencl": True}})
    side = _json.loads((env.out / "params.json").read_text())
    assert side["tool"] == "gliomoda" and side["status"] == "complete" and side["non_defaults"] == {"use_resencl": True}
    assert any("Non-default lesionSegmentation parameters" in l for l in env.logs)


def test_gliomoda_failed_run_leaves_incomplete(env, fake_exec):
    _seed_brainles(env)
    fake_exec.script("run_gliomoda_inference.py", returncode=1)
    with pytest.raises(RuntimeError):
        _run(env)
    assert read_params_hash(env.out) == "incomplete"


def test_gliomoda_changed_params_drop_stale_qsiprep_mask(env, fake_exec):
    _ants_setup(env, fake_exec)
    _run(env, {"params": {"use_resencl": True}})
    assert env.qlesion.exists()
    env.qlesion.write_text("stale")
    _ants_setup(env, fake_exec)
    _run(env, {"params": {"use_resencl": True}})  # same params: mask reused
    assert env.qlesion.read_text() == "stale"
    _ants_setup(env, fake_exec)
    _run(env, {"params": {"use_resencl": False}})  # changed: regenerated
    assert env.qlesion.read_bytes() != b"stale"
    assert any("parameters changed" in l for l in env.logs)


def test_gliomoda_existing_mask_without_sidecar_defaults_reused(env, fake_exec):
    _ants_setup(env, fake_exec)
    env.out.mkdir(parents=True, exist_ok=True)
    env.qlesion.write_text("old")
    _run(env)
    assert env.qlesion.read_text() == "old"


def test_gliomoda_device_does_not_change_hash():
    assert resolve_params("lesionSegmentation", {"params": {"device": "cpu"}}).hash == \
        resolve_params("lesionSegmentation", {}).hash


def test_schema_emitted_and_has_options():
    res = get_module_options("lesionSegmentation", None)
    assert res["hasOptions"] is True
    params = {i["name"]: i for i in res["inputs"] if i.get("kind") == "param"}
    assert params["use_resencl"]["default"] is False and params["device"]["default"] == "auto"


# ---- launch fixes: early return when output exists with matching hash ----------------

def test_gliomoda_matching_output_returns_before_preprocessing(env, fake_exec):
    _ants_setup(env, fake_exec)
    _run(env)
    assert env.qlesion.exists()
    fake_exec.calls.clear()
    _run(env)  # same params, output present
    assert fake_exec.calls == []
    assert any("skipping" in l for l in env.logs)


def test_gliomoda_matching_output_reruns_when_native_t1n_added(env, fake_exec):
    _ants_setup(env, fake_exec)
    _run(env)
    assert env.qlesion.exists()
    env.subj.add_nifti(f"sub-{SID}/anat/sub-{SID}_ce-gd_T1w.nii.gz")
    env.subj.add_nifti(f"sub-{SID}/anat/sub-{SID}_t1n.nii.gz")
    # brainles dir is cleaned up after a successful run; t1n is newer than the result
    os.utime(env.qlesion, (1, 1))
    fake_exec.calls.clear()
    fake_exec.script("run_brainles_preprocessing.py",
                     creates=[env.brainles / "t1c_bet_normalized.nii.gz", env.brainles / "t1n_bet_normalized.nii.gz"])
    fake_exec.script("run_gliomoda_inference.py", creates=[env.seg])
    _run(env)
    fake_exec.assert_called("run_brainles_preprocessing.py")
    assert not any("skipping:" in l for l in env.logs)
    assert any("Native t1n added" in l for l in env.logs)


def test_gliomoda_matching_output_reruns_when_brainles_lacks_native_t1n(env, fake_exec):
    _ants_setup(env, fake_exec)
    _run(env)
    env.subj.add_nifti(f"sub-{SID}/anat/sub-{SID}_ce-gd_T1w.nii.gz")
    env.subj.add_nifti(f"sub-{SID}/anat/sub-{SID}_t1n.nii.gz")
    _seed_brainles(env)  # brainles dir present but without t1n
    fake_exec.calls.clear()
    fake_exec.script("run_brainles_preprocessing.py",
                     creates=[env.brainles / "t1c_bet_normalized.nii.gz", env.brainles / "t1n_bet_normalized.nii.gz"])
    fake_exec.script("run_gliomoda_inference.py", creates=[env.seg])
    _run(env)
    fake_exec.assert_called("run_brainles_preprocessing.py")


def test_gliomoda_invalidation_clears_split_masks(env, fake_exec):
    _ants_setup(env, fake_exec)
    _run(env, {"params": {"use_resencl": True}})
    split = env.out / f"sub-{SID}_space-qsiprep_desc-gliomoda_edema.nii.gz"
    split.write_text("old")
    _ants_setup(env, fake_exec)
    _run(env, {"params": {"use_resencl": False}})
    assert not split.exists()


# ---- SynthStrip settings reach brainles skull stripping -------------------------------

def test_brainles_default_synthstrip_settings(env, fake_exec):
    fake_exec.script("run_brainles_preprocessing.py", creates=[env.brainles / "t1c_bet_normalized.nii.gz"])
    fake_exec.script("run_gliomoda_inference.py", creates=[env.seg])
    _run(env)
    script = (env.brainles / "run_brainles_preprocessing.py").read_text()
    compile(script, "brainles.py", "exec")
    assert "brain_extractor=ConfiguredSynthStrip(border=1.0, weights=None)" in script
    assert (env.brainles / ls.SKULLSTRIP_MARKER).exists()


def test_brainles_no_csf_uses_nocsf_weights_and_reruns(env, fake_exec, monkeypatch, tmp_path):
    import app.services.synthstrip as ss
    weights = tmp_path / ss.NOCSF_MODEL
    asked = []
    monkeypatch.setattr(ss, "ensure_host_model", lambda name: asked.append(name) or weights)
    monkeypatch.setattr(ls, "load_module_defaults",
                        lambda m: {"no_csf": True, "border": 2} if m == "synthstrip" else {})
    _seed_brainles(env)  # made earlier with the defaults (no marker)
    fake_exec.script("run_brainles_preprocessing.py", creates=[env.brainles / "t1c_bet_normalized.nii.gz"])
    fake_exec.script("run_gliomoda_inference.py", creates=[env.seg])
    _run(env)
    fake_exec.assert_called("run_brainles_preprocessing.py")
    assert any("SynthStrip settings changed" in l for l in env.logs)
    assert asked == [ss.NOCSF_MODEL]
    script = (env.brainles / "run_brainles_preprocessing.py").read_text()
    compile(script, "brainles.py", "exec")
    assert f"brain_extractor=ConfiguredSynthStrip(border=2.0, weights={str(weights)!r})" in script


def test_brainles_paediatric_uses_infant_weights(env, fake_exec, monkeypatch, tmp_path):
    import app.services.synthstrip as ss
    asked = []
    monkeypatch.setattr(ss, "ensure_host_model", lambda name: asked.append(name) or tmp_path / name)
    monkeypatch.setattr(ls, "load_module_defaults",
                        lambda m: {"paediatric": True, "no_csf": True} if m == "synthstrip" else {})
    fake_exec.script("run_brainles_preprocessing.py", creates=[env.brainles / "t1c_bet_normalized.nii.gz"])
    fake_exec.script("run_gliomoda_inference.py", creates=[env.seg])
    _run(env)
    assert asked == [ss.INFANT_MODEL]
