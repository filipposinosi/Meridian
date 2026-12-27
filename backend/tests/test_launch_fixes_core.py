"""Run-queue / dependency / DICOM-conversion launch fixes."""
from pathlib import Path

import pytest

import app.core as core
from app.modules import exec_utils
from app.modules.params import resolve_params
from app.modules import segment_brain_structures as sbs

SID = "subj-001"
ACT = "mrtrix_singleshell_ss3t_ACT-hsvs"


def _touch(p: Path):
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(b"x")
    return p


# ---- dependency resolution ----------------------------------------------------------

def test_fresh_subject_reconstruction_pulls_preprocessing(fake_subject):
    assert core.resolve_module_dependencies(fake_subject.paths, ["reconstruction"]) == ["preprocessing", "reconstruction"]


def test_preprocessed_subject_autotracking_adds_reconstruction(fake_subject):
    _touch(fake_subject.root / "processed" / "preprocessing" / f"sub-{SID}_desc-preproc_T1w.nii.gz")
    assert core.resolve_module_dependencies(fake_subject.paths, ["autotracking"]) == ["reconstruction", "autotracking"]


def test_completed_dependency_not_added(fake_subject):
    _touch(fake_subject.root / "processed" / "preprocessing" / f"sub-{SID}_desc-preproc_T1w.nii.gz")
    _touch(fake_subject.root / "processed" / "mrtrix_singleshell_ss3t_noACT" / "x_ifod2_streamlines.tck")
    assert core.resolve_module_dependencies(fake_subject.paths, ["autotracking"]) == ["autotracking"]


def test_lesion_segmentation_status_uses_segmentations_lesion(fake_subject):
    sp = fake_subject.paths
    assert core._module_statuses(sp)["lesionSegmentation"]["status"] == "pending"
    _touch(sp.segmentations / "lesion" / f"sub-{SID}_space-qsiprep_desc-gliomoda_lesion.nii.gz")
    assert core._module_statuses(sp)["lesionSegmentation"]["status"] == "completed"


def test_lesion_segmentation_legacy_location_still_counts(fake_subject):
    sp = fake_subject.paths
    _touch(sp.processed / "lesion_segmentation" / f"sub-{SID}_space-qsiprep_desc-gliomoda_lesion.nii.gz")
    assert core._module_statuses(sp)["lesionSegmentation"]["status"] == "completed"


def test_detect_algorithm_finds_subject_mri_dir(fake_subject):
    sp = fake_subject.paths
    assert core.detect_algorithm(sp, None).endswith("noACT")
    _touch(sp.freesurfer / f"sub-{SID}" / "mri" / "aparc+aseg.mgz")
    assert core.detect_algorithm(sp, None) == ACT


# ---- ACT prerequisite ----------------------------------------------------------------

def _full_fastsurfer(sp):
    subj = sp.freesurfer / f"sub-{SID}"
    _touch(subj / "mri" / "aparc+aseg.mgz")
    for h in ("lh", "rh"):
        for k in ("white", "pial"):
            _touch(subj / "surf" / f"{h}.{k}")


def test_brain_structures_present_needs_surfaces(fake_subject):
    sp = fake_subject.paths
    _touch(sp.freesurfer / f"sub-{SID}" / "mri" / "aparc+aseg.mgz")
    assert not core._brain_structures_present(sp)
    _full_fastsurfer(sp)
    assert core._brain_structures_present(sp)


def test_act_segmentation_options_force_full_fastsurfer(fake_subject):
    sp = fake_subject.paths
    opts = {"reconstruction": {"choice": ACT},
            "segmentBrainStructures": {"choice": "synthseg", "inputs": {"fastsurferOptions": ["skipSurface"]}}}
    mods = ["segmentBrainStructures", "reconstruction"]
    out = core.act_segmentation_options(sp, mods, opts)
    assert out["segmentBrainStructures"]["choice"] == "fastsurfer"
    assert out["segmentBrainStructures"]["inputs"]["fastsurferOptions"] == []
    assert opts["segmentBrainStructures"]["choice"] == "synthseg"  # caller's dict untouched
    _full_fastsurfer(sp)
    assert core.act_segmentation_options(sp, mods, opts) is opts


# ---- segmentBrainStructures hash ---------------------------------------------------------

def test_input_flags_change_hash_only_when_non_default():
    base = resolve_params("segmentBrainStructures", {"choice": "fastsurfer"})
    assert sbs._with_input_flags(base, "fastsurfer", True, False).hash == base.hash
    full = sbs._with_input_flags(base, "fastsurfer", False, False)
    assert full.hash != base.hash
    syn = resolve_params("segmentBrainStructures", {"choice": "synthseg"})
    assert sbs._with_input_flags(syn, "synthseg", True, True).hash != syn.hash


# ---- run queue ----------------------------------------------------------------------------

def test_cancel_queued_run_settles_immediately(client, data_root):
    with core.RUN_LOCK:
        core.RUNS["q-1"] = {"status": "queued", "subject": SID, "module_progress": [
            {"name": "a", "status": "pending"}]}
    assert core.cancel_run("q-1")
    assert core.RUNS["q-1"]["status"] == "cancelled"
    assert core.RUNS["q-1"]["module_progress"][0]["status"] == "cancelled"
    core.RUNS.pop("q-1")


def test_execute_run_with_bad_subject_marks_error(client, data_root):
    core.RUNS["bad-1"] = {"status": "running", "subject": "../x", "module_progress": [
        {"name": "fastmod", "status": "pending"}]}
    core.TIMER.start("bad-1")
    core._execute_run("bad-1", "../x", ["fastmod"], "algo", None)
    assert core.RUNS["bad-1"]["status"] == "error"
    assert core.RUNS["bad-1"]["module_progress"][0]["status"] == "error"
    core.RUNS.pop("bad-1")


def _run_modules(monkeypatch, modules, executors, skip=()):
    ran = []

    def executor(name, action):
        def run(*_a, **_k):
            ran.append(name)
            action()
        return run
    monkeypatch.setattr(core, "MODULE_EXECUTORS", {m: executor(m, executors.get(m, lambda: None)) for m in modules})
    core.RUNS["gate"] = {"status": "running", "subject": SID, "module_progress": [
        {"name": m, "status": "pending"} for m in modules]}
    core.RUN_MODULE_SKIP["gate"] = set(skip)
    core.TIMER.start("gate")
    try:
        core._execute_run("gate", SID, modules, "algo", None)
        return ran, core.RUNS["gate"]["status"], [p["status"] for p in core.RUNS["gate"]["module_progress"]]
    finally:
        core.RUNS.pop("gate", None)
        core.RUN_MODULE_SKIP.pop("gate", None)


def test_modules_depending_on_a_failed_one_do_not_run(fake_subject, monkeypatch):
    # complete results of an OLDER preprocessing exist: they must not be used silently
    _touch(fake_subject.root / "processed" / "preprocessing" / f"sub-{SID}_desc-preproc_T1w.nii.gz")

    def fail():
        raise RuntimeError("boom")
    ran, status, progress = _run_modules(
        monkeypatch, ["preprocessing", "reconstruction", "autotracking", "segmentBrainStructures"], {"preprocessing": fail})
    assert ran == ["preprocessing", "segmentBrainStructures"]
    assert status == "error" and progress == ["error", "skipped", "skipped", "completed"]


@pytest.mark.parametrize("older_result", [True, False])
def test_module_after_a_user_skipped_dependency_needs_an_older_result(fake_subject, monkeypatch, older_result):
    if older_result:
        _touch(fake_subject.root / "processed" / "preprocessing" / f"sub-{SID}_desc-preproc_T1w.nii.gz")
    ran, _, _ = _run_modules(monkeypatch, ["preprocessing", "reconstruction"], {}, skip=["preprocessing"])
    assert ran == (["reconstruction"] if older_result else [])


def test_stream_treats_review_as_active():
    from app.routes import runs
    assert "review" in runs._RUN_ACTIVE_STATUSES


def test_terminate_processes_clears_registry_without_holding_lock():
    class P:
        pid = 1
        def poll(self):
            return 0
    core.ACTIVE_PROCS["t-1"] = [P()]
    core.terminate_processes("t-1")
    assert core.ACTIVE_PROCS["t-1"] == []


# ---- exec_utils: module skip + container names -------------------------------------------------

def test_stream_command_raises_when_module_skipped(fake_exec):
    core.RUN_MODULE_SKIP["skip-run"] = {"autotracking"}
    try:
        with pytest.raises(exec_utils.CommandCancelled):
            exec_utils.stream_command(["echo", "hi"], lambda m: None, {"run_id": "skip-run", "module": "autotracking"})
        assert fake_exec.calls == []
        # a sibling module of the same run is unaffected
        exec_utils.stream_command(["echo", "hi"], lambda m: None, {"run_id": "skip-run", "module": "other"})
        assert fake_exec.calls
    finally:
        core.RUN_MODULE_SKIP.pop("skip-run", None)


# ---- GPU detection -----------------------------------------------------------------------------

def test_gpu_needs_nvidia_runtime(fake_exec):
    fake_exec.set_gpu(True)
    assert core.detect_gpu() == (True, ["--gpus", "all"])
    fake_exec.script("info --format", stdout='{"runc":{}}')
    assert core.detect_gpu() == (False, [])
    fake_exec.set_gpu(False)
    assert core.detect_gpu() == (False, [])


def test_gpu_off_when_nvidia_smi_fails(fake_exec):
    fake_exec.set_gpu(True)
    fake_exec.script("nvidia-smi", returncode=9)
    assert core.detect_gpu() == (False, [])


# ---- DICOM conversion ----------------------------------------------------------------------------

def _conv(tmp_path, subject_id=SID):
    temp = tmp_path / "conv"
    temp.mkdir()
    core.CONVERSIONS["c-1"] = {"subject": subject_id, "temp_dir": str(temp), "status": "review"}
    core.RUNS["c-1"] = {"status": "review", "module_progress": []}
    return temp


def test_finalize_duplicate_modality_gets_run_suffix(data_root, tmp_path):
    temp = _conv(tmp_path)
    a, b = temp / "a.nii.gz", temp / "b.nii.gz"
    a.write_bytes(b"A")
    b.write_bytes(b"B")
    core.finalize_conversion("c-1", {str(a): "T1w", str(b): "T1w"})
    anat = core.SubjectPaths(SID).native_anat
    assert (anat / f"sub-{SID}_T1w.nii.gz").read_bytes() == b"A"
    assert (anat / f"sub-{SID}_run-02_T1w.nii.gz").read_bytes() == b"B"
    core.CONVERSIONS.pop("c-1"); core.RUNS.pop("c-1")


def _run_phase1(monkeypatch, tmp_path, fake_exec, returncode, make_nifti):
    import nibabel as nib
    import numpy as np
    sid = "dcm-subj"
    monkeypatch.setattr(core, "SubjectPaths", core.SubjectPaths)
    temp = tmp_path / "tmpdir"
    temp.mkdir()
    monkeypatch.setattr("tempfile.mkdtemp", lambda prefix="": str(temp))
    if make_nifti:
        nib.save(nib.Nifti1Image(np.zeros((4, 4, 6), dtype=np.float32), np.eye(4)), str(temp / "x_1.nii.gz"))
    fake_exec.script("dcm2niix", returncode=returncode)
    core.CONVERSIONS["c-2"] = {"subject": sid, "status": "running", "scans": []}
    core.RUNS["c-2"] = {"status": "running", "module_progress": [
        {"name": "Convert series", "status": "running"}, {"name": "Analyze scans", "status": "pending"}]}
    marks = []
    try:
        core._perform_all_conversion(sid, str(tmp_path), "c-2", lambda m: None, lambda p, s: marks.append((p, s)))
        return marks, None
    except RuntimeError as exc:
        return marks, exc
    finally:
        core.CONVERSIONS.pop("c-2", None); core.RUNS.pop("c-2", None)


def test_dcm2niix_nonzero_with_output_continues(data_root, monkeypatch, tmp_path, fake_exec):
    marks, exc = _run_phase1(monkeypatch, tmp_path, fake_exec, 2, True)
    assert exc is None and (0, "completed") in marks
    call = fake_exec.assert_called("dcm2niix")
    assert call.cmd[0] == "dcm2niix"


def test_dcm2niix_nonzero_without_output_fails(data_root, monkeypatch, tmp_path, fake_exec):
    marks, exc = _run_phase1(monkeypatch, tmp_path, fake_exec, 2, False)
    assert exc is not None and "dcm2niix failed" in str(exc)


def test_dcm2niix_spawned_in_new_session_and_registered(data_root, monkeypatch, tmp_path, fake_exec):
    import subprocess
    seen = {}
    real = subprocess.Popen

    def spy(*a, **kw):
        seen.update(kw)
        return real(*a, **kw)

    monkeypatch.setattr(subprocess, "Popen", spy)
    _run_phase1(monkeypatch, tmp_path, fake_exec, 0, True)
    assert seen.get("start_new_session") is True
    assert core.ACTIVE_PROCS.get("c-2")
    core.ACTIVE_PROCS.pop("c-2", None)
