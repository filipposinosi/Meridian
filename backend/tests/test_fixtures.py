"""Self-tests for the shared fake_subject / fake_exec fixtures."""

import os
import shutil
import subprocess

import nibabel as nib
import pytest

from app.modules import exec_utils


def test_fake_subject_layout(fake_subject):
    s = fake_subject
    assert s.id == "subj-001"
    assert s.root.is_dir()
    t1 = s.root / "sub-subj-001/anat/sub-subj-001_T1w.nii.gz"
    dwi = s.root / "sub-subj-001/dwi/sub-subj-001_dwi.nii.gz"
    assert nib.load(str(t1)).shape == (4, 4, 4)
    assert nib.load(str(dwi)).shape == (4, 4, 4, 7)
    bval = (dwi.parent / "sub-subj-001_dwi.bval").read_text().split()
    assert bval == ["0"] + ["1000"] * 6
    bvec_rows = (dwi.parent / "sub-subj-001_dwi.bvec").read_text().strip().splitlines()
    assert len(bvec_rows) == 3 and all(len(r.split()) == 7 for r in bvec_rows)
    assert (dwi.parent / "sub-subj-001_dwi.json").read_text().strip() == "{}"
    assert s.paths.native_dwi == dwi.parent
    for d in ("preprocessing", "tracts", "connectivity", "segmentations", "transformations"):
        assert (s.root / "processed" / d).is_dir()


def test_add_nifti_and_tck(fake_subject):
    p = fake_subject.add_nifti("processed/x/y.nii.gz", shape=(2, 3, 4))
    assert nib.load(str(p)).shape == (2, 3, 4)
    tck = fake_subject.add_tck("processed/tracts/a.tck", n_streamlines=3)
    raw = tck.read_bytes()
    assert raw.startswith(b"mrtrix tracks")
    assert b"\nEND\n" in raw
    assert b"count: 3" in raw


def test_run_recorded(fake_exec):
    r = subprocess.run(["mrconvert", "a", "b"])
    assert r.returncode == 0
    call = fake_exec.assert_called("mrconvert")
    assert call.cmd == ["mrconvert", "a", "b"]
    assert call.line == "mrconvert a b"
    fake_exec.assert_not_called("dwi2fod")
    with pytest.raises(AssertionError):
        fake_exec.assert_called("dwi2fod")


def test_scripted_returncode(fake_exec):
    fake_exec.script("dwi2fod", returncode=3)
    assert subprocess.run(["dwi2fod", "x"], check=False).returncode == 3
    with pytest.raises(subprocess.CalledProcessError):
        subprocess.check_call(["dwi2fod", "x"])
    with pytest.raises(subprocess.CalledProcessError):
        subprocess.check_output(["dwi2fod", "x"])
    assert subprocess.call(["dwi2fod", "x"]) == 3


def test_popen_streams_stdout(fake_exec):
    fake_exec.script("tool", stdout="l1\nl2\n")
    proc = subprocess.Popen(["tool"], stdout=subprocess.PIPE)
    assert [l.rstrip() for l in proc.stdout] == ["l1", "l2"]
    assert proc.wait() == 0
    assert proc.returncode == 0


def test_creates_files(fake_exec, tmp_path):
    out = tmp_path / "deep" / "out.nii.gz"
    other = tmp_path / "deep" / "x.txt"
    fake_exec.script("gen", creates=[out, other])
    assert not out.exists()
    subprocess.run(["gen"])
    assert nib.load(str(out)).shape
    assert other.exists() and other.stat().st_size == 0


def test_latest_script_wins(fake_exec):
    fake_exec.script("tool", returncode=1)
    fake_exec.script("tool", returncode=2)
    assert subprocess.run(["tool"]).returncode == 2


def test_strict_raises_on_unscripted(fake_exec):
    fake_exec.strict = True
    fake_exec.script("ok")
    subprocess.run(["ok"])
    with pytest.raises(AssertionError):
        subprocess.run(["unknown"])
    with pytest.raises(AssertionError):
        subprocess.Popen(["unknown"])


def test_os_system_forbidden(fake_exec):
    with pytest.raises(AssertionError):
        os.system("ls")


def test_which(fake_exec):
    assert shutil.which("nvidia-smi") is None
    fake_exec.set_gpu(True)
    assert shutil.which("nvidia-smi") is not None
    fake_exec.set_gpu(False)
    assert shutil.which("nvidia-smi") is None
    assert shutil.which("mrconvert") == "/usr/bin/mrconvert"
    fake_exec.which_missing.add("mrconvert")
    assert shutil.which("mrconvert") is None


def test_run_cmd_goes_through_fake(fake_exec):
    lines = []
    assert exec_utils.run_cmd(["x"], lines.append) == 0
    assert "$ x" in lines
    assert fake_exec.assert_called("x").cmd == ["x"]


def test_run_cmd_failure_and_cancel(fake_exec, monkeypatch):
    fake_exec.script("bad", returncode=2, stdout="oops\n")
    lines = []
    with pytest.raises(RuntimeError, match="Command failed"):
        exec_utils.run_cmd(["bad"], lines.append)
    assert "oops" in lines
    fake_exec.script("slow", stdout="a\nb\n")
    monkeypatch.setattr(exec_utils, "is_run_cancelled", lambda rid: True)
    with pytest.raises(RuntimeError, match="Cancelled"):
        exec_utils.run_cmd(["slow"], lines.append, {"run_id": "r1"})


def test_run_cancel_flag_set(clean_run_state):
    import app.core as core
    core.RUN_CANCEL["leak-probe"] = True
    core.register_process("leak-probe", object())
    assert core.is_run_cancelled("leak-probe")


def test_run_cancel_flag_does_not_leak():
    """Runs after test_run_cancel_flag_set: state must have been cleared."""
    import app.core as core
    assert core.RUN_CANCEL == {}
    assert core.ACTIVE_PROCS == {}
    assert not core.is_run_cancelled("leak-probe")
