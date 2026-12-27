"""Tests for app.modules.reconstruction (QSIRecon via Docker + post-processing)."""
import pytest

import app.modules.reconstruction as rec
from app.modules import MODULE_EXECUTORS

THREADS = 3
RUN_ID = "abcdef1234567890"
MRTRIX = "mrtrix_singleshell_ss3t_noACT"
IMAGE = "pennlinc/qsirecon:1.0.1"


@pytest.fixture
def env(fake_exec, fake_subject, monkeypatch, tmp_path):
    lic = tmp_path / "license.txt"
    lic.write_text("x")
    monkeypatch.setattr(rec, "get_safe_thread_count", lambda: THREADS)
    monkeypatch.setattr(rec, "resolve_freesurfer_license", lambda: lic)
    fake_subject.add_nifti("processed/preprocessing/sub-subj-001_desc-preproc_dwi.nii.gz", (4, 4, 4, 7))
    progress = []
    ctx = {"run_id": RUN_ID, "set_progress": progress.append, "_progress": progress}
    return fake_subject, [], ctx, lic


def _run(env, choice=MRTRIX, ctx=True):
    subj, logs, c, _ = env
    opts = {"choice": choice} if choice else None
    return rec.run_reconstruction(subj.paths, logs.append, opts, c if ctx else None)


def _docker(fake_exec):
    return fake_exec.assert_called(IMAGE).cmd


def test_registered_executor():
    assert MODULE_EXECUTORS["reconstruction"] is rec.run_reconstruction


def test_mrtrix_docker_command_cpu(env, fake_exec):
    subj, logs, _, lic = env
    _run(env)
    cmd = _docker(fake_exec)
    assert cmd[:2] == ["docker", "run"]
    assert "--gpus" not in cmd
    assert cmd[cmd.index("--name") + 1] == f"meridian_recon_subj-001_{RUN_ID[:8]}"
    assert f"{subj.root / 'processed' / 'preprocessing'}:/input:ro" in cmd
    assert f"{rec.RECON_DIR / 'algorithms' / (MRTRIX + '.yaml')}:/recon.yaml:ro" in cmd
    assert f"{subj.root / 'processed' / MRTRIX}:/output" in cmd
    assert f"{subj.root / 'processed' / 'tmp'}:/scratch" in cmd
    assert f"{lic}:/opt/freesurfer/license.txt:ro" in cmd
    i = cmd.index(IMAGE)
    assert cmd[i + 1:i + 4] == ["/input", "/output", "participant"]
    assert cmd[cmd.index("--recon-spec") + 1] == "/recon.yaml"
    assert "--atlases" in cmd
    assert any("No NVIDIA GPU" in line for line in logs)


def test_dsi_studio_gqi_choice_uses_its_yaml_and_output_dir(env, fake_exec):
    subj, _, _, _ = env
    _run(env, choice="dsi_studio_gqi")
    cmd = _docker(fake_exec)
    assert f"{rec.RECON_DIR / 'algorithms' / 'dsi_studio_gqi.yaml'}:/recon.yaml:ro" in cmd
    assert f"{subj.root / 'processed' / 'dsi_studio_gqi'}:/output" in cmd
    # tensor metrics are mrtrix-only
    for tool in ("dwi2tensor", "tensor2metric", "fod2dec"):
        fake_exec.assert_not_called(tool)


def test_algorithm_option_key_is_accepted(env, fake_exec):
    subj, logs, ctx, _ = env
    rec.run_reconstruction(subj.paths, logs.append, {"algorithm": "dsi_studio_gqi"}, ctx)
    assert "dsi_studio_gqi.yaml:/recon.yaml:ro" in " ".join(_docker(fake_exec))


def test_unknown_algorithm_raises_before_any_command(env, fake_exec):
    with pytest.raises(RuntimeError, match="Algorithm configuration not found"):
        _run(env, choice="nonexistent_algo")
    assert fake_exec.calls == []


def test_default_algorithm_without_freesurfer_is_noact(env, fake_exec):
    _run(env, choice=None)
    assert f"{MRTRIX}.yaml:/recon.yaml:ro" in " ".join(_docker(fake_exec))


def test_default_algorithm_with_freesurfer_is_act_and_mounts_fs(env, fake_exec):
    subj, _, _, _ = env
    fs = subj.root / "derivatives" / "freesurfer"
    fs.mkdir(parents=True)
    (fs / "aparc+aseg.mgz").touch()
    _run(env, choice=None)
    cmd = _docker(fake_exec)
    assert "mrtrix_singleshell_ss3t_ACT-hsvs.yaml:/recon.yaml:ro" in " ".join(cmd)
    assert f"{fs}:/freesurfer:ro" in cmd
    assert cmd[cmd.index("--fs-subjects-dir") + 1] == "/freesurfer"


def test_no_freesurfer_no_fs_mount(env, fake_exec):
    _run(env)
    cmd = _docker(fake_exec)
    assert "--fs-subjects-dir" not in cmd
    assert not any(a.endswith(":/freesurfer:ro") for a in cmd)


def test_missing_license_omits_license_mount(env, fake_exec, monkeypatch):
    monkeypatch.setattr(rec, "resolve_freesurfer_license", lambda: None)
    _run(env)
    assert not any("license.txt" in a for a in _docker(fake_exec))


def test_gpu_flag_only_when_gpu(env, fake_exec):
    fake_exec.set_gpu(True)
    _run(env)
    cmd = _docker(fake_exec)
    i = cmd.index("--gpus")
    assert cmd[i + 1] == "all" and i < cmd.index(IMAGE)


def test_thread_flags_match_core_value(env, fake_exec):
    _run(env)
    cmd = _docker(fake_exec)
    assert cmd[cmd.index("--nthreads") + 1] == str(THREADS)
    assert cmd[cmd.index("--omp-nthreads") + 1] == str(THREADS)


def test_container_registered_and_no_ctx_name(env, fake_exec):
    import app.core as core

    core.DOCKER_CONTAINERS.pop(RUN_ID, None)
    try:
        _run(env)
        assert core.DOCKER_CONTAINERS[RUN_ID] == [f"meridian_recon_subj-001_{RUN_ID[:8]}"]
    finally:
        core.DOCKER_CONTAINERS.pop(RUN_ID, None)
    fake_exec.calls.clear()
    _run(env, ctx=False)
    cmd = _docker(fake_exec)
    assert cmd[cmd.index("--name") + 1] == "meridian_recon_subj-001"


def test_missing_preprocessing_dir_raises_before_any_command(env, fake_exec):
    import shutil

    subj, _, _, _ = env
    shutil.rmtree(subj.root / "processed" / "preprocessing")
    with pytest.raises(RuntimeError, match="Preprocessing outputs not found"):
        _run(env)
    assert fake_exec.calls == []


def test_already_completed_skips(env, fake_exec):
    subj, logs, _, _ = env
    p = subj.root / "processed" / MRTRIX / "d" / "ifod2_streamlines.tck"
    p.parent.mkdir(parents=True)
    p.touch()
    _run(env)
    assert fake_exec.calls == []
    assert any("already present" in line for line in logs)


def test_dwimap_fib_counts_as_completed(env, fake_exec):
    subj, _, _, _ = env
    p = subj.root / "processed" / "dsi_studio_gqi" / "dwimap.fib.gz"
    p.parent.mkdir(parents=True)
    p.touch()
    _run(env, choice="dsi_studio_gqi")
    assert fake_exec.calls == []


def test_docker_missing_is_clear_error(env, fake_exec, monkeypatch):
    """Without docker the Popen of 'docker' fails with FileNotFoundError -> clear RuntimeError.

    Reconstruction has no shutil.which fallback; the failure comes from run_cmd.
    """
    fake_exec.which_missing.add("docker")
    import subprocess

    def popen(args, *a, **k):
        raise FileNotFoundError(args[0])

    monkeypatch.setattr(subprocess, "Popen", popen)
    with pytest.raises(RuntimeError, match="Required tool 'docker' was not found"):
        _run(env)


def test_docker_failure_raises_and_logs(env, fake_exec):
    subj, logs, _, _ = env
    fake_exec.script(IMAGE, returncode=125, stdout="no such image\n")
    with pytest.raises(RuntimeError, match=r"Command failed \(125\): docker run"):
        _run(env)
    assert any(line.startswith("$ docker run") for line in logs)
    assert "no such image" in logs
    assert not any("completed successfully" in line for line in logs)
    assert len(fake_exec.calls) == 1


def _full_mrtrix_setup(subj, fake_exec):
    """Script qsirecon so it produces derivatives/dwi and the files post-processing needs."""
    subj.add_nifti(
        "processed/preprocessing/sub-subj-001_desc-preproc_T1w.nii.gz"
    )
    dwi_dir = subj.root / "processed" / "preprocessing"
    (dwi_dir / "sub-subj-001_dwi.b").write_text("0 0 1 0\n")
    fod = (
        subj.root / "processed" / MRTRIX / "derivatives" / "sub-subj-001_model-ss3t_param-fod_label-WM_dwimap.nii.gz"
    )
    deriv_dwi = subj.root / "processed" / MRTRIX / "derivatives" / "dwi"
    fake_exec.script(IMAGE, creates=[fod, deriv_dwi / "marker.nii.gz"])
    deriv_dwi.mkdir(parents=True, exist_ok=True)
    return deriv_dwi


def test_mrtrix_happy_path_tensor_metrics_and_dec(env, fake_exec):
    subj, logs, ctx, _ = env
    deriv = _full_mrtrix_setup(subj, fake_exec)
    fake_exec.script("dwi2tensor", creates=[deriv / "sub-subj-001_desc-tensor_scalar.mif.gz"])
    fake_exec.script("fod2dec", creates=[deriv / "scalar_dec.nii.gz"])
    _run(env)
    tensor = deriv / "sub-subj-001_desc-tensor_scalar.mif.gz"
    d = fake_exec.assert_called("dwi2tensor").cmd
    assert d[0] == "dwi2tensor"
    assert d[1] == "-grad" and d[2].endswith("sub-subj-001_dwi.b")
    assert d[4] == str(tensor) and "-force" in d
    metrics = [c.cmd for c in fake_exec.calls if c.cmd[0] == "tensor2metric"]
    assert [m[2] for m in metrics] == ["-fa", "-ad", "-rd", "-adc"]
    assert all(m[1] == str(tensor) and "-mask" not in m for m in metrics)
    dec = fake_exec.assert_called("fod2dec").cmd
    assert dec[1].endswith("param-fod_label-WM_dwimap.nii.gz")
    assert dec[dec.index("-contrast") + 1].endswith("desc-preproc_T1w.nii.gz")
    assert dec[-2] == str(deriv / "scalar_dec.nii.gz")
    assert any("DEC intent_code set" in line for line in logs)
    assert any(f"DWI derivatives folder: {deriv}" in line for line in logs)
    assert logs[-1] == "Reconstruction completed successfully"
    assert ctx["_progress"] == [10, 40, 70, 90, 100]
    assert not (subj.root / "processed" / "tmp").exists()


def test_inlier_mask_inserted_into_tensor2metric(env, fake_exec):
    subj, _, _, _ = env
    deriv = _full_mrtrix_setup(subj, fake_exec)
    mask = subj.root / "processed" / "sub-subj-001_inliermask.nii.gz"
    mask.touch()
    fake_exec.script("dwi2tensor", creates=[deriv / "sub-subj-001_desc-tensor_scalar.mif.gz"])
    _run(env)
    m = [c.cmd for c in fake_exec.calls if c.cmd[0] == "tensor2metric"][0]
    assert m[1:3] == ["-mask", str(mask)]


def test_tensor_failure_is_warning_not_error(env, fake_exec):
    subj, logs, _, _ = env
    _full_mrtrix_setup(subj, fake_exec)
    fake_exec.script("dwi2tensor", returncode=1)
    _run(env)
    assert any("Tensor computation failed" in line for line in logs)
    fake_exec.assert_not_called("tensor2metric")
    assert any("Tensor file not present" in line for line in logs)
    assert logs[-1] == "Reconstruction completed successfully"


def test_missing_gradient_file_skips_tensor(env, fake_exec):
    subj, logs, _, _ = env
    _run(env)
    fake_exec.assert_not_called("dwi2tensor")
    assert any("Gradient file not found" in line for line in logs)
    assert any("Skipping DEC map" in line for line in logs)
    assert any("DWI folder not found" in line for line in logs)


def test_missing_preproc_dwi_skips_metrics(env, fake_exec):
    subj, logs, _, _ = env
    (subj.root / "processed/preprocessing/sub-subj-001_desc-preproc_dwi.nii.gz").unlink()
    _run(env)
    assert any("Cannot find preprocessed DWI" in line for line in logs)
    fake_exec.assert_not_called("dwi2tensor")
    assert logs[-1] == "Reconstruction completed successfully"


def test_dec_uses_skull_stripped_t1_when_present(env, fake_exec):
    subj, logs, _, _ = env
    _full_mrtrix_setup(subj, fake_exec)
    ss = subj.add_nifti("processed/preprocessing/sub-subj-001_desc-preproc_T1w_skull_stripped.nii.gz")
    _run(env)
    dec = fake_exec.assert_called("fod2dec").cmd
    assert dec[dec.index("-contrast") + 1] == str(ss)
    assert any("skull-stripped T1 for DEC" in line for line in logs)


def test_dec_failure_is_warning(env, fake_exec):
    subj, logs, _, _ = env
    _full_mrtrix_setup(subj, fake_exec)
    fake_exec.script("fod2dec", returncode=3)
    _run(env)
    assert any("DEC map calculation failed" in line for line in logs)


def test_dec_intent_patch_failure_is_warning(env, fake_exec):
    subj, logs, _, _ = env
    _full_mrtrix_setup(subj, fake_exec)
    # fod2dec "succeeds" but writes no output -> nib.load fails -> warning only
    _run(env)
    assert any("DEC intent patch failed" in line for line in logs)
    assert any("Direction-encoded color map calculated" in line for line in logs)


# ---- FreeSurfer parcellation conversion ----------------------------------

def _fs_setup(subj, with_transform=True):
    fs_mri = subj.root / "derivatives" / "freesurfer" / "sub-subj-001" / "mri"
    fs_mri.mkdir(parents=True)
    (fs_mri / "aparc.DKTatlas+aseg.mgz").touch()
    (fs_mri / "wmparc.mgz").touch()
    if with_transform:
        t = subj.root / "processed" / "convert_ants_to_mrtrix_transform" / "transform0GenericAffine.txt"
        t.parent.mkdir(parents=True)
        t.write_text("T")
    return fs_mri


def _lut_files(monkeypatch, tmp_path):
    cfg = tmp_path / "cfg"
    cfg.mkdir()
    (cfg / "FreeSurferColorLUT.txt").write_text("# c\n3001 wm-lh-a 1 2 3 0\n3002 wm-lh-b 1 2 3 0\n99999 skip 0 0 0 0\n")
    (cfg / "fs_default.txt").write_text("# c\n1 x ctx-lh-a\n2 y ctx-lh-b\n500 z other\nbad line\n")
    monkeypatch.setattr(rec, "CONFIG_DIR", cfg)
    return cfg


def test_parcellation_conversion_with_transform(env, fake_exec, monkeypatch, tmp_path):
    subj, logs, _, _ = env
    _fs_setup(subj)
    _lut_files(monkeypatch, tmp_path)
    seg = subj.root / "processed" / "segmentations"
    fake_exec.script("mrtransform", creates=[
        seg / "cortical/aparc.DKTatlas+aseg.prepspace.nii.gz",
        seg / "whitematter/wmparc.prepspace.nii.gz",
    ])
    _run(env)
    mt = [c.cmd for c in fake_exec.calls if c.cmd[0] == "mrtransform"]
    assert len(mt) == 2
    saved = subj.root / "processed/transformations/fs_to_qsiprep/transform0GenericAffine.txt"
    assert saved.read_text() == "T"
    assert mt[0][:5] == ["mrtransform", "-strides", "-1,-2,3", "-linear", str(saved)]
    lc = fake_exec.assert_called("labelconvert").cmd
    assert lc[0] == "labelconvert" and lc[-1] == "-force"
    cortical = [c.cmd for c in fake_exec.calls if c.cmd[0] == "mrcalc" and "ctx-lh" in c.cmd[-2]]
    assert sorted(c[2] for c in cortical) == ["1", "2"]
    wm = [c.cmd[-2] for c in fake_exec.calls if c.cmd[0] == "mrcalc" and "wm-lh" in c.cmd[-2]]
    assert sorted(w.rsplit("/", 1)[1] for w in wm) == ["wm-lh-a.nii.gz", "wm-lh-b.nii.gz"]
    assert (seg / "cortical" / ".corticalSegmentations").exists()
    assert any("Parcellations converted" in line for line in logs)


def test_parcellation_without_transform_uses_mrconvert(env, fake_exec, monkeypatch, tmp_path):
    subj, logs, _, _ = env
    _fs_setup(subj, with_transform=False)
    _lut_files(monkeypatch, tmp_path)
    _run(env)
    assert len([c for c in fake_exec.calls if c.cmd[0] == "mrconvert"]) == 2
    fake_exec.assert_not_called("mrtransform")
    assert any("attempting conversion without linear transform" in line for line in logs)
    # outputs weren't created by the fake tool -> aborts ROI extraction
    assert any("Converted parcellations missing" in line for line in logs)
    fake_exec.assert_not_called("labelconvert")


def test_parcellation_sentinel_skips(env, fake_exec):
    subj, logs, _, _ = env
    s = subj.root / "processed/segmentations/cortical/.corticalSegmentations"
    s.parent.mkdir(parents=True)
    s.touch()
    _run(env)
    assert any("already present" in line for line in logs)
    fake_exec.assert_not_called("mrtransform")


def test_parcellation_missing_freesurfer_files_warns(env, fake_exec):
    _, logs, _, _ = env
    _run(env)
    assert any("FreeSurfer parcellations not found" in line for line in logs)


def test_parcellation_mrtransform_failure_is_warning(env, fake_exec):
    subj, logs, _, _ = env
    _fs_setup(subj)
    fake_exec.script("mrtransform -strides", returncode=1)
    _run(env)
    assert any("Failed mrtransform" in line for line in logs)
    assert logs[-1] == "Reconstruction completed successfully"


def test_parcellation_missing_luts_skips_labelconvert(env, fake_exec, monkeypatch, tmp_path):
    subj, logs, _, _ = env
    _fs_setup(subj)
    monkeypatch.setattr(rec, "CONFIG_DIR", tmp_path / "empty")
    seg = subj.root / "processed" / "segmentations"
    fake_exec.script("mrtransform", creates=[
        seg / "cortical/aparc.DKTatlas+aseg.prepspace.nii.gz",
        seg / "whitematter/wmparc.prepspace.nii.gz",
    ])
    _run(env)
    assert any("LUT files missing" in line for line in logs)
    fake_exec.assert_not_called("labelconvert")


def _parcellation_ready(env, fake_exec, monkeypatch, tmp_path):
    subj = env[0]
    _fs_setup(subj)
    _lut_files(monkeypatch, tmp_path)
    seg = subj.root / "processed" / "segmentations"
    fake_exec.script("mrtransform", creates=[
        seg / "cortical/aparc.DKTatlas+aseg.prepspace.nii.gz",
        seg / "whitematter/wmparc.prepspace.nii.gz",
    ])
    return seg / "cortical" / ".corticalSegmentations"


def test_sentinel_not_touched_when_a_cortical_roi_fails(env, fake_exec, monkeypatch, tmp_path):
    sentinel = _parcellation_ready(env, fake_exec, monkeypatch, tmp_path)
    fake_exec.script("mrcalc", returncode=1)
    _run(env)
    assert not sentinel.exists()


def test_sentinel_not_touched_when_labelconvert_fails(env, fake_exec, monkeypatch, tmp_path):
    sentinel = _parcellation_ready(env, fake_exec, monkeypatch, tmp_path)
    fake_exec.script("labelconvert", returncode=1)
    _run(env)
    assert not sentinel.exists()
    assert not [c for c in fake_exec.calls if c.cmd[0] == "mrcalc" and "ctx-" in c.cmd[-2]]


def test_cancel_during_roi_loop_stops_spawning(env, fake_exec, monkeypatch, tmp_path):
    from app.modules import exec_utils
    sentinel = _parcellation_ready(env, fake_exec, monkeypatch, tmp_path)
    state = {"n": 0}

    def cancelled(run_id):
        # cancel once the first ROI mrcalc has been spawned
        return any(c.cmd[0] == "mrcalc" for c in fake_exec.calls)

    monkeypatch.setattr(exec_utils, "is_run_cancelled", cancelled)
    with pytest.raises(RuntimeError, match="Cancelled"):
        _run(env)
    state["n"] = len([c for c in fake_exec.calls if c.cmd[0] == "mrcalc"])
    assert state["n"] == 1  # the remaining ROI commands were never spawned
    assert not sentinel.exists()


# ---- parameters (QSIRecon 1.0.1) ----
import json as _json
from pathlib import Path as _Path

import yaml as _yaml

from app.core import get_module_options
from app.modules.params import read_params_hash, resolve_params

ACT = "mrtrix_singleshell_ss3t_ACT-hsvs"
DSI = "dsi_studio_gqi"
BASELINE_TAIL = [
    "/input", "/output", "participant", "--recon-spec", "/recon.yaml", "--output-resolution", "1.0",
    "--verbose", "--atlases", "4S156Parcels", "4S256Parcels", "4S456Parcels", "Brainnetome246Ext",
    "--skip-odf-reports", "--nthreads", str(THREADS), "--omp-nthreads", str(THREADS), "-w", "/scratch",
]


def _go(env, fake_exec, choice=MRTRIX, params=None, monkeypatch=None):
    """Run and return (argv, parsed mounted recon-spec, mounted spec path)."""
    seen = {}
    real = rec.run_cmd

    def spy(c, *a, **k):
        for t in c:
            if t.endswith(":/recon.yaml:ro"):
                seen["path"] = _Path(t.rsplit(":/recon.yaml", 1)[0])
                seen["yaml"] = _yaml.safe_load(seen["path"].read_text())
        return real(c, *a, **k)

    rec.run_cmd = spy
    try:
        subj, logs, c, _ = env
        rec.run_reconstruction(subj.paths, logs.append, {"choice": choice, "params": params or {}}, c)
    finally:
        rec.run_cmd = real
    return fake_exec.calls[-1].cmd, seen["yaml"], seen["path"]


def _node(spec, name):
    return next(n for n in spec["nodes"] if n["name"] == name)


def test_zero_diff_argv_and_original_yaml(env, fake_exec):
    for choice in (MRTRIX, ACT, DSI):
        fake_exec.calls.clear()
        cmd, spec, path = _go(env, fake_exec, choice)
        assert cmd[cmd.index(IMAGE) + 1:] == BASELINE_TAIL
        assert path == rec.RECON_DIR / "algorithms" / f"{choice}.yaml"
        # a stale sidecar from the previous loop iteration must not cause a skip
        import shutil
        shutil.rmtree(env[0].root / "processed" / choice)


def test_output_resolution_and_atlas_flags(env, fake_exec):
    cmd, _, path = _go(env, fake_exec, params={"output_resolution": 1.5, "atlases": ["AAL116", "Gordon333Ext"]})
    tail = cmd[cmd.index(IMAGE) + 1:]
    assert tail[tail.index("--output-resolution") + 1] == "1.5"
    i = tail.index("--atlases")
    assert tail[i:i + 3] == ["--atlases", "Gordon333Ext", "AAL116"] and tail[i + 3] == "--skip-odf-reports"
    assert path == rec.RECON_DIR / "algorithms" / f"{MRTRIX}.yaml"


def test_empty_atlases_rejected_and_falls_back(env, fake_exec):
    from app.modules.params import validate_module_params
    with pytest.raises(ValueError, match="at least 1"):
        validate_module_params("reconstruction", {"atlases": []})
    r = resolve_params("reconstruction", {"choice": MRTRIX, "params": {"atlases": []}})
    assert r.values["atlases"] == ["4S156Parcels", "4S256Parcels", "4S456Parcels", "Brainnetome246Ext"]
    cmd, _, _ = _go(env, fake_exec, params={"atlases": []})
    assert cmd[cmd.index(IMAGE) + 1:] == BASELINE_TAIL


def test_unknown_atlas_rejected():
    from app.modules.params import validate_module_params
    with pytest.raises(ValueError):
        validate_module_params("reconstruction", {"atlases": ["NotAnAtlas"]})


def test_mrtrix_overrides_land_on_tckgen_node(env, fake_exec):
    base = _yaml.safe_load((rec.RECON_DIR / "algorithms" / f"{MRTRIX}.yaml").read_text())
    cmd, spec, path = _go(env, fake_exec, params={
        "streamline_count": 1000000, "min_length": 20, "max_length": 300, "power": 0.5,
        "step": 0.5, "angle": 30, "cutoff": 0.05})
    assert path != rec.RECON_DIR / "algorithms" / f"{MRTRIX}.yaml"
    tck = _node(spec, "track_ifod2")["parameters"]["tckgen"]
    assert tck["select"] == 1000000 and tck["min_length"] == 20 and tck["max_length"] == 300
    assert tck["power"] == 0.5 and tck["step_size"] == 0.5 and tck["angle"] == 30.0 and tck["cutoff"] == 0.05
    assert tck["algorithm"] == "iFOD2" and "backtrack" not in tck
    # nothing else changed
    for n in base["nodes"]:
        if n["name"] != "track_ifod2":
            assert _node(spec, n["name"]) == n
    assert {k: v for k, v in spec.items() if k != "nodes"} == {k: v for k, v in base.items() if k != "nodes"}


def test_nullable_keys_absent_when_unset(env, fake_exec):
    _, spec, _ = _go(env, fake_exec, params={"streamline_count": 1000000})
    tck = _node(spec, "track_ifod2")["parameters"]["tckgen"]
    assert not {"step_size", "angle", "cutoff"} & set(tck)
    assert tck["select"] == 1000000


def test_act_only_params_apply_to_act(env, fake_exec):
    _, spec, _ = _go(env, fake_exec, choice=ACT, params={"backtrack": False, "crop_at_gmwmi": False})
    tck = _node(spec, "track_ifod2")["parameters"]["tckgen"]
    assert tck["backtrack"] is False and tck["crop_at_gmwmi"] is False


def test_act_params_ignored_for_noact(env, fake_exec):
    cmd, _, path = _go(env, fake_exec, params={"backtrack": False})
    assert path == rec.RECON_DIR / "algorithms" / f"{MRTRIX}.yaml"  # unknown for this framework -> dropped


def test_dsi_overrides_land_on_dsi_nodes(env, fake_exec):
    _, spec, _ = _go(env, fake_exec, choice=DSI, params={
        "fiber_count": 100000, "turning_angle": 45, "step_size": 0.5, "min_length": 10, "max_length": 200,
        "smoothing": 0.2, "fa_threshold": 0.1, "gqi_diffusion_ratio": 0.6})
    t = _node(spec, "tractography")["parameters"]
    assert t == {"fiber_count": 100000, "max_length": 200, "min_length": 10, "smoothing": 0.2,
                 "step_size": 0.5, "turning_angle": 45.0, "fa_threshold": 0.1}
    assert _node(spec, "dsistudio_gqi")["parameters"] == {"method": "gqi", "ratio_of_mean_diffusion_distance": 0.6}


def test_dsi_params_do_not_leak_to_mrtrix(env, fake_exec):
    _, _, path = _go(env, fake_exec, params={"fiber_count": 1, "smoothing": 0.5})
    assert path == rec.RECON_DIR / "algorithms" / f"{MRTRIX}.yaml"


def test_hidden_params_do_not_change_hash():
    a = resolve_params("reconstruction", {"choice": MRTRIX, "params": {"fiber_count": 1, "backtrack": False}})
    b = resolve_params("reconstruction", {"choice": MRTRIX})
    assert a.hash == b.hash and a.non_defaults == {}


def test_sidecar_written_and_logged(env, fake_exec):
    subj, logs, _, _ = env
    _go(env, fake_exec, params={"power": 0.5})
    out = subj.root / "processed" / MRTRIX
    side = _json.loads((out / "params.json").read_text())
    assert side["tool"] == "qsirecon" and side["image"] == IMAGE and side["status"] == "complete"
    assert side["non_defaults"] == {"power": 0.5}
    assert read_params_hash(out) == resolve_params("reconstruction", {"choice": MRTRIX, "params": {"power": 0.5}}).hash
    assert any("Non-default QSIRecon parameters" in l for l in logs)


def _touch_tck(subj, choice=MRTRIX):
    p = subj.root / "processed" / choice / "d" / "ifod2_streamlines.tck"
    p.parent.mkdir(parents=True, exist_ok=True)
    p.touch()


def test_skip_same_hash_rerun_on_change(env, fake_exec):
    subj, logs, _, _ = env
    _go(env, fake_exec, params={"power": 0.5})
    _touch_tck(subj)
    n = len(fake_exec.calls)
    def _go_skip(p):
        return rec.run_reconstruction(subj.paths, logs.append, {"choice": MRTRIX, "params": p}, env[2])

    _go_skip({"power": 0.5})
    assert len(fake_exec.calls) == n
    _go_skip({"power": 0.4})
    assert len(fake_exec.calls) == n + 1
    assert any("re-running" in l for l in logs)
    side = _json.loads((subj.root / "processed" / MRTRIX / "params.json").read_text())
    assert side["values"]["power"] == 0.4 and len(side["history"]) == 1


def test_missing_sidecar_default_skips_nondefault_reruns(env, fake_exec):
    subj, _, _, _ = env
    _touch_tck(subj)
    _run(env)
    assert fake_exec.calls == []
    rec.run_reconstruction(subj.paths, env[1].append, {"choice": MRTRIX, "params": {"power": 0.5}}, env[2])
    fake_exec.assert_called(IMAGE)


def test_incomplete_sidecar_reruns(env, fake_exec):
    subj, _, _, _ = env
    _touch_tck(subj)
    out = subj.root / "processed" / MRTRIX
    (out / "params.json").write_text(_json.dumps({"hash": resolve_params("reconstruction", {"choice": MRTRIX}).hash,
                                                    "status": "running"}))
    _run(env)
    fake_exec.assert_called(IMAGE)


def test_failed_run_leaves_incomplete(env, fake_exec):
    subj, _, _, _ = env
    fake_exec.script("pennlinc/qsirecon", returncode=1)
    with pytest.raises(RuntimeError):
        _run(env)
    assert read_params_hash(subj.root / "processed" / MRTRIX) == "incomplete"


def test_schema_emitted_by_get_module_options():
    res = get_module_options("reconstruction", None)
    params = {i["name"]: i for i in res["inputs"] if i.get("kind") == "param"}
    assert params["streamline_count"]["default"] == 2500000 and params["streamline_count"]["tier"] == "basic"
    assert params["backtrack"]["visibleWhen"] == {"field": "choice", "equals": ACT}
    assert params["fiber_count"]["visibleWhen"] == {"field": "choice", "equals": DSI}
    assert params["step"].get("nullable") is True
    assert params["atlases"]["type"] == "multiselect"
    assert params["atlases"]["default"] == ["4S156Parcels", "4S256Parcels", "4S456Parcels", "Brainnetome246Ext"]


# ---------------------------------------------------------------- algorithm allowlist

@pytest.mark.parametrize("bad", ["/tmp/evil", "../../evil", "nope", "a/b"])
def test_run_rejects_unknown_reconstruction_algorithm(client, bad):
    body = {"selection": {"subject_id": "subj-001", "modules": ["reconstruction"],
                          "module_options": {"reconstruction": {"choice": bad}}}}
    assert client.post("/api/run", json=body).status_code == 422
    body["selection"]["module_options"] = {"reconstruction": {"algorithm": bad}}
    assert client.post("/api/run", json=body).status_code == 422


def test_check_algorithm_name_accepts_bundled(tmp_path):
    from app.modules.reconstruction import check_algorithm_name, valid_algorithm_names
    names = valid_algorithm_names()
    assert "mrtrix_singleshell_ss3t_noACT" in names
    assert check_algorithm_name(names[0]) == names[0]
    with pytest.raises(ValueError):
        check_algorithm_name("../x")


@pytest.mark.parametrize("suffix", ["T1w", "dwi"])
def test_qsiprep_output_space_and_gradients(fake_subject, suffix):
    sp = fake_subject.paths
    pattern = "processed/preprocessing/sub-test_space-{}_desc-preproc_" + suffix + ".nii.gz"
    mni = fake_subject.add_nifti(pattern.format("MNI152NLin2009cAsym"))
    assert (sp.structural_preproc if suffix == "T1w" else sp.preproc_dwi) is None
    legacy = fake_subject.add_nifti("processed/preprocessing/sub-test_desc-preproc_" + suffix + ".nii.gz")
    assert (sp.structural_preproc if suffix == "T1w" else sp.preproc_dwi) == legacy
    acpc = fake_subject.add_nifti(pattern.format("ACPC"))
    assert (sp.structural_preproc if suffix == "T1w" else sp.preproc_dwi) == acpc
    if suffix == "dwi":
        mni.with_suffix("").with_suffix(".b").touch()
        assert sp.dwi_gradient(acpc) is None
        grad = acpc.with_suffix("").with_suffix(".b")
        grad.touch()
        assert sp.dwi_gradient(acpc) == grad
