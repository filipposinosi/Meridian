"""Tests for app.modules.autotracking (BundleSeg / TractSeg + skull-strip helper)."""
import os
from pathlib import Path

import pytest

import app.modules.autotracking as at
from app.modules import MODULE_EXECUTORS

SID = "subj-001"
CORES = 4  # cpu_count patched to 5
SS_NAME = f"sub-{SID}_desc-preproc_T1w_skull_stripped.nii.gz"
SS_TMP = SS_NAME.replace(".nii.gz", ".tmp.nii.gz")  # tools write here, then it is renamed


class FakeToolPaths:
    def __init__(self):
        self.envs = {}

    def installed_environment(self, name):
        return self.envs.get(name)

    def environment_destination(self, name):
        return Path("/nonexistent-envs") / name


def _make_env(tmp_path, name, *exes):
    root = tmp_path / "envs" / name
    (root / "bin").mkdir(parents=True)
    for exe in exes:
        (root / "bin" / exe).touch()
    return root


@pytest.fixture
def env(fake_exec, fake_subject, monkeypatch, tmp_path):
    monkeypatch.delenv("FREESURFER_HOME", raising=False)
    monkeypatch.delenv("NVIDIA_VISIBLE_DEVICES", raising=False)
    monkeypatch.setattr(os, "cpu_count", lambda: CORES + 1)
    tp = FakeToolPaths()
    monkeypatch.setattr(at, "TOOL_PATHS", tp)
    venvs = []
    monkeypatch.setattr(at, "ensure_uv_venv", lambda name, **kw: venvs.append((name, kw)))
    recon = fake_subject.root / "processed" / "mrtrix_singleshell_ss3t_noACT" / "derivatives" / "dwi"
    fake_subject.add_nifti(
        "processed/mrtrix_singleshell_ss3t_noACT/derivatives/dwi/"
        f"sub-{SID}_model-ss3t_param-fod_label-WM_dwimap.nii.gz"
    )
    tck = fake_subject.add_tck(
        f"processed/mrtrix_singleshell_ss3t_noACT/derivatives/dwi/sub-{SID}_ifod2_streamlines.tck"
    )
    t1 = fake_subject.add_nifti(f"processed/preprocessing/sub-{SID}_desc-preproc_T1w.nii.gz")
    progress = []
    ctx = {"run_id": "autotrack-run", "set_progress": progress.append, "_progress": progress}
    return type("E", (), dict(subj=fake_subject, sp=fake_subject.paths, logs=[], ctx=ctx, tp=tp,
                              venvs=venvs, recon=recon, tck=tck, t1=t1, tmp=tmp_path))()


def _run(e, opts=None, ctx=True):
    return at.run_autotracking(e.sp, e.logs.append, opts, e.ctx if ctx else None)


def _skull(e):
    return e.subj.add_nifti(f"processed/preprocessing/{SS_NAME}")


def test_registered_executor():
    assert MODULE_EXECUTORS["autotracking"] is at.run_autotracking


# ---- input validation ------------------------------------------------------

def test_missing_reconstruction_raises_before_any_command(env, fake_exec):
    import shutil

    shutil.rmtree(env.subj.root / "processed" / "mrtrix_singleshell_ss3t_noACT")
    with pytest.raises(RuntimeError, match="requires reconstruction"):
        _run(env)
    assert fake_exec.calls == []


def test_missing_fod_raises_before_any_command(env, fake_exec):
    for p in env.subj.root.rglob("*param-fod*"):
        p.unlink()
    with pytest.raises(RuntimeError, match="Cannot locate FOD"):
        _run(env)
    assert fake_exec.calls == []


@pytest.mark.parametrize("choice", ["tractseg", "2", "TRACT"])
def test_tractseg_aliases(env, fake_exec, choice):
    env.tp.envs["tractseg"] = _make_env(env.tmp, "tractseg", "TractSeg")
    _run(env, {"choice": choice})
    assert any("framework: TractSeg" in line for line in env.logs)


@pytest.mark.parametrize("choice", ["bundleseg", "1", "Bundle", None])
def test_bundleseg_aliases_and_default(env, fake_exec, choice):
    _skull(env)
    _run(env, {"choice": choice} if choice else None)
    assert any("framework: BundleSeg" in line for line in env.logs)
    assert any("scil_tractogram_segment_with_bundleseg" in c.line for c in fake_exec.calls)


def test_framework_key_accepted(env, fake_exec):
    env.tp.envs["tractseg"] = _make_env(env.tmp, "tractseg", "TractSeg")
    _run(env, {"framework": "tractseg"})
    assert any("framework: TractSeg" in line for line in env.logs)


def test_unknown_framework_warns_and_uses_bundleseg(env, fake_exec):
    _skull(env)
    _run(env, {"choice": "weird"})
    assert any("Unknown framework 'weird'" in line for line in env.logs)
    assert any("framework: BundleSeg" in line for line in env.logs)


# ---- skull strip branches --------------------------------------------------

def test_skull_strip_existing_is_reused(env, fake_exec):
    ss = _skull(env)
    assert at.ensure_skull_stripped_t1(env.sp, env.logs.append, {}) == ss
    assert fake_exec.calls == []
    assert any("already exists" in line for line in env.logs)


def test_skull_strip_native_synthstrip(env, fake_exec, monkeypatch):
    monkeypatch.setenv("FREESURFER_HOME", "/fs")
    out = env.subj.root / "processed" / "preprocessing" / SS_NAME
    fake_exec.script("mri_synthstrip", creates=[out.with_name(SS_TMP)])
    assert at.ensure_skull_stripped_t1(env.sp, env.logs.append, {}) == out
    cmd = fake_exec.assert_called("mri_synthstrip").cmd
    assert cmd == ["mri_synthstrip", "-i", str(env.t1), "-o", str(out.with_name(SS_TMP)), "--no-csf"]
    fake_exec.assert_not_called("docker run")
    fake_exec.assert_not_called("hd_bet")


def test_skull_strip_native_needs_freesurfer_home(env, fake_exec):
    # mri_synthstrip is on PATH (fake which) but FREESURFER_HOME unset -> docker
    out = env.subj.root / "processed" / "preprocessing" / SS_NAME
    fake_exec.script("docker run", creates=[out.with_name(SS_TMP)])
    at.ensure_skull_stripped_t1(env.sp, env.logs.append, {})
    fake_exec.assert_not_called("mri_synthstrip")
    fake_exec.assert_called("freesurfer/synthstrip")


def test_skull_strip_native_missing_binary_falls_to_docker(env, fake_exec, monkeypatch):
    monkeypatch.setenv("FREESURFER_HOME", "/fs")
    fake_exec.which_missing.add("mri_synthstrip")
    out = env.subj.root / "processed" / "preprocessing" / SS_NAME
    fake_exec.script("docker run", creates=[out.with_name(SS_TMP)])
    at.ensure_skull_stripped_t1(env.sp, env.logs.append, {})
    fake_exec.assert_not_called("mri_synthstrip")


def test_skull_strip_docker_cpu_command(env, fake_exec):
    out = env.subj.root / "processed" / "preprocessing" / SS_NAME
    fake_exec.script("docker run", creates=[out.with_name(SS_TMP)])
    at.ensure_skull_stripped_t1(env.sp, env.logs.append, {})
    cmd = fake_exec.assert_called("docker run").cmd
    d = str(out.parent.resolve())
    assert cmd[:3] == ["docker", "run", "--rm"]
    assert "--gpus" not in cmd
    assert f"{d}:/input:ro" in cmd and f"{d}:/output" in cmd
    i = cmd.index("freesurfer/synthstrip:1.8")
    assert cmd[i + 1:] == ["-i", f"/input/{env.t1.name}", "-o", f"/output/{SS_TMP}", "--no-csf"]
    fake_exec.assert_not_called("hd_bet")


def test_skull_strip_docker_gpu_via_nvidia_smi(env, fake_exec):
    fake_exec.set_gpu(True)
    out = env.subj.root / "processed" / "preprocessing" / SS_NAME
    fake_exec.script("docker run", creates=[out.with_name(SS_TMP)])
    at.ensure_skull_stripped_t1(env.sp, env.logs.append, {})
    cmd = fake_exec.assert_called("docker run").cmd
    assert cmd[cmd.index("--gpus") + 1] == "all"
    assert "freesurfer/synthstrip:1.8-gpu" in cmd


@pytest.mark.parametrize("value,gpu", [
    ("", False), ("none", False), ("NONE", False), ("void", False), ("false", False),
    ("0", True), ("all", True), ("GPU-abc", True),
])
def test_skull_strip_nvidia_visible_devices(env, fake_exec, monkeypatch, value, gpu):
    monkeypatch.setenv("NVIDIA_VISIBLE_DEVICES", value)
    out = env.subj.root / "processed" / "preprocessing" / SS_NAME
    fake_exec.script("docker run", creates=[out.with_name(SS_TMP)])
    at.ensure_skull_stripped_t1(env.sp, env.logs.append, {})
    cmd = fake_exec.assert_called("docker run").cmd
    assert ("--gpus" in cmd) is gpu
    assert ("freesurfer/synthstrip:1.8-gpu" in cmd) is gpu


def test_skull_strip_docker_failure_falls_back_to_hdbet(env, fake_exec):
    venv = _make_env(env.tmp, "hd-bet", "python")
    env.tp.envs["hd-bet"] = venv
    fake_exec.script("docker run", returncode=1, stdout="boom\n")
    out = env.subj.root / "processed" / "preprocessing" / SS_NAME
    at.ensure_skull_stripped_t1(env.sp, env.logs.append, {})
    assert any("Docker SynthStrip failed" in line and "falling back to HD-BET" in line for line in env.logs)
    cmd = fake_exec.assert_called("hd_bet").cmd
    assert cmd == [str(venv / "bin" / "python"), "-m", "hd_bet", "-i", str(env.t1), "-o", str(out.with_name(SS_TMP))]
    assert env.venvs[0][0] == "hd-bet" and env.venvs[0][1]["packages"] == ["hd-bet"]


def test_skull_strip_no_docker_uses_hdbet(env, fake_exec):
    fake_exec.which_missing.add("docker")
    env.tp.envs["hd-bet"] = _make_env(env.tmp, "hd-bet", "python")
    at.ensure_skull_stripped_t1(env.sp, env.logs.append, {})
    fake_exec.assert_not_called("docker run")
    fake_exec.assert_called("hd_bet")


def test_skull_strip_renames_tmp_and_cleans_stale(env, fake_exec):
    out = env.subj.root / "processed" / "preprocessing" / SS_NAME
    stale = out.with_name(SS_TMP)
    stale.write_text("truncated")
    stale_mask = out.with_name(SS_NAME.replace(".nii.gz", ".tmp_mask.nii.gz"))
    stale_mask.write_text("junk")
    fake_exec.script("docker run", creates=[stale])
    at.ensure_skull_stripped_t1(env.sp, env.logs.append, {})
    assert out.exists() and b"truncated" not in out.read_bytes()  # fresh tool output promoted, stale content gone
    assert not list(out.parent.glob("*.tmp*"))


def test_skull_strip_failure_removes_tmp(env, fake_exec):
    out = env.subj.root / "processed" / "preprocessing" / SS_NAME
    tmp = out.with_name(SS_TMP)
    env.tp.envs["hd-bet"] = _make_env(env.tmp, "hd-bet", "python")
    fake_exec.script("docker run", returncode=1)
    fake_exec.script("hd_bet", returncode=1, creates=[tmp])  # partial output then failure
    with pytest.raises(RuntimeError):
        at.ensure_skull_stripped_t1(env.sp, env.logs.append, {})
    assert not tmp.exists() and not out.exists()


def test_skull_strip_nothing_available_raises(env, fake_exec):
    fake_exec.which_missing.add("docker")
    with pytest.raises(RuntimeError, match="HD-BET Python not found"):
        at.ensure_skull_stripped_t1(env.sp, env.logs.append, {})
    assert fake_exec.calls == []


# ---- BundleSeg --------------------------------------------------------------

BS = "scil_tractogram_segment_with_bundleseg"


def test_bundleseg_ants_registration_and_system_scilpy(env, fake_exec):
    _skull(env)
    fake_exec.script(BS, creates=[env.subj.root / "processed" / "bundleseg" / "AF_L.tck"])
    fake_exec.script("scil_viz_bundle_screenshot_mosaic",
                     creates=[env.subj.root / "processed" / "bsreport" / "mosaic.png"])
    _run(env)
    xf = env.subj.root / "processed" / "transformations" / "mni_average_to_qsiprep"
    ants = fake_exec.assert_called("antsRegistrationSyNQuick.sh").cmd
    assert ants[:3] == ["antsRegistrationSyNQuick.sh", "-d", "3"]
    assert ants[ants.index("-f") + 1].endswith(SS_NAME)
    assert ants[ants.index("-m") + 1] == str(at.RECON_DIR / "bundleseg" / "mni_masked.nii.gz")
    assert ants[ants.index("-o") + 1] == str(xf / "output")
    assert ants[ants.index("-n") + 1] == str(CORES)
    seg = fake_exec.assert_called(BS).cmd
    assert seg[0] == BS
    assert seg[1] == str(env.tck)
    assert seg[2] == str(at.RECON_DIR / "bundleseg" / "config" / "config.json")
    assert seg[3] == str(at.RECON_DIR / "bundleseg" / "atlas")
    assert seg[4] == str(xf / "output0GenericAffine.mat")
    assert seg[seg.index("--out_dir") + 1] == str(env.subj.root / "processed" / "bundleseg")
    assert seg[seg.index("--processes") + 1] == str(CORES)
    assert seg[seg.index("--reference") + 1] == str(env.t1)
    assert "--inverse" in seg and seg[-1] == "-f"
    mosaic = fake_exec.assert_called("scil_viz_bundle_screenshot_mosaic").cmd
    assert mosaic[1] == str(env.t1)
    assert str(env.subj.root / "processed" / "bundleseg" / "AF_L.tck") in mosaic
    assert mosaic[-3].endswith("bsreport/mosaic.png")
    assert env.logs[-1] == "Autotracking finished"
    assert env.ctx["_progress"][0] == 10 and env.ctx["_progress"][-1] == 100


def test_bundleseg_outputs_copied_into_tracts(env, fake_exec):
    _skull(env)
    proc = env.subj.root / "processed"
    fake_exec.script(BS, creates=[proc / "bundleseg" / "AF_L.tck"])
    fake_exec.script("mosaic", creates=[proc / "bsreport" / "mosaic.png"])
    _run(env)
    assert (proc / "tracts" / "bundleseg" / "bundleseg" / "AF_L.tck").exists()
    assert (proc / "tracts" / "bundleseg" / "bsreport" / "mosaic.png").exists()


def test_bundleseg_recopy_replaces_stale_destination(env, fake_exec):
    _skull(env)
    proc = env.subj.root / "processed"
    stale = proc / "tracts" / "bundleseg" / "bundleseg" / "stale.tck"
    stale.parent.mkdir(parents=True)
    stale.touch()
    fake_exec.script(BS, creates=[proc / "bundleseg" / "AF_L.tck"])
    _run(env)
    assert not stale.exists()
    assert (proc / "tracts" / "bundleseg" / "bundleseg" / "AF_L.tck").exists()


def test_bundleseg_no_bundles_skips_mosaic(env, fake_exec):
    _skull(env)
    _run(env)
    fake_exec.assert_not_called("scil_viz_bundle_screenshot_mosaic")
    assert env.logs[-1] == "Autotracking finished"


def test_bundleseg_uses_dedicated_scilpy_venv(env, fake_exec):
    _skull(env)
    venv = _make_env(env.tmp, "scilpy", "python")
    env.tp.envs["scilpy"] = venv
    py = str(venv / "bin" / "python")
    proc = env.subj.root / "processed"
    fake_exec.script("scilpy.cli.scil_tractogram_segment_with_bundleseg", creates=[proc / "bundleseg" / "A.tck"])
    _run(env)
    seg = fake_exec.assert_called("scil_tractogram_segment_with_bundleseg").cmd
    assert seg[:3] == [py, "-m", "scilpy.cli.scil_tractogram_segment_with_bundleseg"]
    mosaic = fake_exec.assert_called("scil_viz_bundle_screenshot_mosaic").cmd
    assert mosaic[:3] == [py, "-m", "scilpy.cli.scil_viz_bundle_screenshot_mosaic"]
    assert any("dedicated venv" in line for line in env.logs)


def test_bundleseg_scilpy_venv_without_python_falls_back(env, fake_exec):
    _skull(env)
    env.tp.envs["scilpy"] = _make_env(env.tmp, "scilpy")  # no bin/python
    _run(env)
    assert fake_exec.assert_called(BS).cmd[0] == BS


def test_bundleseg_existing_transform_skips_registration(env, fake_exec):
    _skull(env)
    xf = env.subj.root / "processed" / "transformations" / "mni_average_to_qsiprep"
    xf.mkdir(parents=True)
    (xf / "output0GenericAffine.mat").touch()
    _run(env)
    fake_exec.assert_not_called("antsRegistrationSyNQuick.sh")
    assert any("transform already exists" in line for line in env.logs)


def test_bundleseg_gz_tractograms_decompressed(env, fake_exec):
    _skull(env)
    import gzip
    gz = env.recon / f"sub-{SID}_other_ifod2.tck.gz"
    with gzip.open(gz, "wb") as fh:
        fh.write(b"TCK")
    _run(env)
    fake_exec.assert_not_called("gunzip")
    assert (env.recon / f"sub-{SID}_other_ifod2.tck").read_bytes() == b"TCK" and not gz.exists()
    assert any("Decompressing 1" in line for line in env.logs)


def test_bundleseg_no_global_tractogram_raises(env, fake_exec):
    env.tck.unlink()
    with pytest.raises(RuntimeError, match="Global tractogram not found"):
        _run(env)
    assert fake_exec.calls == []


def test_bundleseg_ants_failure_raises(env, fake_exec):
    _skull(env)
    fake_exec.script("antsRegistrationSyNQuick.sh", returncode=2, stdout="ants died\n")
    with pytest.raises(RuntimeError, match=r"Command failed \(2\): antsRegistrationSyNQuick.sh"):
        _run(env)
    assert "ants died" in env.logs
    fake_exec.assert_not_called(BS)


def test_bundleseg_segmentation_failure_raises(env, fake_exec):
    _skull(env)
    fake_exec.script(BS, returncode=1)
    with pytest.raises(RuntimeError, match=r"Command failed \(1\)"):
        _run(env)
    assert not any("complete" in line for line in env.logs)
    assert not (env.subj.root / "processed" / "tracts" / "bundleseg").exists()


def test_bundleseg_skull_strip_runs_in_pipeline(env, fake_exec):
    out = env.subj.root / "processed" / "preprocessing" / SS_NAME
    fake_exec.script("docker run", creates=[out.with_name(SS_TMP)])
    _run(env)
    fake_exec.assert_called("freesurfer/synthstrip")
    ants = fake_exec.assert_called("antsRegistrationSyNQuick.sh").cmd
    assert ants[ants.index("-f") + 1] == str(out)


def test_bundleseg_does_not_touch_tractseg(env, fake_exec):
    _skull(env)
    _run(env)
    fake_exec.assert_not_called("sh2peaks")
    fake_exec.assert_not_called("TractSeg")


# ---- TractSeg ---------------------------------------------------------------

@pytest.fixture
def ts(env):
    env.venv = _make_env(env.tmp, "tractseg", "TractSeg", "python")
    env.tp.envs["tractseg"] = env.venv
    env.peaks = env.recon / f"sub-{SID}_desc-fod_peaks.nii.gz"
    env.out = env.recon / "tractseg_output"
    return env


def test_tractseg_peaks_extraction(ts, fake_exec):
    _run(ts, {"choice": "tractseg"})
    fod = ts.recon / f"sub-{SID}_model-ss3t_param-fod_label-WM_dwimap.nii.gz"
    tmp = ts.recon / f"sub-{SID}_desc-fod_peaks.mif.gz"
    assert fake_exec.assert_called("sh2peaks").cmd == ["sh2peaks", str(fod), str(tmp)]
    assert fake_exec.assert_called("mrconvert").cmd == [
        "mrconvert", str(tmp), "-stride", "1,2,3,4", str(ts.peaks)]
    assert [c.cmd[0] for c in fake_exec.calls[:2]] == ["sh2peaks", "mrconvert"]


def test_tractseg_peaks_existing_skipped(ts, fake_exec):
    ts.peaks.touch()
    _run(ts, {"choice": "tractseg"})
    fake_exec.assert_not_called("sh2peaks")
    assert any("Peaks file already exists" in line for line in ts.logs)


def test_tractseg_stages_commands_and_env(ts, fake_exec):
    _run(ts, {"choice": "tractseg"})
    exe = str(ts.venv / "bin" / "TractSeg")
    stages = [c for c in fake_exec.calls if c.cmd[0] == exe]
    assert [c.cmd[-1] for c in stages] == ["tract_segmentation", "endings_segmentation", "TOM"]
    for c in stages:
        assert c.cmd[:3] == [exe, "-i", str(ts.peaks)]
        assert c.env["KMP_DUPLICATE_LIB_OK"] == "TRUE"
    assert ts.venvs[0][0] == "tractseg"
    assert ts.venvs[0][1]["packages"] == ["TractSeg", "torch", "numpy<2"]
    assert ts.logs[-1] == "Autotracking finished"
    assert ts.ctx["_progress"] == [10, 20, 40, 55, 70, 95, 100]
    fake_exec.assert_not_called("antsRegistration")
    fake_exec.assert_not_called("--nr_fibers")


def test_tractseg_completed_stages_skipped(ts, fake_exec):
    ts.peaks.touch()
    for d in ("bundle_segmentations", "endings_segmentations", "TOM"):
        (ts.out / d).mkdir(parents=True)
    _run(ts, {"choice": "tractseg"})
    assert fake_exec.calls == []


def test_tractseg_skipped_does_not_mark_incomplete(ts, fake_exec, monkeypatch):
    marks = []
    monkeypatch.setattr(at, "mark_params_incomplete", marks.append)
    ts.peaks.touch()
    for d in ("bundle_segmentations", "endings_segmentations", "TOM"):
        (ts.out / d).mkdir(parents=True)
    _run(ts, {"choice": "tractseg"})
    assert fake_exec.calls == [] and marks == []
    (ts.out / "TOM").rmdir()
    _run(ts, {"choice": "tractseg"})
    assert marks == [ts.out]


def test_tractseg_only_missing_stage_runs(ts, fake_exec):
    ts.peaks.touch()
    for d in ("bundle_segmentations", "TOM"):
        (ts.out / d).mkdir(parents=True)
    _run(ts, {"choice": "tractseg"})
    assert [c.cmd[-1] for c in fake_exec.calls] == ["endings_segmentation"]


def test_tractseg_bundle_tracking_with_executable(ts, fake_exec):
    (ts.venv / "bin" / "Tracking").touch()
    ts.peaks.touch()
    (ts.out / "TOM_trackings").mkdir(parents=True)
    (ts.out / "TOM_trackings" / "AF_left.trk").touch()
    _run(ts, {"choice": "tractseg", "inputs": {"bundles": ["AF_left", "CST_right"]}})
    cmd = fake_exec.assert_called("--nr_fibers").cmd
    assert cmd == [str(ts.venv / "bin" / "Tracking"), "-i", str(ts.peaks),
                   "--nr_fibers", "10000", "--bundles", "AF_left,CST_right"]
    assert (ts.subj.root / "processed" / "tracts" / "tractseg" / "TOM_trackings" / "AF_left.trk").exists()


def test_tractseg_bundle_tracking_python_fallback_and_string(ts, fake_exec):
    ts.peaks.touch()
    _run(ts, {"choice": "tractseg", "inputs": {"bundles": "AF_left,CST_right"}})
    cmd = fake_exec.assert_called("--nr_fibers").cmd
    assert cmd[:3] == [str(ts.venv / "bin" / "python"), "-m", "Tracking"]
    assert cmd[-1] == "AF_left,CST_right"
    assert (ts.subj.root / "processed" / "tracts" / "tractseg").is_dir()
    assert not (ts.subj.root / "processed" / "tracts" / "tractseg" / "TOM_trackings").exists()


def test_tractseg_existing_tom_trackings_dest_is_merged(ts, fake_exec):
    ts.peaks.touch()
    (ts.out / "TOM_trackings").mkdir(parents=True)
    (ts.out / "TOM_trackings" / "new.trk").touch()
    dest = ts.subj.root / "processed" / "tracts" / "tractseg" / "TOM_trackings"
    dest.mkdir(parents=True)
    _run(ts, {"choice": "tractseg", "inputs": {"bundles": "AF_left"}})
    (dest / "old.trk").touch()
    _run(ts, {"choice": "tractseg", "inputs": {"bundles": "AF_left"}})
    assert (dest / "new.trk").exists() and (dest / "old.trk").exists()


def test_tractseg_without_bundles_does_not_track(ts, fake_exec):
    _run(ts, {"choice": "tractseg", "inputs": {}})
    fake_exec.assert_not_called("--nr_fibers")
    assert not (ts.subj.root / "processed" / "tracts" / "tractseg").exists()


def test_tractseg_venv_missing_raises(env, fake_exec):
    env.peaks = None
    with pytest.raises(RuntimeError, match="TractSeg executable not found at /nonexistent-envs/tractseg"):
        _run(env, {"choice": "tractseg"})
    assert not any(c.cmd[0].endswith("TractSeg") for c in fake_exec.calls)


def test_tractseg_executable_missing_raises(env, fake_exec):
    env.tp.envs["tractseg"] = _make_env(env.tmp, "tractseg", "python")
    with pytest.raises(RuntimeError, match="TractSeg executable not found at .*bin/TractSeg"):
        _run(env, {"choice": "tractseg"})


def test_tractseg_stage_failure_raises(ts, fake_exec):
    ts.peaks.touch()
    fake_exec.script("endings_segmentation", returncode=1)
    with pytest.raises(RuntimeError, match=r"Command failed \(1\)"):
        _run(ts, {"choice": "tractseg"})
    fake_exec.assert_not_called("TOM")
    assert not any("TractSeg autotracking complete" in line for line in ts.logs)


def test_tractseg_peaks_failure_raises_before_tractseg(ts, fake_exec):
    fake_exec.script("sh2peaks", returncode=1)
    with pytest.raises(RuntimeError, match=r"Command failed \(1\): sh2peaks"):
        _run(ts, {"choice": "tractseg"})
    assert [c.cmd[0] for c in fake_exec.calls] == ["sh2peaks"]


def test_no_ctx_runs(env, fake_exec):
    _skull(env)
    _run(env, ctx=False)
    assert env.logs[-1] == "Autotracking finished"


def test_default_logger_used_without_log(env, fake_exec, capsys):
    _skull(env)
    at.run_autotracking(env.sp, None, None, None)
    assert "Autotracking finished" in capsys.readouterr().out


def test_preproc_lookup_survives_underscore_subject_id(data_root):
    """QSIPrep strips '_' from BIDS labels: mumford_pre outputs land as sub-mumford_*."""
    from app.core import SubjectPaths, _preprocessing_completed
    anat = data_root / "mumford_pre" / "processed" / "preprocessing" / "sub-mumford" / "anat"
    anat.mkdir(parents=True)
    t1 = anat / "sub-mumford_space-ACPC_desc-preproc_T1w.nii.gz"
    t1.touch()
    sp = SubjectPaths("mumford_pre")
    assert sp.structural_preproc == t1
    assert _preprocessing_completed(sp)


# ---- parameters (BundleSeg scilpy 2.3.0 / TractSeg 2.10) --------------------
import json as _json

from app.core import get_module_options
from app.modules.params import read_params_hash, resolve_params

BS_TAIL = ["-v", "DEBUG", "--seed", "0", "--minimal_vote_ratio", "0.5", "--processes", str(CORES), "-f"]


def _bs(env, fake_exec, params=None):
    _skull(env)
    fake_exec.calls.clear()
    _run(env, {"choice": "BundleSeg", "params": params or {}})
    return fake_exec.assert_called(BS).cmd


def test_bundleseg_zero_diff_argv(env, fake_exec):
    cmd = _bs(env, fake_exec)
    assert cmd[cmd.index("-v"):] == BS_TAIL
    assert "--exploration_mode" not in cmd and "--modify_distance_thr" not in cmd


def test_bundleseg_params_in_argv(env, fake_exec):
    cmd = _bs(env, fake_exec, {"minimal_vote_ratio": 0.7, "seed": 5, "modify_distance_thr": 2})
    assert cmd[cmd.index("--minimal_vote_ratio") + 1] == "0.7"
    assert cmd[cmd.index("--seed") + 1] == "5"
    assert cmd[cmd.index("--modify_distance_thr") + 1] == "2.0"
    assert cmd[-3:] == ["--processes", str(CORES), "-f"]


def test_bundleseg_exploration_mode_excludes_distance_thr(env, fake_exec):
    cmd = _bs(env, fake_exec, {"exploration_mode": True, "modify_distance_thr": 2})
    assert "--exploration_mode" in cmd and "--modify_distance_thr" not in cmd


def test_tractseg_stage_flags_and_zero_diff(ts, fake_exec):
    _run(ts, {"choice": "TractSeg"})
    exe = str(ts.venv / "bin" / "TractSeg")
    assert [c.cmd for c in fake_exec.calls if c.cmd[0] == exe][0] == [
        exe, "-i", str(ts.peaks), "--output_type", "tract_segmentation"]
    fake_exec.calls.clear()
    import shutil
    shutil.rmtree(ts.out)
    _run(ts, {"choice": "TractSeg", "params": {"super_resolution": True, "single_orientation": True}})
    stages = [c.cmd for c in fake_exec.calls if c.cmd[0] == exe]
    assert len(stages) == 3
    for c in stages:
        assert c[-2:] == ["--super_resolution", "--single_orientation"]


def test_tractseg_tracking_params(ts, fake_exec):
    ts.peaks.touch()
    _run(ts, {"choice": "TractSeg", "inputs": {"bundles": "AF_left"},
              "params": {"nr_fibers": 500, "tracking_format": "trk"}})
    cmd = fake_exec.assert_called("--nr_fibers").cmd
    assert cmd[cmd.index("--nr_fibers") + 1] == "500"
    assert cmd[-2:] == ["--tracking_format", "trk"]


def test_tractseg_tracking_default_has_no_format_flag(ts, fake_exec):
    ts.peaks.touch()
    _run(ts, {"choice": "TractSeg", "inputs": {"bundles": "AF_left"}})
    cmd = fake_exec.assert_called("--nr_fibers").cmd
    assert "--tracking_format" not in cmd and cmd[cmd.index("--nr_fibers") + 1] == "10000"


def test_hidden_and_foreign_params_not_in_hash():
    a = resolve_params("autotracking", {"choice": "BundleSeg", "params": {"exploration_mode": True, "modify_distance_thr": 3,
                                                                          "nr_fibers": 5}})
    b = resolve_params("autotracking", {"choice": "BundleSeg", "params": {"exploration_mode": True}})
    assert a.hash == b.hash
    assert "nr_fibers" not in a.values


def test_bundleseg_sidecar(env, fake_exec):
    _bs(env, fake_exec, {"seed": 3})
    out = env.subj.root / "processed" / "bundleseg"
    side = _json.loads((out / "params.json").read_text())
    assert side["tool"] == "bundleseg" and side["status"] == "complete" and side["non_defaults"] == {"seed": 3}
    assert any("Non-default autotracking parameters" in l for l in env.logs)


def test_tractseg_skip_same_hash_rerun_on_change(ts, fake_exec):
    ts.peaks.touch()
    p = {"single_orientation": True}
    _run(ts, {"choice": "TractSeg", "params": p})
    for d in ("bundle_segmentations", "endings_segmentations", "TOM"):
        (ts.out / d).mkdir(exist_ok=True)
    fake_exec.calls.clear()
    _run(ts, {"choice": "TractSeg", "params": p})
    assert fake_exec.calls == []
    _run(ts, {"choice": "TractSeg", "params": {"single_orientation": False}})
    assert len(fake_exec.calls) == 3
    assert any("re-running" in l for l in ts.logs)
    side = _json.loads((ts.out / "params.json").read_text())
    assert side["tool"] == "tractseg" and len(side["history"]) == 1
    assert read_params_hash(ts.out) == resolve_params("autotracking", {"choice": "TractSeg"}).hash


def test_tractseg_failed_run_leaves_incomplete(ts, fake_exec):
    ts.peaks.touch()
    fake_exec.script("endings_segmentation", returncode=1)
    with pytest.raises(RuntimeError):
        _run(ts, {"choice": "TractSeg"})
    assert read_params_hash(ts.out) == "incomplete"


def test_schema_emitted_by_get_module_options():
    res = get_module_options("autotracking", None)
    params = {i["name"]: i for i in res["inputs"] if i.get("kind") == "param"}
    assert params["minimal_vote_ratio"]["default"] == 0.5 and params["minimal_vote_ratio"]["tier"] == "basic"
    assert params["nr_fibers"]["visibleWhen"] == {"field": "choice", "equals": "TractSeg"}
    assert params["modify_distance_thr"]["visibleWhen"]["all"][0] == {"field": "choice", "equals": "BundleSeg"}
    assert params["tracking_format"]["type"] == "select"
    assert any(i["name"] == "bundles" for i in res["inputs"])


def test_tractseg_param_change_clears_only_targets(ts, fake_exec):
    ts.peaks.touch()
    _run(ts, {"choice": "TractSeg", "params": {"single_orientation": True}})
    tr = ts.subj.root / "processed" / "tracts" / "tractseg"
    for d in (ts.out / "bundle_segmentations", ts.out / "TOM_trackings", tr / "TOM_trackings", tr / "other",
              ts.out / "keep"):
        d.mkdir(parents=True, exist_ok=True)
    _run(ts, {"choice": "TractSeg", "inputs": {"bundles": "AF_left"}, "params": {"single_orientation": False}})
    assert not (ts.out / "TOM_trackings").exists()
    assert not (tr / "TOM_trackings").exists()
    assert (tr / "other").is_dir() and (ts.out / "keep").is_dir()


def test_tractseg_param_change_without_bundles_keeps_tract_copy(ts, fake_exec):
    ts.peaks.touch()
    _run(ts, {"choice": "TractSeg", "params": {"single_orientation": True}})
    keep = ts.subj.root / "processed" / "tracts" / "tractseg" / "TOM_trackings"
    keep.mkdir(parents=True)
    _run(ts, {"choice": "TractSeg", "params": {"single_orientation": False}})
    assert keep.is_dir()


# ---- framework choices and migration of removed frameworks ----

def test_only_bundleseg_and_tractseg_listed_as_choices():
    from app.core import get_module_options
    values = [c["value"] for c in get_module_options("autotracking", None)["choices"]]
    assert values == ["BundleSeg", "TractSeg"]


def test_option_locks_cover_only_remaining_frameworks(monkeypatch):
    from app import core
    monkeypatch.setattr(core, "check_optional_dependency", lambda k: {"installed": True, "version": None, "error": None})
    locks = core.system_dependency_status()["modules"]["autotracking"]["optionLocks"]
    assert set(locks) == {"BundleSeg", "TractSeg"}


@pytest.mark.parametrize("removed", ["TractCloud", "FODSeg", "tractcloud", "fodseg", "3", "4"])
def test_removed_frameworks_fail_clearly_in_executor(env, removed):
    with pytest.raises(RuntimeError, match="no longer available"):
        _run(env, {"choice": removed})


def test_completion_status_reads_new_tract_folders(env):
    from app.core import _module_statuses
    assert _module_statuses(env.sp)["autotracking"]["status"] == "pending"
    env.subj.add_tck("processed/tracts/bundleseg/bundleseg/AF_L.tck")
    assert _module_statuses(env.sp)["autotracking"]["status"] == "completed"


@pytest.mark.parametrize("rel", [
    "processed/tracts/bundleseg/bundleseg/AF_L.tck",
    "processed/tracts/tractseg/TOM_trackings/AF_left.tck",
])
def test_completion_status_reads_real_bundleseg_and_tractseg_layouts(env, rel):
    from app.core import _module_statuses
    assert _module_statuses(env.sp)["autotracking"]["status"] == "pending"
    env.subj.add_tck(rel)
    assert _module_statuses(env.sp)["autotracking"]["status"] == "completed"


def test_completion_status_tractseg_trk(env):
    from app.core import _module_statuses
    d = env.sp.tracts / "tractseg" / "TOM_trackings"
    d.mkdir(parents=True)
    (d / "AF_left.trk").touch()
    assert _module_statuses(env.sp)["autotracking"]["status"] == "completed"


def test_completion_status_track_bundles_reads_top_level_tck(env):
    from app.core import _module_statuses
    assert _module_statuses(env.sp)["trackBundles"]["status"] == "pending"
    env.subj.add_tck("processed/tracts/AF.tmp.tck")  # interrupted tckedit leftover does not count
    assert _module_statuses(env.sp)["trackBundles"]["status"] == "pending"
    env.subj.add_tck("processed/tracts/AF.tck")
    assert _module_statuses(env.sp)["trackBundles"]["status"] == "completed"


# ---- launch fixes: BundleSeg skip-unchanged / clears stale bundles -------------------

def test_bundleseg_unchanged_rerun_skips_and_changed_clears_old_tck(env, fake_exec):
    _skull(env)
    bdir = env.subj.root / "processed" / "bundleseg"
    fake_exec.script(BS, creates=[bdir / "AF_L.tck"])
    _run(env)
    fake_exec.calls.clear()
    _run(env)  # same params: nothing runs
    assert fake_exec.calls == []
    assert any("skipping" in l for l in env.logs)
    fake_exec.script(BS, creates=[bdir / "CST_L.tck"])
    _run(env, {"choice": "BundleSeg", "params": {"seed": 7}})
    assert fake_exec.find(BS)
    assert not (bdir / "AF_L.tck").exists()  # bundle from the old run removed
    assert (bdir / "CST_L.tck").exists()
