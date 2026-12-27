"""Tests for app.modules.lesion_inpainting (deepmi:LIT via Docker)."""
from pathlib import Path

import json as _json

import pytest

import app.modules.lesion_inpainting as li
from app.modules import MODULE_EXECUTORS

SID = "subj-001"
LICENSE = Path("/fake/license.txt")


class FakeToolPaths:
    def __init__(self, dest):
        self.dest = dest

    def tool_destination(self, name):
        return self.dest / name


@pytest.fixture
def env(fake_exec, fake_subject, monkeypatch, tmp_path):
    lit_dir = tmp_path / "tools" / "neurolit"
    lit_dir.mkdir(parents=True)
    state = {"lit": lit_dir}
    monkeypatch.setattr(li, "discover_tool_path", lambda name: state["lit"])
    monkeypatch.setattr(li, "TOOL_PATHS", FakeToolPaths(tmp_path / "newtools"))
    monkeypatch.setattr(li, "require_freesurfer_license", lambda: LICENSE)
    sp = fake_subject.paths
    lesion = fake_subject.add_nifti(f"sub-{SID}/anat/sub-{SID}_lesion.nii.gz")
    progress = []
    ctx = {"run_id": "litrun1234567", "set_progress": progress.append}
    # LIT's result file; pre-created because the fake docker tool does not write it
    result = sp.native_anat / "LIT" / "inpainting_volumes" / "inpainting_result.nii.gz"
    result.parent.mkdir(parents=True)
    result.touch()
    # An output from different parameters, so the module does not skip as "unchanged"
    (result.parents[1] / "params.json").write_text('{"status": "complete", "hash": "previous"}')
    return type("E", (), dict(subj=fake_subject, sp=sp, logs=[], ctx=ctx, progress=progress,
                              lit=lit_dir, state=state, lesion=lesion,
                              t1=sp.native_anat / f"sub-{SID}_T1w.nii.gz",
                              out=sp.native_anat / "LIT"))()


def _run(e, ctx=True):
    return li.run_lesion_inpainting(e.sp, e.logs.append, None, e.ctx if ctx else None)


def _names(fake_exec):
    return [c.cmd[0] for c in fake_exec.calls]


def _lit_cmd(fake_exec):
    return fake_exec.assert_called("deepmi/lit").cmd


def test_registered_executor():
    assert MODULE_EXECUTORS["lesionInpainting"] is li.run_lesion_inpainting


def test_docker_command_default(env, fake_exec):
    fake_exec.script("deepmi/lit")
    _run(env)
    cmd = _lit_cmd(fake_exec)
    assert cmd[:2] == ["docker", "run"]
    assert cmd[cmd.index("--name") + 1] == "meridian_lit_subj-001_litrun12"
    assert "--rm" in cmd and "--gpus" not in cmd
    assert f"{env.t1}:{env.t1}:ro" in cmd
    assert f"{env.lesion}:{env.lesion}:ro" in cmd
    assert f"{env.out}:{env.out}" in cmd
    assert f"{LICENSE}:/fs_license/license.txt:ro" in cmd
    assert f"{env.lit}:/inpainting" in cmd
    img = cmd.index("deepmi/lit:0.5.0")
    assert cmd[img + 1:] == ["-i", str(env.t1), "-m", str(env.lesion), "-o", str(env.out), "--dilate", "3"]
    assert env.out.is_dir()


def test_container_name_without_ctx(env, fake_exec):
    _run(env, ctx=False)
    cmd = _lit_cmd(fake_exec)
    assert cmd[cmd.index("--name") + 1] == "meridian_lit_subj-001"


def test_container_name_ctx_without_run_id(env, fake_exec):
    env.ctx.pop("run_id")
    _run(env)
    cmd = _lit_cmd(fake_exec)
    assert cmd[cmd.index("--name") + 1] == "meridian_lit_subj-001"


def test_gpu_flag_present(env, fake_exec):
    fake_exec.set_gpu(True)
    _run(env)
    cmd = _lit_cmd(fake_exec)
    assert cmd[cmd.index("--gpus") + 1] == "all"
    assert cmd.index("--gpus") < cmd.index("deepmi/lit:0.5.0")
    assert any("NVIDIA GPU detected" in l for l in env.logs)


def test_no_gpu_flag(env, fake_exec):
    _run(env)
    assert "--gpus" not in _lit_cmd(fake_exec)
    assert any("No GPU detected" in l for l in env.logs)


def test_docker_missing_raises_before_spawn(env, fake_exec):
    fake_exec.which_missing.add("docker")
    with pytest.raises(RuntimeError, match="Docker not available"):
        _run(env)
    fake_exec.assert_not_called("docker run")


def test_missing_t1_raises_before_spawn(env, fake_exec):
    env.t1.unlink()
    with pytest.raises(RuntimeError, match="Native T1w image not found"):
        _run(env)
    assert fake_exec.calls == []


def test_missing_lesion_raises_before_spawn(env, fake_exec):
    env.lesion.unlink()
    with pytest.raises(RuntimeError, match="Lesion mask not found"):
        _run(env)
    assert fake_exec.calls == []


def test_license_missing_raises(env, fake_exec, monkeypatch):
    def boom():
        raise RuntimeError("FreeSurfer license is not configured")
    monkeypatch.setattr(li, "require_freesurfer_license", boom)
    with pytest.raises(RuntimeError, match="license"):
        _run(env)
    fake_exec.assert_not_called("docker run")


def test_docker_failure_propagates(env, fake_exec):
    fake_exec.script("deepmi/lit", returncode=3, stdout="lit exploded\n")
    with pytest.raises(RuntimeError):
        _run(env)
    assert fake_exec.find("deepmi/lit")
    assert env.progress[-1] != 100


def test_failed_rerun_marks_previous_sidecar_incomplete(env, fake_exec):
    fake_exec.script("deepmi/lit")
    _run(env)
    assert _json.loads((env.out / "params.json").read_text())["status"] == "complete"
    fake_exec.script("deepmi/lit", returncode=3, stdout="boom\n")
    with pytest.raises(RuntimeError):  # changed params force a rerun instead of the unchanged-hash skip
        li.run_lesion_inpainting(env.sp, env.logs.append, {"params": {"dilate": 4}}, env.ctx)
    assert _json.loads((env.out / "params.json").read_text())["status"] != "complete"


# ---- mrinfo / resampling ------------------------------------------------------

def test_mrinfo_absent_skips_voxel_check(env, fake_exec):
    fake_exec.which_missing.add("mrinfo")
    _run(env)
    assert "mrinfo" not in _names(fake_exec)
    assert "mrgrid" not in _names(fake_exec)
    assert any("mrinfo not available" in l for l in env.logs)
    assert f"{env.t1}:{env.t1}:ro" in _lit_cmd(fake_exec)


def test_mrinfo_large_voxels_no_resampling(env, fake_exec):
    fake_exec.which_missing.discard("mrinfo")
    fake_exec.script("-spacing", stdout="1.0 1.0 1.2\n")
    _run(env)
    info = fake_exec.assert_called("-spacing")
    assert info.cmd == ["mrinfo", str(env.t1), "-spacing"]
    assert "mrgrid" not in _names(fake_exec)
    assert any("no resampling needed" in l for l in env.logs)


def test_mrinfo_small_voxels_resamples_and_uses_resampled(env, fake_exec):
    fake_exec.which_missing.discard("mrinfo")
    resampled = env.sp.native_anat / f"sub-{SID}_T1w_resampled.nii.gz"
    fake_exec.script("-spacing", stdout="0.5 0.5 0.6\n")
    fake_exec.script("regrid", creates=[resampled])
    _run(env)
    grid = fake_exec.assert_called("regrid").cmd
    assert grid == ["mrgrid", str(env.t1), "regrid", "-voxel", "1.0", str(resampled), "-force"]
    cmd = _lit_cmd(fake_exec)
    assert f"{resampled}:{resampled}:ro" in cmd
    assert cmd[cmd.index("-i") + 1] == str(resampled)
    assert f"{env.t1}:{env.t1}:ro" not in cmd
    assert fake_exec.calls.index(fake_exec.find("regrid")[0]) < fake_exec.calls.index(fake_exec.find("deepmi/lit")[0])


def test_resample_output_missing_raises(env, fake_exec):
    fake_exec.which_missing.discard("mrinfo")
    fake_exec.script("-spacing", stdout="0.5 0.5 0.5\n")
    with pytest.raises(RuntimeError, match="Resampling failed"):
        _run(env)
    fake_exec.assert_not_called("deepmi/lit")


def test_mrgrid_failure_raises(env, fake_exec):
    fake_exec.which_missing.discard("mrinfo")
    fake_exec.script("-spacing", stdout="0.5 0.5 0.5\n")
    fake_exec.script("regrid", returncode=1)
    with pytest.raises(RuntimeError):
        _run(env)
    fake_exec.assert_not_called("deepmi/lit")


def test_mrinfo_exactly_threshold_not_resampled(env, fake_exec):
    fake_exec.which_missing.discard("mrinfo")
    fake_exec.script("-spacing", stdout="0.7 0.7 0.7\n")
    _run(env)
    assert "mrgrid" not in _names(fake_exec)


def test_mrinfo_failure_warns_and_continues(env, fake_exec):
    fake_exec.which_missing.discard("mrinfo")
    fake_exec.script("-spacing", returncode=1)
    _run(env)
    assert any("Failed to get voxel size" in l for l in env.logs)
    assert "mrgrid" not in _names(fake_exec)
    fake_exec.assert_called("deepmi/lit")


def test_mrinfo_garbage_output_warns_and_continues(env, fake_exec):
    fake_exec.which_missing.discard("mrinfo")
    fake_exec.script("-spacing", stdout="not numbers\n")
    _run(env)
    assert any("Failed to get voxel size" in l for l in env.logs)
    fake_exec.assert_called("deepmi/lit")


# ---- LIT working directory ------------------------------------------------------

def test_lit_dir_not_discovered_creates_default(env, fake_exec, tmp_path):
    env.state["lit"] = None
    _run(env)
    default = tmp_path / "newtools" / "neurolit"
    assert default.is_dir()
    assert f"{default}:/inpainting" in _lit_cmd(fake_exec)
    assert any("creating default" in l for l in env.logs)


def test_lit_dir_discovered_but_missing_is_created(env, fake_exec, tmp_path):
    ghost = tmp_path / "ghost" / "neurolit"
    env.state["lit"] = ghost
    _run(env)
    assert ghost.is_dir()
    assert f"{ghost}:/inpainting" in _lit_cmd(fake_exec)
    assert any("[WARN] LIT working directory not found" in l for l in env.logs)


def test_lit_dir_creation_failure_raises(env, fake_exec, tmp_path):
    blocker = tmp_path / "blocker"
    blocker.write_text("file")
    env.state["lit"] = blocker / "neurolit"  # parent is a file -> mkdir fails
    with pytest.raises(RuntimeError, match="Failed to create LIT working directory"):
        _run(env)
    fake_exec.assert_not_called("docker run")


def test_default_lit_dir_creation_failure_raises(env, fake_exec, tmp_path, monkeypatch):
    blocker = tmp_path / "blocker2"
    blocker.write_text("file")
    env.state["lit"] = None
    monkeypatch.setattr(li, "TOOL_PATHS", FakeToolPaths(blocker))
    with pytest.raises(RuntimeError, match="Failed to create LIT working directory"):
        _run(env)
    fake_exec.assert_not_called("docker run")


# ---- progress / output verification ----------------------------------------------

def test_progress_and_final_log(env, fake_exec):
    _run(env)
    assert env.progress == [10, 50, 100]
    assert env.logs[-1] == "Lesion inpainting finished"


def test_no_ctx_runs_without_progress(env, fake_exec):
    _run(env, ctx=False)
    fake_exec.assert_called("deepmi/lit")
    assert env.progress == []


def test_default_logger_used_when_log_none(env, fake_exec, capsys):
    li.run_lesion_inpainting(env.sp, None, None, None)
    assert "[lesionInpainting subj-001]" in capsys.readouterr().out


def test_expected_output_present_logs_success(env, fake_exec):
    res = env.out / "inpainting_volumes" / "inpainting_result.nii.gz"
    fake_exec.script("deepmi/lit", creates=[res])
    _run(env)
    assert any("completed successfully" in l and str(res) in l for l in env.logs)
    assert not any("WARNING" in l for l in env.logs)


def test_expected_output_missing_raises_and_writes_no_sidecar(env, fake_exec):
    (env.out / "inpainting_volumes" / "inpainting_result.nii.gz").unlink()
    with pytest.raises(RuntimeError, match="produced no output"):
        _run(env)
    assert not (env.out / "params.json").exists() or _json.loads((env.out / "params.json").read_text())["status"] != "complete"
    assert env.progress[-1] != 100


def test_other_outputs_listed_when_expected_missing(env, fake_exec):
    (env.out / "inpainting_volumes" / "inpainting_result.nii.gz").unlink()
    other = env.out / "inpainting_volumes" / "other.nii.gz"
    fake_exec.script("deepmi/lit", creates=[other])
    with pytest.raises(RuntimeError):
        _run(env)
    assert any("Found output files" in l and "other.nii.gz" in l for l in env.logs)


def test_only_expected_commands_run(env, fake_exec):
    fake_exec.strict = True
    fake_exec.which_missing.add("mrinfo")
    fake_exec.script("deepmi/lit")
    _run(env)
    assert [c.cmd[0] for c in fake_exec.calls] == ["docker"]


# ---- parameters ---------------------------------------------------------------

from app.core import get_module_options


def _run_opts(e, opts):
    return li.run_lesion_inpainting(e.sp, e.logs.append, opts, e.ctx)


def test_zero_diff_with_empty_params(env, fake_exec):
    _run_opts(env, {"params": {}})
    cmd = _lit_cmd(fake_exec)
    assert cmd[cmd.index("deepmi/lit:0.5.0") + 1:] == ["-i", str(env.t1), "-m", str(env.lesion), "-o", str(env.out),
                                                       "--dilate", "3"]


def test_dilate_param_in_argv_and_clamped(env, fake_exec):
    _run_opts(env, {"params": {"dilate": 6}})
    assert _lit_cmd(fake_exec)[-2:] == ["--dilate", "6"]
    fake_exec.calls.clear()
    _run_opts(env, {"params": {"dilate": 99}})
    assert _lit_cmd(fake_exec)[-2:] == ["--dilate", "10"]


def test_sidecar_and_nondefault_log(env, fake_exec):
    _run_opts(env, {"params": {"dilate": 0}})
    side = _json.loads((env.out / "params.json").read_text())
    assert side["tool"] == "lit" and side["image"] == "deepmi/lit:0.5.0" and side["status"] == "complete"
    assert side["non_defaults"] == {"dilate": 0}
    assert any("Non-default lesionInpainting parameters" in l for l in env.logs)


def test_no_sidecar_when_lit_fails(env, fake_exec):
    fake_exec.script("deepmi/lit", returncode=1)
    with pytest.raises(RuntimeError):
        _run_opts(env, None)
    assert not (env.out / "params.json").exists() or _json.loads((env.out / "params.json").read_text())["status"] != "complete"


def test_schema_emitted_and_has_options():
    res = get_module_options("lesionInpainting", None)
    assert res["hasOptions"] is True
    p = [i for i in res["inputs"] if i.get("kind") == "param"]
    assert [i["name"] for i in p] == ["dilate"] and p[0]["default"] == 3
    assert get_module_options("trackBundles", None)["hasOptions"] is False


def test_unchanged_output_skips_container(env, fake_exec):
    (env.out / "params.json").unlink()
    _run(env)  # output present, no sidecar, default params -> reuse
    fake_exec.assert_not_called("deepmi/lit")
    assert any("skipping" in l for l in env.logs)


def test_changed_params_rerun(env, fake_exec):
    from app.modules.params import resolve_params
    (env.out / "params.json").write_text('{"status": "complete", "hash": "' + resolve_params("lesionInpainting", {}).hash + '"}')
    _run(env)
    fake_exec.assert_not_called("deepmi/lit")
    (env.out / "params.json").write_text('{"status": "complete", "hash": "other"}')
    fake_exec.script("deepmi/lit")
    _run(env)
    fake_exec.assert_called("deepmi/lit")


def test_container_registered_for_cancel(env, fake_exec):
    import app.core as core
    fake_exec.script("deepmi/lit")
    _run(env)
    assert f"meridian_lit_{SID}_{env.ctx['run_id'][:8]}" in core.DOCKER_CONTAINERS[env.ctx["run_id"]]
    core.DOCKER_CONTAINERS.pop(env.ctx["run_id"])


def test_newer_lesion_mask_reruns_despite_matching_hash(env, fake_exec):
    import os
    (env.out / "params.json").unlink()
    res = env.out / "inpainting_volumes" / "inpainting_result.nii.gz"
    mask = env.sp.native_anat / f"sub-{SID}_lesion.nii.gz"
    os.utime(mask, (res.stat().st_mtime + 10,) * 2)
    fake_exec.script("deepmi/lit")
    _run(env)
    fake_exec.assert_called("deepmi/lit")
    assert any("changed since the last inpainting" in l for l in env.logs)
