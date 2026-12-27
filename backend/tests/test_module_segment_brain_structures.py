"""Tests for app.modules.segment_brain_structures (FastSurfer / SynthSeg + FS registration)."""
import os
from pathlib import Path

import pytest

import app.modules.segment_brain_structures as sbs
from app.modules import MODULE_EXECUTORS

SID = "subj-001"
CORES = 4  # cpu_count patched to 5
LICENSE = Path("/fake/license.txt")


class FakeToolPaths:
    def __init__(self):
        self.envs = {}

    def installed_environment(self, name):
        return self.envs.get(name)

    def tool_destination(self, name):
        return Path("/nonexistent-tools") / name


def _tool(tmp_path, name, script_rel):
    root = tmp_path / "tools" / name
    script = root / script_rel
    script.parent.mkdir(parents=True)
    script.touch()
    return root


@pytest.fixture
def env(fake_exec, fake_subject, monkeypatch, tmp_path):
    monkeypatch.setattr(os, "cpu_count", lambda: CORES + 1)
    tp = FakeToolPaths()
    tools = {}
    monkeypatch.setattr(sbs, "TOOL_PATHS", tp)
    monkeypatch.setattr(sbs, "discover_tool_path", lambda name: tools.get(name))
    monkeypatch.setattr(sbs, "require_freesurfer_license", lambda: LICENSE)
    progress = []
    ctx = {"run_id": "segrun1234567", "set_progress": progress.append}
    mri = fake_subject.paths.freesurfer / f"sub-{SID}" / "mri"
    return type("E", (), dict(subj=fake_subject, sp=fake_subject.paths, logs=[], ctx=ctx, tp=tp,
                              tools=tools, progress=progress, mri=mri,
                              tmp=tmp_path))()


def _run(e, opts=None, ctx=True):
    return sbs.run_segment_brain_structures(e.sp, e.logs.append, opts, e.ctx if ctx else None)


def _add_synth_tools(e, synthsr=True):
    e.tools["SynthSeg"] = _tool(e.tmp, "SynthSeg", "scripts/commands/SynthSeg_predict.py")
    if synthsr:
        e.tools["SynthSR"] = _tool(e.tmp, "SynthSR", "scripts/predict_command_line.py")
    ml = e.tmp / "envs" / "ml"
    (ml / "bin").mkdir(parents=True)
    (ml / "bin" / "python").touch()
    e.tp.envs["ml"] = ml
    return ml / "bin" / "python"


def _seed_done(e, name="aparc+aseg.mgz", orig=True):
    """Pre-existing FastSurfer-style output so the segmentation step is skipped."""
    e.mri.mkdir(parents=True, exist_ok=True)
    (e.mri / name).touch()
    if orig:
        (e.mri / "orig.mgz").touch()


def _preproc_t1(e):
    return e.subj.add_nifti(f"processed/preprocessing/sub-{SID}_desc-preproc_T1w.nii.gz")


def _docker_cmd(fake_exec):
    return fake_exec.assert_called("deepmi/fastsurfer").cmd


def test_registered_executor():
    assert MODULE_EXECUTORS["segmentBrainStructures"] is sbs.run_segment_brain_structures


# ---- FastSurfer branch ------------------------------------------------------

def test_fastsurfer_default_docker_command(env, fake_exec):
    fake_exec.script("deepmi/fastsurfer", creates=[env.mri / "aseg.mgz"])
    _run(env, {"choice": "fastsurfer", "inputs": {"fastsurferOptions": ["skipSurface"]}})
    cmd = _docker_cmd(fake_exec)
    t1 = env.sp.native_anat
    assert cmd[:2] == ["docker", "run"]
    assert cmd[cmd.index("--name") + 1] == "meridian_fastsurfer_subj-001_segrun12"
    assert f"{t1}:/data" in cmd
    assert f"{env.sp.freesurfer}:/output" in cmd
    assert f"{LICENSE}:/fs_license/license.txt:ro" in cmd
    assert "--rm" in cmd and "deepmi/fastsurfer:latest" in cmd
    assert cmd[cmd.index("--t1") + 1] == f"/data/sub-{SID}_T1w.nii.gz"
    assert cmd[cmd.index("--sid") + 1] == f"sub-{SID}"
    assert cmd[cmd.index("--threads") + 1] == str(CORES)
    assert cmd[cmd.index("--vox_size") + 1] == "1.0"
    assert "--no_cereb" in cmd and "--no_hypothal" in cmd
    assert cmd[-1] == "--seg_only"
    fake_exec.assert_not_called("SynthSeg")


def test_fastsurfer_skip_surface_default_is_true(env, fake_exec):
    _run(env, {"choice": "fastsurfer"})
    assert "--seg_only" in _docker_cmd(fake_exec)


def test_fastsurfer_runs_after_progress_and_finishes(env, fake_exec):
    fake_exec.script("deepmi/fastsurfer")
    _run(env, {"choice": "fastsurfer"})
    assert env.progress[:2] == [10, 30]
    assert env.progress[-1] == 100
    assert env.logs[-1] == "segmentBrainStructures finished"


@pytest.mark.parametrize("fs_opts,seg_only", [
    ([], False),
    (["skipSurface"], True),
    (["other"], False),
])
def test_fastsurfer_options_skip_surface(env, fake_exec, fs_opts, seg_only):
    _run(env, {"choice": "fastsurfer", "inputs": {"fastsurferOptions": fs_opts}})
    cmd = _docker_cmd(fake_exec)
    assert ("--seg_only" in cmd) is seg_only


@pytest.mark.parametrize("value,seg_only", [(True, True), (False, False)])
def test_fastsurfer_legacy_skip_surface_bool(env, fake_exec, value, seg_only):
    _run(env, {"choice": "fastsurfer", "inputs": {"skipSurface": value}})
    assert ("--seg_only" in _docker_cmd(fake_exec)) is seg_only


def test_legacy_bool_overrides_array(env, fake_exec):
    _run(env, {"choice": "fastsurfer",
               "inputs": {"fastsurferOptions": ["skipSurface"], "skipSurface": False}})
    assert "--seg_only" not in _docker_cmd(fake_exec)


@pytest.mark.parametrize("opts", [None, {"choice": "weird"}, {"choice": "", "workflow": "nope"}])
def test_unknown_workflow_warns_and_defaults_to_fastsurfer(env, fake_exec, opts):
    _run(env, opts)
    assert any("Unknown workflow" in l and "defaulting to fastsurfer" in l for l in env.logs)
    fake_exec.assert_called("deepmi/fastsurfer")


def test_workflow_key_and_case_insensitive(env, fake_exec):
    _add_synth_tools(env, synthsr=False)
    _script_synth(env, fake_exec, synthsr=False)
    _run(env, {"workflow": "  SynthSeg ", "inputs": {"synthsegOptions": []}})
    fake_exec.assert_called("SynthSeg_predict.py")
    fake_exec.assert_not_called("deepmi/fastsurfer")


def test_choice_wins_over_workflow_key(env, fake_exec):
    _run(env, {"choice": "fastsurfer", "workflow": "synthseg"})
    fake_exec.assert_called("deepmi/fastsurfer")


def test_fastsurfer_gpu_flag(env, fake_exec):
    fake_exec.set_gpu(True)
    _run(env, {"choice": "fastsurfer"})
    cmd = _docker_cmd(fake_exec)
    assert cmd[cmd.index("--gpus") + 1] == "all"
    assert cmd.index("--gpus") < cmd.index("deepmi/fastsurfer:latest")
    assert any("NVIDIA GPU detected" in l for l in env.logs)


def test_fastsurfer_no_gpu_flag(env, fake_exec):
    _run(env, {"choice": "fastsurfer"})
    assert "--gpus" not in _docker_cmd(fake_exec)
    assert not any("NVIDIA GPU detected" in l for l in env.logs)


def test_fastsurfer_without_docker_raises(env, fake_exec):
    fake_exec.which_missing.add("docker")
    with pytest.raises(RuntimeError, match="Docker not available for FastSurfer"):
        _run(env, {"choice": "fastsurfer"})
    fake_exec.assert_not_called("docker run")


def test_fastsurfer_requires_license(env, fake_exec, monkeypatch):
    def boom():
        raise RuntimeError("FreeSurfer license is not configured")
    monkeypatch.setattr(sbs, "require_freesurfer_license", boom)
    with pytest.raises(RuntimeError, match="license"):
        _run(env, {"choice": "fastsurfer"})
    assert fake_exec.calls == []


def test_fastsurfer_failure_propagates(env, fake_exec):
    fake_exec.script("deepmi/fastsurfer", returncode=2, stdout="oops\n")
    with pytest.raises(RuntimeError):
        _run(env, {"choice": "fastsurfer"})
    assert env.progress[-1] != 100


def test_fastsurfer_registers_container(env, fake_exec):
    import app.core as core
    _run(env, {"choice": "fastsurfer"})
    assert "meridian_fastsurfer_subj-001_segrun12" in core.DOCKER_CONTAINERS["segrun1234567"]


def test_no_ctx_uses_plain_container_name(env, fake_exec):
    _run(env, {"choice": "fastsurfer"}, ctx=False)
    cmd = _docker_cmd(fake_exec)
    assert cmd[cmd.index("--name") + 1] == "meridian_fastsurfer_subj-001"


# ---- anatomical input selection ---------------------------------------------

def test_lesion_with_lit_inpainted_uses_inpainted(env, fake_exec):
    env.subj.add_nifti(f"sub-{SID}/anat/sub-{SID}_lesion.nii.gz")
    lit = env.subj.add_nifti(f"sub-{SID}/anat/LIT/inpainting_volumes/inpainting_result.nii.gz")
    _run(env, {"choice": "fastsurfer"})
    cmd = _docker_cmd(fake_exec)
    assert f"{lit.parent}:/data" in cmd
    assert cmd[cmd.index("--t1") + 1] == "/data/inpainting_result.nii.gz"
    assert any("Using LIT inpainted image" in l for l in env.logs)


def test_lesion_without_inpainted_falls_back_to_native(env, fake_exec):
    env.subj.add_nifti(f"sub-{SID}/anat/sub-{SID}_lesion.nii.gz")
    _run(env, {"choice": "fastsurfer"})
    cmd = _docker_cmd(fake_exec)
    assert cmd[cmd.index("--t1") + 1] == f"/data/sub-{SID}_T1w.nii.gz"
    assert any("using native T1w" in l for l in env.logs)


def test_inpainted_ignored_without_lesion_mask(env, fake_exec):
    env.subj.add_nifti(f"sub-{SID}/anat/LIT/inpainting_volumes/inpainting_result.nii.gz")
    _run(env, {"choice": "fastsurfer"})
    cmd = _docker_cmd(fake_exec)
    assert cmd[cmd.index("--t1") + 1] == f"/data/sub-{SID}_T1w.nii.gz"


# ---- already-done detection ---------------------------------------------------

def test_fastsurfer_existing_aseg_mgz_skips_segmentation(env, fake_exec):
    _seed_done(env, "aparc.DKTatlas+aseg.deep.mgz", orig=False)
    _run(env, {"choice": "fastsurfer"})
    fake_exec.assert_not_called("deepmi/fastsurfer")
    assert any("already present" in l for l in env.logs)


def test_fastsurfer_nii_aseg_does_not_count(env, fake_exec):
    env.mri.mkdir(parents=True)
    (env.mri / "aparc+aseg.nii.gz").touch()
    _run(env, {"choice": "fastsurfer"})
    fake_exec.assert_called("deepmi/fastsurfer")


def test_synthseg_mgz_aseg_does_not_count(env, fake_exec):
    _add_synth_tools(env, synthsr=False)
    _seed_done(env, "aparc+aseg.mgz", orig=False)
    _script_synth(env, fake_exec, synthsr=False)
    _run(env, {"choice": "synthseg", "inputs": {"synthsegOptions": []}})
    fake_exec.assert_called("SynthSeg_predict.py")


def test_synthseg_nii_aseg_skips_segmentation(env, fake_exec):
    _add_synth_tools(env)
    _seed_done(env, "aparc+aseg_space-native.nii.gz", orig=False)
    _run(env, {"choice": "synthseg"})
    fake_exec.assert_not_called("SynthSeg_predict.py")
    fake_exec.assert_not_called("SynthSR")


# ---- SynthSeg branch ----------------------------------------------------------

def _script_synth(env, fake_exec, synthsr=True):
    out_seg = env.mri / "aparc+aseg_space-native.nii.gz"
    if synthsr:
        fake_exec.script("predict_command_line.py",
                         creates=[env.mri / f"sub-{SID}_T1w.nii_synth.nii.gz"])
    fake_exec.script("SynthSeg_predict.py", creates=[out_seg])
    return out_seg


def test_synthseg_with_synthsr_commands(env, fake_exec):
    py = _add_synth_tools(env)
    out_seg = _script_synth(env, fake_exec)
    _run(env, {"choice": "synthseg", "inputs": {"synthsegOptions": ["useSynthSR"]}})
    t1 = env.sp.native_anat / f"sub-{SID}_T1w.nii.gz"
    synth_out = env.mri / f"sub-{SID}_T1w.nii_synth.nii.gz"
    sr = fake_exec.assert_called("predict_command_line.py")
    assert sr.cmd == [str(py), str(env.tools["SynthSR"] / "scripts/predict_command_line.py"),
                      str(t1), str(synth_out), "--cpu", "--threads", str(CORES)]
    assert sr.cwd == str(env.tools["SynthSR"])
    seg = fake_exec.assert_called("SynthSeg_predict.py")
    assert seg.cmd == [str(py), str(env.tools["SynthSeg"] / "scripts/commands/SynthSeg_predict.py"),
                       "--i", str(synth_out), "--o", str(out_seg), "--cpu", "--parc",
                       "--threads", str(CORES)]
    assert seg.cwd == str(env.tools["SynthSeg"])
    assert fake_exec.calls.index(sr) < fake_exec.calls.index(seg)
    fake_exec.assert_not_called("deepmi/fastsurfer")
    fake_exec.assert_not_called("--gpus")


def test_synthseg_default_disables_synthsr_when_no_inputs(env, fake_exec):
    _add_synth_tools(env)
    _script_synth(env, fake_exec)
    _run(env, {"choice": "synthseg"})
    fake_exec.assert_not_called("predict_command_line.py")


def test_synthseg_empty_options_disables_synthsr(env, fake_exec):
    _add_synth_tools(env, synthsr=False)
    out_seg = _script_synth(env, fake_exec, synthsr=False)
    _run(env, {"choice": "synthseg", "inputs": {"synthsegOptions": []}})
    fake_exec.assert_not_called("predict_command_line.py")
    seg = fake_exec.assert_called("SynthSeg_predict.py")
    t1 = env.sp.native_anat / f"sub-{SID}_T1w.nii.gz"
    assert seg.cmd[seg.cmd.index("--i") + 1] == str(t1)
    assert seg.cmd[seg.cmd.index("--o") + 1] == str(out_seg)
    assert any("Skipping SynthSR" in l for l in env.logs)


def test_synthseg_legacy_use_synthsr_false(env, fake_exec):
    _add_synth_tools(env, synthsr=False)
    _script_synth(env, fake_exec, synthsr=False)
    _run(env, {"choice": "synthseg", "inputs": {"useSynthSR": False}})
    fake_exec.assert_not_called("predict_command_line.py")


def test_synthseg_postprocessing_commands_in_order(env, fake_exec):
    _add_synth_tools(env, synthsr=False)
    out_seg = _script_synth(env, fake_exec, synthsr=False)
    _run(env, {"choice": "synthseg", "inputs": {"synthsegOptions": []}})
    lines = [c.cmd for c in fake_exec.calls if c.cmd[0] in ("mrcalc", "gunzip")]
    nocsf = str(env.mri / "aparc+aseg_nocsf.nii.gz")
    zero = str(env.mri / "aparc+aseg_nocsf_zero.nii.gz")
    wm = str(env.mri / "wmparc.nii.gz")
    assert lines == [
        ["mrcalc", str(out_seg), "24", "-eq", nocsf, "-force"],
        ["mrcalc", "1", nocsf, "-sub", zero, "-force"],
        ["mrcalc", str(out_seg), zero, "-mul", str(out_seg), "-force"],
        ["mrcalc", str(out_seg), "2", "-eq", wm, "-force"],
        ["mrcalc", str(out_seg), "41", "-eq", wm, "-add", wm, "-force"],
        ["gunzip", "-kf", str(out_seg)],
        ["gunzip", "-kf", wm],
    ]


def test_synthseg_cleans_temp_files(env, fake_exec):
    _add_synth_tools(env, synthsr=False)
    _script_synth(env, fake_exec, synthsr=False)
    fake_exec.script("24 -eq", creates=[env.mri / "aparc+aseg_nocsf.nii.gz"])
    fake_exec.script("mrcalc 1 ", creates=[env.mri / "aparc+aseg_nocsf_zero.nii.gz"])
    _run(env, {"choice": "synthseg", "inputs": {"synthsegOptions": []}})
    assert not (env.mri / "aparc+aseg_nocsf.nii.gz").exists()
    assert not (env.mri / "aparc+aseg_nocsf_zero.nii.gz").exists()


def test_synthseg_tool_missing_raises(env, fake_exec):
    with pytest.raises(RuntimeError, match="SynthSeg not found"):
        _run(env, {"choice": "synthseg"})
    assert fake_exec.calls == []


def test_synthseg_script_missing_raises(env, fake_exec):
    root = env.tmp / "tools" / "SynthSeg"
    root.mkdir(parents=True)
    env.tools["SynthSeg"] = root
    with pytest.raises(RuntimeError, match="SynthSeg script not found"):
        _run(env, {"choice": "synthseg"})
    assert fake_exec.calls == []


def test_synthsr_missing_raises_when_enabled(env, fake_exec):
    _add_synth_tools(env, synthsr=False)
    with pytest.raises(RuntimeError, match="SynthSR not found"):
        _run(env, {"choice": "synthseg", "inputs": {"synthsegOptions": ["useSynthSR"]}})
    assert fake_exec.calls == []


def test_synthsr_script_missing_raises(env, fake_exec):
    _add_synth_tools(env, synthsr=False)
    root = env.tmp / "tools" / "SynthSR"
    root.mkdir(parents=True)
    env.tools["SynthSR"] = root
    with pytest.raises(RuntimeError, match="SynthSR script not found"):
        _run(env, {"choice": "synthseg", "inputs": {"synthsegOptions": ["useSynthSR"]}})


def test_synthsr_output_not_produced_raises(env, fake_exec):
    _add_synth_tools(env)
    with pytest.raises(RuntimeError, match="SynthSR output not produced"):
        _run(env, {"choice": "synthseg", "inputs": {"synthsegOptions": ["useSynthSR"]}})
    fake_exec.assert_not_called("SynthSeg_predict.py")


def test_synthseg_output_not_produced_raises(env, fake_exec):
    _add_synth_tools(env, synthsr=False)
    with pytest.raises(RuntimeError, match="SynthSeg failed to produce"):
        _run(env, {"choice": "synthseg", "inputs": {"synthsegOptions": []}})
    fake_exec.assert_not_called("mrcalc")


def test_synthseg_never_needs_docker_or_license(env, fake_exec, monkeypatch):
    def boom():
        raise AssertionError("license must not be required for SynthSeg")
    monkeypatch.setattr(sbs, "require_freesurfer_license", boom)
    fake_exec.which_missing.add("docker")
    _add_synth_tools(env, synthsr=False)
    _script_synth(env, fake_exec, synthsr=False)
    _run(env, {"choice": "synthseg", "inputs": {"synthsegOptions": []}})
    fake_exec.assert_called("SynthSeg_predict.py")


def test_resolve_python_prefers_ml_env(env, fake_exec):
    py = _add_synth_tools(env, synthsr=False)
    _script_synth(env, fake_exec, synthsr=False)
    _run(env, {"choice": "synthseg", "inputs": {"synthsegOptions": []}})
    assert fake_exec.assert_called("SynthSeg_predict.py").cmd[0] == str(py)
    assert any("managed ml interpreter" in l for l in env.logs)


def test_resolve_python_venv_fallback(env, fake_exec):
    _add_synth_tools(env, synthsr=False)
    env.tp.envs.clear()
    venv_py = env.tools["SynthSeg"] / ".venv/bin/python"
    venv_py.parent.mkdir(parents=True)
    venv_py.touch()
    _script_synth(env, fake_exec, synthsr=False)
    _run(env, {"choice": "synthseg", "inputs": {"synthsegOptions": []}})
    assert fake_exec.assert_called("SynthSeg_predict.py").cmd[0] == str(venv_py)


def test_resolve_python_root_bin_fallback(env, fake_exec):
    _add_synth_tools(env, synthsr=False)
    env.tp.envs.clear()
    py = env.tools["SynthSeg"] / "bin/python3"
    py.parent.mkdir(parents=True)
    py.touch()
    _script_synth(env, fake_exec, synthsr=False)
    _run(env, {"choice": "synthseg", "inputs": {"synthsegOptions": []}})
    assert fake_exec.assert_called("SynthSeg_predict.py").cmd[0] == str(py)


def test_resolve_python_path_fallback(env, fake_exec):
    _add_synth_tools(env, synthsr=False)
    env.tp.envs.clear()
    _script_synth(env, fake_exec, synthsr=False)
    _run(env, {"choice": "synthseg", "inputs": {"synthsegOptions": []}})
    assert fake_exec.assert_called("SynthSeg_predict.py").cmd[0] == "/usr/bin/python3"


def test_resolve_python_none_found_raises(env, fake_exec):
    _add_synth_tools(env, synthsr=False)
    env.tp.envs.clear()
    fake_exec.which_missing.update({"python3", "python"})
    with pytest.raises(RuntimeError, match="No Python interpreter found"):
        _run(env, {"choice": "synthseg", "inputs": {"synthsegOptions": []}})


# ---- registration: ANTs ---------------------------------------------------------

def test_ants_registration_commands(env, fake_exec):
    _seed_done(env)
    t1 = _preproc_t1(env)
    native = env.sp.native_anat / f"sub-{SID}_T1w.nii.gz"
    q = env.sp.transformations / "qsiprep_to_fs"
    n = env.sp.transformations / "native_to_fs"
    fs_anat = env.mri / "orig.mgz"
    fake_exec.strict = True
    fake_exec.script("antsRegistrationSyNQuick.sh")
    fake_exec.script("warpinit")
    fake_exec.script("warpcorrect")
    fake_exec.script("antsApplyTransforms")
    _run(env, {"choice": "fastsurfer"})
    reg = [c for c in fake_exec.calls if "antsRegistrationSyNQuick.sh" in c.line]
    assert [c.cmd for c in reg] == [
        ["antsRegistrationSyNQuick.sh", "-d", "3", "-f", str(fs_anat), "-m", str(t1),
         "-o", str(q / "output"), "-t", "a", "-n", str(CORES)],
        ["antsRegistrationSyNQuick.sh", "-d", "3", "-f", str(fs_anat), "-m", str(native),
         "-o", str(n / "output"), "-t", "a", "-n", str(CORES)],
    ]
    wi = fake_exec.assert_called("warpinit")
    assert wi.cmd == ["warpinit", str(fs_anat), "inverse_warp-[].nii.gz"]
    assert wi.cwd == str(q)
    wc = fake_exec.assert_called("warpcorrect")
    assert wc.cmd == ["warpcorrect", "inverse_mrtrix_warp-[].nii.gz",
                      "final_warp_corrected.nii.gz", "-marker", "2147483647"]
    assert wc.cwd == str(q)
    # no segmentation container run
    fake_exec.assert_not_called("docker")


def test_ants_inverse_warp_components_applied_and_cleaned(env, fake_exec):
    _seed_done(env)
    t1 = _preproc_t1(env)
    q = env.sp.transformations / "qsiprep_to_fs"
    comps = [q / f"inverse_warp-{i}.nii.gz" for i in range(3)]
    fake_exec.script("warpinit", creates=comps)
    fake_exec.script("warpcorrect")
    fake_exec.script("antsRegistrationSyNQuick.sh")
    mat = q / "output0GenericAffine.mat"
    _run(env, {"choice": "fastsurfer"})
    applies = [c.cmd for c in fake_exec.calls
               if c.cmd[0] == "antsApplyTransforms" and "Linear" in c.cmd]
    assert applies == [
        ["antsApplyTransforms", "-d", "3", "-i", str(comps[i]), "-r", str(t1),
         "-t", f"[{mat},1]", "-o", str(q / f"inverse_mrtrix_warp-{i}.nii.gz"), "-n", "Linear"]
        for i in range(3)
    ]
    # intermediate inverse_* files removed afterwards
    assert list(q.glob("inverse_*.nii.gz")) == []


def test_ants_aseg_projected_to_qsiprep_and_native(env, fake_exec):
    _seed_done(env, "aparc+aseg.mgz")
    t1 = _preproc_t1(env)
    native = env.sp.native_anat / f"sub-{SID}_T1w.nii.gz"
    q = env.sp.transformations / "qsiprep_to_fs"
    n = env.sp.transformations / "native_to_fs"
    aseg = env.mri / "aparc+aseg.mgz"
    fake_exec.script("-o " + str(q / "output"), creates=[q / "output0GenericAffine.mat"])
    fake_exec.script("-o " + str(n / "output"), creates=[n / "output0GenericAffine.mat"])
    _run(env, {"choice": "fastsurfer"})
    out_q = env.sp.processed / "preprocessing" / "anat" / f"sub-{SID}_desc-parcellations.nii.gz"
    out_n = env.sp.native_anat / f"sub-{SID}_parcellations.nii"
    cmds = [c.cmd for c in fake_exec.calls
            if c.cmd[0] == "antsApplyTransforms" and "NearestNeighbor" in c.cmd]
    assert cmds == [
        ["antsApplyTransforms", "-d", "3", "-i", str(aseg), "-r", str(t1),
         "-t", f"[{q / 'output0GenericAffine.mat'},1]", "-o", str(out_q), "-n", "NearestNeighbor"],
        ["antsApplyTransforms", "-d", "3", "-i", str(aseg), "-r", str(native),
         "-t", f"[{n / 'output0GenericAffine.mat'},1]", "-o", str(out_n), "-n", "NearestNeighbor"],
    ]


def test_ants_existing_transforms_skip_registration(env, fake_exec):
    _seed_done(env)
    _preproc_t1(env)
    for d in ("qsiprep_to_fs", "native_to_fs"):
        p = env.sp.transformations / d / "output0GenericAffine.mat"
        p.parent.mkdir(parents=True, exist_ok=True)
        p.touch()
    _run(env, {"choice": "fastsurfer"})
    fake_exec.assert_not_called("antsRegistrationSyNQuick.sh")
    fake_exec.assert_not_called("warpinit")
    assert any("QSIPrep-to-Freesurfer transformations already exist" in l for l in env.logs)
    assert any("Native-to-Freesurfer transformations already exist" in l for l in env.logs)


def test_existing_parcellation_outputs_not_recomputed(env, fake_exec):
    _seed_done(env)
    _preproc_t1(env)
    for d in ("qsiprep_to_fs", "native_to_fs"):
        p = env.sp.transformations / d / "output0GenericAffine.mat"
        p.parent.mkdir(parents=True, exist_ok=True)
        p.touch()
    out_q = env.sp.processed / "preprocessing" / "anat" / f"sub-{SID}_desc-parcellations.nii.gz"
    out_q.parent.mkdir(parents=True, exist_ok=True)
    out_q.touch()
    (env.sp.native_anat / f"sub-{SID}_parcellations.nii").touch()
    _run(env, {"choice": "fastsurfer"})
    fake_exec.assert_not_called("NearestNeighbor")


def test_registration_skipped_without_freesurfer_anat(env, fake_exec):
    _seed_done(env, orig=False)  # neither orig.mgz nor native.mgz
    _preproc_t1(env)
    _run(env, {"choice": "fastsurfer"})
    fake_exec.assert_not_called("antsRegistrationSyNQuick.sh")
    assert any("FreeSurfer anatomical not found – skipping QSIPrep->FS" in l for l in env.logs)
    assert any("FreeSurfer anatomical not found – skipping native->FS" in l for l in env.logs)


def test_native_mgz_used_when_no_orig(env, fake_exec):
    _seed_done(env, orig=False)
    (env.mri / "native.mgz").touch()
    t1 = _preproc_t1(env)
    _run(env, {"choice": "fastsurfer"})
    reg = fake_exec.assert_called("antsRegistrationSyNQuick.sh").cmd
    assert reg[reg.index("-f") + 1] == str(env.mri / "native.mgz")
    assert reg[reg.index("-m") + 1] == str(t1)


def test_qsiprep_structural_missing_skips_only_qsiprep(env, fake_exec):
    _seed_done(env)  # no preproc T1
    _run(env, {"choice": "fastsurfer"})
    assert any("QSIPrep structural not found" in l for l in env.logs)
    regs = fake_exec.find("antsRegistrationSyNQuick.sh")
    assert len(regs) == 1 and str(env.sp.transformations / "native_to_fs") in regs[0].line
    assert any("Missing QSIPrep->FS transform or structural" in l for l in env.logs)


def test_native_anat_missing_skips_native_registration(env, fake_exec):
    _seed_done(env)
    (env.sp.native_anat / f"sub-{SID}_T1w.nii.gz").unlink()
    _preproc_t1(env)
    # lesion/native paths: the segmentation was seeded so no docker needed
    _run(env, {"choice": "fastsurfer"})
    assert any("Native anatomical not found" in l for l in env.logs)
    regs = fake_exec.find("antsRegistrationSyNQuick.sh")
    assert len(regs) == 1 and "qsiprep_to_fs" in regs[0].line


def test_no_aseg_warns_and_skips_projection(env, fake_exec):
    _seed_done(env, "brain.mgz")  # orig.mgz present but no aparc+aseg
    # brain.mgz has no 'aseg' -> segmentation not "done"; provide an aseg-only file instead
    (env.mri / "aseg.mgz").touch()
    _preproc_t1(env)
    _run(env, {"choice": "fastsurfer"})
    assert any("Aseg deep file not found" in l for l in env.logs)
    fake_exec.assert_not_called("NearestNeighbor")


# ---- cancellation -------------------------------------------------------------------

def test_cancelled_run_raises(env, fake_exec):
    import app.core as core
    core.RUN_CANCEL["segrun1234567"] = True
    fake_exec.script("deepmi/fastsurfer", stdout="starting\n")
    with pytest.raises(RuntimeError, match="Cancelled"):
        _run(env, {"choice": "fastsurfer"})
    assert env.progress[-1] != 100


# ---- parameters ---------------------------------------------------------------
import json as _json

from app.core import get_module_options
from app.modules.params import read_params_hash, resolve_params

FS_DEFAULT_TAIL = ["--no_cereb", "--no_hypothal", "--threads", str(CORES), "--vox_size", "1.0"]


def test_fastsurfer_zero_diff_argv(env, fake_exec):
    _run(env, {"choice": "fastsurfer", "inputs": {"fastsurferOptions": ["skipSurface"]}, "params": {}})
    cmd = _docker_cmd(fake_exec)
    assert "deepmi/fastsurfer:latest" in cmd
    assert cmd[cmd.index("--allow_root") + 1:] == FS_DEFAULT_TAIL + ["--seg_only"]


def test_fastsurfer_params_in_argv(env, fake_exec):
    _run(env, {"choice": "fastsurfer", "inputs": {"fastsurferOptions": ["skipSurface"]},
               "params": {"atlas_3t": True, "vox_size": "0.8", "no_cereb": False, "no_hypothal": False,
                          "device": "cpu", "image_tag": "cuda-v2.4.2"}})
    cmd = _docker_cmd(fake_exec)
    assert "deepmi/fastsurfer:cuda-v2.4.2" in cmd and "deepmi/fastsurfer:latest" not in cmd
    assert "--no_cereb" not in cmd and "--no_hypothal" not in cmd
    assert cmd[cmd.index("--vox_size") + 1] == "0.8"
    assert cmd[-4:] == ["--seg_only", "--3T", "--device", "cpu"]


def test_fastsurfer_device_auto_emits_no_flag(env, fake_exec):
    _run(env, {"choice": "fastsurfer", "params": {"device": "auto"}})
    assert "--device" not in _docker_cmd(fake_exec)


def test_fastsurfer_invalid_params_fall_back(env, fake_exec):
    _run(env, {"choice": "fastsurfer", "params": {"device": "mps", "image_tag": "evil; rm"}})
    cmd = _docker_cmd(fake_exec)
    assert "--device" not in cmd and "deepmi/fastsurfer:latest" in cmd


def test_synthseg_zero_diff_and_params(env, fake_exec):
    py = _add_synth_tools(env, synthsr=False)
    out_seg = _script_synth(env, fake_exec, synthsr=False)
    t1 = env.sp.native_anat / f"sub-{SID}_T1w.nii.gz"
    base = [str(py), str(env.tools["SynthSeg"] / "scripts/commands/SynthSeg_predict.py"),
            "--i", str(t1), "--o", str(out_seg), "--cpu"]
    _run(env, {"choice": "synthseg", "inputs": {"synthsegOptions": []}})
    assert fake_exec.assert_called("SynthSeg_predict.py").cmd == base + ["--parc", "--threads", str(CORES)]


def test_synthseg_flags(env, fake_exec):
    py = _add_synth_tools(env, synthsr=False)
    _script_synth(env, fake_exec, synthsr=False)
    _run(env, {"choice": "synthseg", "inputs": {"synthsegOptions": []},
               "params": {"robust": True, "parc": False, "save_volumes": True, "save_qc": True}})
    cmd = fake_exec.assert_called("SynthSeg_predict.py").cmd
    assert "--parc" not in cmd and "--robust" in cmd
    assert cmd[cmd.index("--vol") + 1] == str(env.mri / "synthseg_volumes.csv")
    assert cmd[cmd.index("--qc") + 1] == str(env.mri / "synthseg_qc.csv")
    assert cmd[-2:] == ["--threads", str(CORES)]


def test_params_not_leaking_between_frameworks():
    fs = resolve_params("segmentBrainStructures", {"choice": "fastsurfer", "params": {"robust": True}})
    assert "robust" not in fs.values and fs.non_defaults == {}


def test_sidecar_written_after_fastsurfer_run(env, fake_exec):
    _run(env, {"choice": "fastsurfer", "params": {"atlas_3t": True, "image_tag": "cuda-v2.5.4"}})
    side = _json.loads((env.mri / "params.json").read_text())
    assert side["tool"] == "fastsurfer" and side["image"] == "deepmi/fastsurfer:cuda-v2.5.4"
    assert side["status"] == "complete" and side["non_defaults"] == {"atlas_3t": True, "image_tag": "cuda-v2.5.4"}
    assert any("Non-default segmentBrainStructures parameters" in l for l in env.logs)


def test_failed_run_leaves_incomplete(env, fake_exec):
    fake_exec.script("deepmi/fastsurfer", returncode=1)
    with pytest.raises(RuntimeError):
        _run(env, {"choice": "fastsurfer"})
    assert read_params_hash(env.mri) == "incomplete"


def test_existing_output_no_sidecar_defaults_skips(env, fake_exec):
    _seed_done(env)
    _run(env, {"choice": "fastsurfer", "params": {}})
    fake_exec.assert_not_called("deepmi/fastsurfer")


def test_existing_output_no_sidecar_non_default_reruns(env, fake_exec):
    _seed_done(env)
    _run(env, {"choice": "fastsurfer", "params": {"atlas_3t": True}})
    assert "--3T" in _docker_cmd(fake_exec)


def test_same_hash_skips_changed_hash_reruns_and_clears_parcellations(env, fake_exec):
    _run(env, {"choice": "fastsurfer", "params": {"atlas_3t": True}})
    (env.mri / "aseg.mgz").touch()
    parc = env.sp.processed / "preprocessing" / "anat" / f"sub-{SID}_desc-parcellations.nii.gz"
    parc.parent.mkdir(parents=True, exist_ok=True)
    parc.touch()
    fake_exec.calls.clear()
    _run(env, {"choice": "fastsurfer", "params": {"atlas_3t": True}})
    fake_exec.assert_not_called("deepmi/fastsurfer")
    assert parc.exists()
    _run(env, {"choice": "fastsurfer", "params": {"atlas_3t": False}})
    assert "--3T" not in _docker_cmd(fake_exec)
    assert not parc.exists()
    assert any("re-running" in l for l in env.logs)


def test_device_change_does_not_rerun(env, fake_exec):
    _run(env, {"choice": "fastsurfer", "params": {"device": "cpu"}})
    (env.mri / "aseg.mgz").touch()
    fake_exec.calls.clear()
    _run(env, {"choice": "fastsurfer", "params": {"device": "cuda"}})
    fake_exec.assert_not_called("deepmi/fastsurfer")


def test_schema_emitted_by_get_module_options():
    res = get_module_options("segmentBrainStructures", None)
    params = {i["name"]: i for i in res["inputs"] if i.get("kind") == "param"}
    assert params["image_tag"]["tier"] == "expert" and params["image_tag"]["default"] == "latest"
    assert params["vox_size"]["visibleWhen"] == {"field": "choice", "equals": "fastsurfer"}
    assert params["robust"]["visibleWhen"] == {"field": "choice", "equals": "synthseg"}
    assert any(i["name"] == "fastsurferOptions" for i in res["inputs"])


def test_fastsurfer_full_run_requires_surfaces_to_count_as_done(env, fake_exec):
    _seed_done(env)  # volumes only (a --seg_only run)
    _run(env, {"choice": "fastsurfer", "inputs": {"fastsurferOptions": []}})
    cmd = fake_exec.assert_called("deepmi/fastsurfer").cmd
    assert "--seg_only" not in cmd


def test_fastsurfer_surfaces_present_skips_full_run(env, fake_exec):
    _seed_done(env)
    from app.modules.params import resolve_params
    from app.modules import segment_brain_structures as sbs
    base = resolve_params("segmentBrainStructures", {"choice": "fastsurfer"})
    full = sbs._with_input_flags(base, "fastsurfer", False, False)
    surf = env.mri.parent / "surf"
    surf.mkdir()
    for n in ("lh.white", "rh.white", "lh.pial", "rh.pial"):
        (surf / n).touch()
    (env.mri / "params.json").write_text('{"status": "complete", "hash": "%s"}' % full.hash)
    _run(env, {"choice": "fastsurfer", "inputs": {"fastsurferOptions": []}})
    fake_exec.assert_not_called("deepmi/fastsurfer")
