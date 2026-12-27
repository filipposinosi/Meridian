"""Tests for app.modules.preprocessing (QSIPrep via Docker + native->QSIPrep registration)."""
import pytest

import app.modules.preprocessing as prep
from app.modules import MODULE_EXECUTORS

THREADS = 3
RUN_ID = "abcdef1234567890"


@pytest.fixture
def env(fake_exec, fake_subject, monkeypatch):
    """Fixed thread count and progress tracking."""
    monkeypatch.setattr(prep, "get_safe_thread_count", lambda: THREADS)
    monkeypatch.setattr(prep, "resolve_freesurfer_license", lambda: None)
    progress = []
    ctx = {"run_id": RUN_ID, "set_progress": progress.append}
    ctx["_progress"] = progress
    return fake_subject, [], ctx


def _run(env, **kw):
    subj, logs, ctx = env
    return prep.run_preprocessing(subj.paths, logs.append, kw.get("opts"), ctx)


def _preproc_t1(subj):
    return subj.add_nifti(
        "processed/preprocessing/sub-subj-001_desc-preproc_T1w.nii.gz"
    )


def _docker_script(fake_exec, subj, with_t1=True):
    creates = []
    if with_t1:
        creates.append(
            subj.root / "processed/preprocessing/derivs/sub-subj-001_space-ACPC_desc-preproc_T1w.nii.gz"
        )
    fake_exec.script("pennlinc/qsiprep", creates=creates)


def test_registered_executor():
    assert MODULE_EXECUTORS["preprocessing"] is prep.run_preprocessing


def test_docker_command_cpu(env, fake_exec):
    subj, logs, ctx = env
    fake_exec.strict = False
    _run(env)
    call = fake_exec.assert_called("pennlinc/qsiprep:26.2.0")
    cmd = call.cmd
    assert cmd[:2] == ["docker", "run"]
    assert "--gpus" not in cmd
    assert cmd[cmd.index("--name") + 1] == f"meridian_preproc_subj-001_{RUN_ID[:8]}"
    assert any(a.endswith(":/data:ro") and ".qsiprep-bids-" in a for a in cmd)
    assert f"{subj.root / 'processed' / 'preprocessing'}:/out" in cmd
    assert f"{subj.root / 'processed' / 'tmp'}:/scratch" in cmd
    assert not any("license" in arg for arg in cmd)
    img = cmd.index("pennlinc/qsiprep:26.2.0")
    assert cmd[img + 1:img + 4] == ["/data", "/out", "participant"]
    assert "--skip-bids-validation" in cmd
    assert any("No GPU detected" in line for line in logs)


def test_docker_command_gpu(env, fake_exec):
    subj, logs, ctx = env
    fake_exec.set_gpu(True)
    _run(env)
    cmd = fake_exec.assert_called("pennlinc/qsiprep").cmd
    i = cmd.index("--gpus")
    assert cmd[i + 1] == "all"
    assert i < cmd.index("pennlinc/qsiprep:26.2.0")
    assert any("GPU detected; enabling GPU" in line for line in logs)
    i = cmd.index("--gpu")
    assert cmd[i + 1:i + 3] == ["diffprep", "drbuddi"]


def test_thread_flags_match_core_value(env, fake_exec):
    _run(env)
    cmd = fake_exec.assert_called("pennlinc/qsiprep").cmd
    assert cmd[cmd.index("--nthreads") + 1] == str(THREADS)
    assert cmd[cmd.index("--omp-nthreads") + 1] == str(THREADS)


def test_container_registered_for_cancellation(env, fake_exec):
    import app.core as core

    core.DOCKER_CONTAINERS.pop(RUN_ID, None)
    try:
        _run(env)
        assert core.DOCKER_CONTAINERS[RUN_ID] == [f"meridian_preproc_subj-001_{RUN_ID[:8]}"]
    finally:
        core.DOCKER_CONTAINERS.pop(RUN_ID, None)


def test_no_run_id_uses_plain_container_name(env, fake_exec):
    subj, logs, _ = env
    prep.run_preprocessing(subj.paths, logs.append, None, None)
    cmd = fake_exec.assert_called("pennlinc/qsiprep").cmd
    assert cmd[cmd.index("--name") + 1] == "meridian_preproc_subj-001"


def test_docker_missing_skips_qsiprep_and_registration(env, fake_exec):
    subj, logs, ctx = env
    fake_exec.which_missing.add("docker")
    _run(env)
    assert fake_exec.calls == []
    assert any("Docker not available" in line for line in logs)
    assert any("registration skipped" in line for line in logs)
    assert logs[-1] == "Preprocessing finished"
    assert ctx["_progress"][-1] == 100


def test_existing_preprocessed_t1_skips_everything(env, fake_exec):
    subj, logs, _ = env
    _preproc_t1(subj)
    _run(env)
    assert fake_exec.calls == []
    assert any("already completed" in line for line in logs)


def test_no_preproc_t1_after_docker_skips_registration(env, fake_exec):
    _, logs, _ = env
    _run(env)
    assert len(fake_exec.calls) == 1
    assert any("Preprocessed T1 not found" in line for line in logs)


def test_ants_registration_command(env, fake_exec):
    subj, logs, _ = env
    _docker_script(fake_exec, subj)
    _run(env)
    reg = fake_exec.assert_called("antsRegistrationSyNQuick.sh").cmd
    t1 = subj.root / "processed/preprocessing/derivs/sub-subj-001_space-ACPC_desc-preproc_T1w.nii.gz"
    native = subj.root / "sub-subj-001/anat/sub-subj-001_T1w.nii.gz"
    assert reg[reg.index("-f") + 1] == str(t1)
    assert reg[reg.index("-m") + 1] == str(native)
    assert reg[reg.index("-o") + 1] == str(subj.root / "processed/transformations/native_to_qsiprep/output")
    assert reg[reg.index("-n") + 1] == str(THREADS)
    assert reg[reg.index("-t") + 1] == "a"
    # lesion absent -> no apply
    fake_exec.assert_not_called("antsApplyTransforms")


def test_ants_missing_skips_registration(env, fake_exec):
    subj, logs, _ = env
    _docker_script(fake_exec, subj)
    fake_exec.which_missing.add("antsRegistrationSyNQuick.sh")
    _run(env)
    fake_exec.assert_not_called("antsRegistrationSyNQuick.sh")
    assert any("antsRegistrationSyNQuick.sh not available" in line for line in logs)


def test_ants_existing_transform_not_recomputed(env, fake_exec):
    subj, logs, _ = env
    _docker_script(fake_exec, subj)
    mat = subj.root / "processed/transformations/native_to_qsiprep/output0GenericAffine.mat"
    mat.parent.mkdir(parents=True)
    mat.touch()
    _run(env)
    fake_exec.assert_not_called("antsRegistrationSyNQuick.sh")
    assert any("already exists" in line for line in logs)


def test_ants_lesion_mask_transformed(env, fake_exec):
    subj, logs, _ = env
    _docker_script(fake_exec, subj)
    lesion = subj.add_nifti("sub-subj-001/anat/sub-subj-001_lesion.nii.gz")
    mat = subj.root / "processed/transformations/native_to_qsiprep"
    fake_exec.script("antsRegistrationSyNQuick.sh", creates=[mat / "output0GenericAffine.mat"])
    _run(env)
    cmd = fake_exec.assert_called("antsApplyTransforms").cmd
    t1_dir = subj.root / "processed/preprocessing/derivs"
    assert cmd[cmd.index("-i") + 1] == str(lesion)
    assert cmd[cmd.index("-r") + 1] == str(t1_dir / "sub-subj-001_space-ACPC_desc-preproc_T1w.nii.gz")
    assert cmd[cmd.index("-t") + 1] == str(mat / "output0GenericAffine.mat")
    assert cmd[cmd.index("-o") + 1] == str(t1_dir / "sub-subj-001_desc-preproc_lesion.nii.gz")
    assert cmd[cmd.index("-n") + 1] == "NearestNeighbor"


def test_ants_lesion_without_transform_logs_skip(env, fake_exec):
    subj, logs, _ = env
    _docker_script(fake_exec, subj)
    subj.add_nifti("sub-subj-001/anat/sub-subj-001_lesion.nii.gz")
    fake_exec.which_missing.add("antsRegistrationSyNQuick.sh")
    _run(env)
    fake_exec.assert_not_called("antsApplyTransforms")
    assert any("transform not found" in line for line in logs)


def test_scratch_dir_removed_and_progress_complete(env, fake_exec):
    subj, logs, ctx = env
    _run(env)
    assert not (subj.root / "processed" / "tmp").exists()
    assert (subj.root / "processed" / "preprocessing").is_dir()
    assert ctx["_progress"][0] == 10
    assert ctx["_progress"][-1] == 100
    assert ctx["_progress"] == sorted(ctx["_progress"])


def test_qsiprep_failure_raises_and_logs_command(env, fake_exec):
    subj, logs, _ = env
    fake_exec.script("pennlinc/qsiprep", returncode=2, stdout="eddy exploded\n")
    with pytest.raises(RuntimeError, match=r"Command failed \(2\): docker run"):
        _run(env)
    assert any(line.startswith("$ docker run") for line in logs)
    assert "eddy exploded" in logs
    assert not any("Preprocessing finished" in line for line in logs)
    assert len(fake_exec.calls) == 1


def test_registration_failure_raises(env, fake_exec):
    subj, logs, _ = env
    _docker_script(fake_exec, subj)
    fake_exec.script("antsRegistrationSyNQuick.sh", returncode=1)
    with pytest.raises(RuntimeError, match="antsRegistrationSyNQuick.sh"):
        _run(env)


def test_missing_dwi_errors_before_any_command(env, fake_exec):
    subj, _, _ = env
    for f in (subj.root / "sub-subj-001" / "dwi").iterdir():
        f.unlink()
    with pytest.raises(RuntimeError):
        _run(env)
    assert fake_exec.calls == []


def test_default_logger_used_when_no_log(env, fake_exec):
    subj, _, _ = env
    prep.run_preprocessing(subj.paths)  # log=None, ctx=None: must not crash
    fake_exec.assert_called("pennlinc/qsiprep")


# ---- parameters (QSIPrep 26.2.0) ----
import json as _json

from app.core import CONFIG_DIR, get_module_options
from app.modules.params import resolve_params, read_params_hash

BASELINE_TAIL = [
    "--output-spaces", "acpc:res-1mm", "MNI152NLin2009cAsym", "--verbose", "--skip-bids-validation", "--notrack",
    "--nthreads", str(THREADS), "--omp-nthreads", str(THREADS),
    "--hmc-method", "tortoise",
    "--distortion-group-merge", "none", "--dwi-biascorrect", "n4", "-w", "/scratch",
]


def _cmd(env, fake_exec, params=None):
    _run(env, opts={"params": params} if params is not None else None)
    return fake_exec.assert_called("pennlinc/qsiprep").cmd


def _tail(cmd):
    return cmd[cmd.index("pennlinc/qsiprep:26.2.0") + 4:]


def test_default_argv(env, fake_exec):
    cmd = _cmd(env, fake_exec, {})
    assert _tail(cmd) == BASELINE_TAIL
    assert "--eddy-config" not in cmd


def test_previous_outputs_hidden_from_bids_scan(env, fake_exec):
    subj, _, _ = env
    (subj.root / "derivatives").mkdir(exist_ok=True)
    cmd = _cmd(env, fake_exec)
    # Hyphenated id: copy mount, so the previous outputs are simply not copied
    assert "--tmpfs" not in cmd
    assert any(".qsiprep-bids-" in a and a.endswith(":/data:ro") for a in cmd)


def test_alphanumeric_subject_mounts_raw_folder_with_tmpfs(fake_subject):
    from app.core import SubjectPaths

    sp = SubjectPaths("case01")
    sp.processed.mkdir(parents=True)
    (sp.main_folder / "derivatives").mkdir()
    with prep._bids_mounts(sp) as mounts:
        assert mounts == ["-v", f"{sp.main_folder}:/data:ro",
                          "--tmpfs", "/data/processed:ro", "--tmpfs", "/data/derivatives:ro"]


def test_bids_mount_normalizes_hyphenated_subject(fake_subject):
    from pathlib import Path
    from app.core import SubjectPaths

    sp = SubjectPaths("case-01")
    sp.processed.mkdir(parents=True)
    sp.native_anat.mkdir(parents=True)
    (sp.native_anat / "sub-case-01_T1w.nii.gz").write_bytes(b"t1")
    with prep._bids_mounts(sp) as mounts:
        root = Path(mounts[1].removesuffix(":/data:ro"))
        assert root.parent == sp.processed and root.name.startswith(".qsiprep-bids-")
        assert (root / "sub-case/anat/sub-case_T1w.nii.gz").read_bytes() == b"t1"
    assert not root.exists()


def test_docker_argv0_uses_fallback_path_when_not_on_path(env, fake_exec, monkeypatch):
    from app.services import dependency_install as di

    fake_exec.which_missing.add("docker")
    monkeypatch.setattr(di, "resolve_installed_binary", lambda key: "/some/path/docker")
    fake_exec.strict = False
    _run(env)
    assert fake_exec.assert_called("pennlinc/qsiprep:26.2.0").cmd[0] == "/some/path/docker"


@pytest.mark.parametrize("params", [{}, {"hmc_model": "eddy"}, {"fieldmapless_sdc": False}, {"anat_modality": "T2w"}])
def test_synb0_topup_for_eligible_subject(env, fake_exec, params):
    subj, _, _ = env
    (subj.paths.native_dwi / "sub-subj-001_dwi.json").write_text(
        '{"PhaseEncodingDirection": "j-", "TotalReadoutTime": 0.05}'
    )
    cmd = _cmd(env, fake_exec, params)
    if params.get("fieldmapless_sdc", True) and params.get("anat_modality", "T1w") == "T1w":
        i = cmd.index("--sdc-anat-reference")
        assert cmd[i:i + 4] == ["--sdc-anat-reference", "synb0", "--sdc-fieldmapless-method", "topup"]
        assert "--force" not in cmd
    else:
        assert "--sdc-anat-reference" not in cmd


def test_missing_metadata_in_one_dwi_disables_fieldmapless_sdc(env, fake_exec):
    subj, logs, _ = env
    (subj.paths.native_dwi / "sub-subj-001_dwi.json").write_text(
        '{"PhaseEncodingDirection": "j-", "TotalReadoutTime": 0.05}'
    )
    subj.add_nifti("sub-subj-001/dwi/sub-subj-001_run-02_dwi.nii.gz")
    cmd = _cmd(env, fake_exec)
    assert "--sdc-anat-reference" not in cmd
    assert any("run-02_dwi.nii.gz needs valid PhaseEncodingDirection" in line for line in logs)


@pytest.mark.parametrize("params,expected", [
    ({"output_resolution": 1.5}, ["--output-spaces", "acpc:res-1p5mm", "MNI152NLin2009cAsym"]),
    ({"denoise_method": "none"}, ["--denoise-method", "none"]),
    ({"unringing_method": "mrdegibbs"}, ["--unringing-method", "mrdegibbs"]),
    ({"anat_modality": "none"}, ["--anat-modality", "none"]),
    ({"b0_threshold": 50}, ["--b0-threshold", "50"]),
    ({"hmc_model": "eddy"}, ["--hmc-method", "eddy", "--eddy-config", "/eddy-config.json"]),
    ({"distortion_group_merge": "concat"}, ["--distortion-group-merge", "concat"]),
    ({"b1_biascorrect_stage": "none"}, ["--dwi-biascorrect", "none"]),
    ({"skip_anat_normalization": True}, ["--output-spaces", "acpc:res-1mm", "--verbose"]),
])
def test_param_argv_effect(env, fake_exec, params, expected):
    tail = _tail(_cmd(env, fake_exec, params))
    if params.get("output_resolution"):
        assert tail.count("--output-spaces") == 1
    assert all(t in tail for t in expected)
    i = tail.index(expected[0])
    assert tail[i:i + len(expected)] == expected
    assert tail[-2:] == ["-w", "/scratch"]


def test_tortoise_gpu_selects_diffprep_and_drbuddi(env, fake_exec):
    fake_exec.set_gpu(True)
    cmd = _cmd(env, fake_exec, {"hmc_model": "tortoise", "eddy_mporder": 8})
    i = cmd.index("--gpu")
    assert cmd[i + 1:i + 3] == ["diffprep", "drbuddi"]
    assert "--eddy-config" not in cmd


def test_thread_cap(env, fake_exec):
    tail = _tail(_cmd(env, fake_exec, {"threads_cap": 2}))
    assert tail[tail.index("--nthreads") + 1] == "2"
    assert tail[tail.index("--omp-nthreads") + 1] == "2"
    fake_exec.calls.clear()
    tail = _tail(_cmd(env, fake_exec, {"threads_cap": 64}))  # cap above computed: unchanged
    assert tail[tail.index("--nthreads") + 1] == str(THREADS)


def test_eddy_override_generates_config(env, fake_exec, monkeypatch):
    subj, _, _ = env
    base_before = (CONFIG_DIR / "eddy-config.json").read_text()
    seen = {}

    import app.modules.preprocessing as p
    real = p.run_cmd

    def spy(c, *a, **k):
        for i, t in enumerate(c):
            if t.endswith(":/eddy-config.json:ro"):
                from pathlib import Path
                seen["src"] = Path(t.rsplit(":/eddy", 1)[0])
                seen["json"] = _json.loads(seen["src"].read_text())
        return real(c, *a, **k)

    monkeypatch.setattr(p, "run_cmd", spy)
    _run(env, opts={"params": {"hmc_model": "eddy", "eddy_repol": False, "eddy_mporder": 8}})
    base = _json.loads(base_before)
    assert seen["src"] != CONFIG_DIR / "eddy-config.json"
    assert CONFIG_DIR not in seen["src"].parents
    assert seen["json"] == {**base, "repol": False, "mporder": 8}
    assert (CONFIG_DIR / "eddy-config.json").read_text() == base_before


def test_sidecar_written_and_logged(env, fake_exec):
    subj, logs, _ = env
    _run(env, opts={"params": {"denoise_method": "none"}})
    out = subj.root / "processed" / "preprocessing"
    side = _json.loads((out / "params.json").read_text())
    assert side["tool"] == "qsiprep" and side["image"] == "pennlinc/qsiprep:26.2.0"
    assert side["non_defaults"] == {"denoise_method": "none"}
    assert read_params_hash(out) == resolve_params("preprocessing", {"params": {"denoise_method": "none"}}).hash
    assert any("Non-default QSIPrep parameters" in l for l in logs)


def test_rerun_on_hash_change_and_skip_when_same(env, fake_exec):
    subj, logs, _ = env
    _docker_script(fake_exec, subj)
    _run(env, opts={"params": {"b0_threshold": 50}})
    _preproc_t1(subj)
    n = len([c for c in fake_exec.calls if "pennlinc/qsiprep:26.2.0" in c.cmd])
    _run(env, opts={"params": {"b0_threshold": 50}})  # same -> skip
    assert len([c for c in fake_exec.calls if "pennlinc/qsiprep:26.2.0" in c.cmd]) == n
    _run(env, opts={"params": {"b0_threshold": 60}})  # changed -> rerun
    assert len([c for c in fake_exec.calls if "pennlinc/qsiprep:26.2.0" in c.cmd]) == n + 1
    assert any("re-running" in l for l in logs)
    side = _json.loads((subj.root / "processed/preprocessing/params.json").read_text())
    assert side["values"]["b0_threshold"] == 60 and len(side["history"]) == 1


def test_missing_sidecar_defaults_valid_but_nondefault_reruns(env, fake_exec):
    subj, _, _ = env
    _preproc_t1(subj)
    _run(env)  # no sidecar, all default -> skip
    assert fake_exec.calls == []
    _run(env, opts={"params": {"hmc_model": "eddy"}})  # no sidecar, non-default -> rerun
    fake_exec.assert_called("pennlinc/qsiprep")


def test_schema_emitted_by_get_module_options():
    res = get_module_options("preprocessing", None)
    assert res["hasOptions"] is True
    by = {i["name"]: i for i in res["inputs"] if i.get("kind") == "param"}
    assert by["output_resolution"]["tier"] == "basic" and by["output_resolution"]["default"] == 1.0
    assert by["b0_threshold"]["tier"] == "expert"
    assert by["threads_cap"].get("nullable") is True
    assert by["eddy_mporder"]["visibleWhen"] == {"field": "hmc_model", "equals": "eddy"}


def _n_qsiprep(fake_exec):
    return len([c for c in fake_exec.calls if "pennlinc/qsiprep:26.2.0" in c.cmd])


def test_threads_cap_does_not_change_hash_or_rerun(env, fake_exec):
    subj, _, _ = env
    a = resolve_params("preprocessing", {"params": {"b0_threshold": 50}})
    b = resolve_params("preprocessing", {"params": {"b0_threshold": 50, "threads_cap": 2}})
    assert a.hash == b.hash and b.non_defaults == {"b0_threshold": 50, "threads_cap": 2}
    _run(env, opts={"params": {"b0_threshold": 50}})
    _preproc_t1(subj)
    n = _n_qsiprep(fake_exec)
    _run(env, opts={"params": {"b0_threshold": 50, "threads_cap": 2}})
    assert _n_qsiprep(fake_exec) == n


def test_failed_rerun_then_old_params_reruns(env, fake_exec):
    subj, _, _ = env
    _run(env, opts={"params": {"b0_threshold": 50}})
    _preproc_t1(subj)
    fake_exec.script("pennlinc/qsiprep", returncode=2)
    with pytest.raises(RuntimeError):
        _run(env, opts={"params": {"b0_threshold": 60}})
    out = subj.root / "processed" / "preprocessing"
    assert read_params_hash(out) == "incomplete"
    n = _n_qsiprep(fake_exec)
    fake_exec.script("pennlinc/qsiprep", returncode=0)
    _run(env, opts={"params": {"b0_threshold": 50}})  # old params: must NOT skip
    assert _n_qsiprep(fake_exec) == n + 1
    assert read_params_hash(out) == resolve_params("preprocessing", {"params": {"b0_threshold": 50}}).hash


def test_failed_first_run_with_partial_outputs_is_not_valid(env, fake_exec):
    subj, _, _ = env
    fake_exec.script("pennlinc/qsiprep", returncode=2)
    with pytest.raises(RuntimeError):
        _run(env)
    _preproc_t1(subj)  # partial output present
    fake_exec.script("pennlinc/qsiprep", returncode=0)
    n = _n_qsiprep(fake_exec)
    _run(env)
    assert _n_qsiprep(fake_exec) == n + 1


def test_anat_none_dwi_output_counts_as_complete(env, fake_exec):
    subj, _, _ = env
    subj.add_nifti("processed/preprocessing/sub-subj-001/dwi/sub-subj-001_desc-preproc_dwi.nii.gz")
    opts = {"params": {"anat_modality": "none"}}
    from app.modules.params import resolve_params, write_params_sidecar
    write_params_sidecar(subj.root / "processed" / "preprocessing", "preprocessing",
                         resolve_params("preprocessing", opts), "qsiprep", None)
    _run(env, opts=opts)
    assert fake_exec.calls == []


def test_legacy_lone_dwi_without_anat_none_is_not_complete(env, fake_exec):
    # No sidecar, default anat_modality (T1w): a DWI-only folder is a partial/failed run and must rerun
    subj, _, _ = env
    subj.add_nifti("processed/preprocessing/sub-subj-001/dwi/sub-subj-001_desc-preproc_dwi.nii.gz")
    fake_exec.script("pennlinc/qsiprep", returncode=0)
    _run(env)
    assert _n_qsiprep(fake_exec) == 1


def test_eddy_overrides_ignored_when_hmc_not_eddy(env, fake_exec):
    cmd = _cmd(env, fake_exec, {"hmc_model": "tortoise", "eddy_repol": False})
    assert "--eddy-config" not in cmd
    assert "--shoreline-config" not in cmd


def test_native_t1_discovered_when_not_named_t1w(env, fake_exec):
    subj, logs, _ = env
    anat = subj.root / "sub-subj-001/anat"
    (anat / "sub-subj-001_T1w.nii.gz").unlink()
    alt = subj.add_nifti("sub-subj-001/anat/sub-subj-001_T1c.nii.gz")
    _docker_script(fake_exec, subj)
    _run(env)
    reg = fake_exec.assert_called("antsRegistrationSyNQuick.sh").cmd
    assert reg[reg.index("-m") + 1] == str(alt)


def test_registration_skipped_with_warning_without_native_t1(env, fake_exec):
    subj, logs, _ = env
    for p in (subj.root / "sub-subj-001/anat").glob("*.nii.gz"):
        p.unlink()
    _docker_script(fake_exec, subj)
    _run(env)
    fake_exec.assert_not_called("antsRegistrationSyNQuick.sh")
    assert any("Native T1w not found" in line for line in logs)


def test_template_and_incomplete_outputs_do_not_mark_preprocessing_complete(env, fake_exec):
    from app.core import _preprocessing_completed

    subj, _, _ = env
    subj.add_nifti("processed/preprocessing/sub-test_space-MNI152NLin2009cAsym_desc-preproc_T1w.nii.gz")
    assert not _preprocessing_completed(subj.paths)
    _run(env)
    assert _n_qsiprep(fake_exec) == 1
    _preproc_t1(subj)
    assert _preprocessing_completed(subj.paths)
    prep.mark_params_incomplete(subj.paths.processed / "preprocessing")
    assert not _preprocessing_completed(subj.paths)


def test_flagged_patch2self_cannot_run_from_saved_defaults(env, fake_exec, monkeypatch):
    from app.modules.params import validate_module_params

    saved = {"denoise_method": "patch2self"}
    with pytest.raises(ValueError):
        validate_module_params("preprocessing", saved)
    monkeypatch.setattr(prep, "load_module_defaults", lambda _: saved)
    with pytest.raises(ValueError, match="Patch2Self"):
        _run(env)
    assert not fake_exec.calls
    assert "patch2self" not in _cmd(env, fake_exec, {"denoise_method": "dwidenoise"})


def test_bids_mount_normalizes_subject_for_qsiplan_without_changing_raw_data(fake_subject):
    from pathlib import Path
    from app.core import SubjectPaths

    sp = SubjectPaths("case_pre")
    sp.processed.mkdir(parents=True)
    sp.native_anat.mkdir(parents=True)
    original = sp.native_anat / "sub-case_pre_T1w.nii.gz"
    original.write_bytes(b"t1")
    link = sp.native_folder / "sub-case_pre_epi.json"
    link.write_text('{"IntendedFor":"dwi/sub-case_pre_dwi.nii.gz"}')
    with prep._bids_mounts(sp) as mounts:
        root = Path(mounts[1].removesuffix(":/data:ro"))
        assert (root / "sub-case/anat/sub-case_T1w.nii.gz").read_bytes() == b"t1"
        assert 'dwi/sub-case_dwi.nii.gz' in (root / "sub-case/sub-case_epi.json").read_text()
        assert not (root / "processed").exists()
    assert not root.exists()
    assert original.read_bytes() == b"t1"
    assert "sub-case_pre" in link.read_text()


def test_freesurfer_license_mounted_when_available(env, fake_exec, monkeypatch, tmp_path):
    lic = tmp_path / "license.txt"
    lic.write_text("x")
    monkeypatch.setattr(prep, "resolve_freesurfer_license", lambda: lic)
    fake_exec.strict = False
    _run(env)
    assert f"{lic}:/opt/freesurfer/license.txt:ro" in fake_exec.assert_called("pennlinc/qsiprep:26.2.0").cmd
