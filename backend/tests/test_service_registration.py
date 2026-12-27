"""Unit tests for app.services.registration (warp-to-MNI core + helpers)."""
import os
import time
from types import SimpleNamespace
from pathlib import Path

import nibabel as nib
import numpy as np
import pytest
from fastapi import HTTPException

from app.services import registration as reg

SID = "subj-001"


@pytest.fixture(autouse=True)
def _ants_apply_writes_requested_output(request):
    """antsApplyTransforms writes its ``-o`` target (now a ``.part`` sibling swapped in atomically)."""
    if "fake_exec" not in request.fixturenames:
        return
    ex = request.getfixturevalue("fake_exec")
    orig = ex._record

    def rec(args, cwd=None, env=None):
        call, script = orig(args, cwd, env)
        argv = [str(a) for a in args]
        if argv and argv[0] == "antsApplyTransforms" and script.returncode == 0 and "-o" in argv:
            from pathlib import Path as _P
            out = _P(argv[argv.index("-o") + 1])
            out.parent.mkdir(parents=True, exist_ok=True)
            out.write_bytes(b"warped")
        return call, script
    ex._record = rec



def _nii(path: Path, scale: float = 2.0, shape=(4, 4, 4)) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    nib.save(nib.Nifti1Image(np.zeros(shape, dtype=np.float32), np.diag([scale, scale, scale, 1.0])), str(path))
    return path


@pytest.fixture
def env(fake_subject, fake_exec, monkeypatch):
    fake_exec.which_missing |= {"docker", "mri_synthstrip"}
    monkeypatch.delenv("FREESURFER_HOME", raising=False)
    ref = fake_subject.add_nifti(f"processed/preprocessing/sub-{SID}_desc-preproc_T1w.nii.gz")
    return fake_subject, fake_exec, ref


def _tp(monkeypatch, fn):
    monkeypatch.setattr(reg, "TOOL_PATHS", SimpleNamespace(installed_environment=fn))


def _temp_out(sp, base, session="sess"):
    return sp.processed / "session_temps" / session / f"{base}_mni_tmp.nii.gz"


# ---------------------------------------------------------------- helpers

def test_docker_mount_common_ancestor(tmp_path):
    a = tmp_path / "x" / "a.nii"
    b = tmp_path / "x" / "y" / "b.nii"
    assert reg._docker_mount(a, b) == str((tmp_path / "x").resolve())


def test_docker_mount_no_common_falls_back_to_root(monkeypatch):
    def boom(_):
        raise ValueError("different drives")
    monkeypatch.setattr(reg.os.path, "commonpath", boom)
    assert reg._docker_mount(Path("/a"), Path("/b")) == "/"


def test_register_session_temp_tracks_paths():
    reg._SESSION_TEMPS.pop("s-x", None)
    reg._register_session_temp("s-x", "/a")
    reg._register_session_temp("s-x", "/b")
    assert reg._SESSION_TEMPS["s-x"] == ["/a", "/b"]


@pytest.mark.parametrize("name,expected", [
    ("sub-1_aseg.nii.gz", True), ("x_dseg.nii.gz", True), ("lesion_label.nii", True),
    ("sub-1_T1w.nii.gz", False), ("dwi.nii.gz", False),
    ("sub-1_lesion.nii.gz", True), ("tumour.nii.gz", True), ("sub-1_brain_mask.nii.gz", True), ("ROI-hand.nii", True),
    ("sub-tumor01_T1w.nii.gz", False), ("sub-1_T1w_masked.nii.gz", False), ("t1w_inpainted_lesion.nii.gz", False),
    ("sub-steroid_scan.nii.gz", False),
])
def test_is_label_volume(name, expected):
    assert reg._is_label_volume(name) is expected


def test_grid_hash_stable_and_distinct():
    assert reg._grid_hash(("a", 1)) == reg._grid_hash(("a", 1))
    assert reg._grid_hash(("a", 1)) != reg._grid_hash(("a", 2))
    assert len(reg._grid_hash("k")) == 10


def test_is_native_anat_file(fake_subject):
    sp = fake_subject.paths
    assert reg._is_native_anat_file(sp.native_anat / "T1w.nii.gz", sp)
    assert not reg._is_native_anat_file(sp.processed / "tracts" / "a.nii.gz", sp)
    # fallback pattern-based branch (path not under native_anat but contains /sub-<id>/anat/)
    assert reg._is_native_anat_file(Path(f"/elsewhere/sub-{SID}/anat/x.nii.gz"), sp)


def test_skullstrip_cache_path_strips_extension_and_is_hashed(fake_subject):
    sp = fake_subject.paths
    p1 = reg._get_skull_stripped_cache_path(Path("/a/T1w.nii.gz"), sp)
    p2 = reg._get_skull_stripped_cache_path(Path("/b/T1w.nii.gz"), sp)
    assert p1.parent.is_dir() and p1.name.startswith("T1w_") and p1.name.endswith("_brain.nii.gz")
    assert p1 != p2
    assert reg._get_skull_stripped_cache_path(Path("/a/x.mgz"), sp).name.startswith("x_")


def test_has_skullstrip_method(fake_exec, monkeypatch):
    fake_exec.which_missing |= {"docker", "mri_synthstrip"}
    monkeypatch.delenv("FREESURFER_HOME", raising=False)
    _tp(monkeypatch, lambda name: None)
    assert reg._has_skullstrip_method() is False
    fake_exec.which_missing.discard("docker")
    assert reg._has_skullstrip_method() is True
    fake_exec.which_missing.add("docker")
    monkeypatch.setenv("FREESURFER_HOME", "/fs")
    fake_exec.which_missing.discard("mri_synthstrip")
    assert reg._has_skullstrip_method() is True


def test_has_skullstrip_method_hdbet_env(fake_exec, monkeypatch, tmp_path):
    fake_exec.which_missing |= {"docker", "mri_synthstrip"}
    monkeypatch.delenv("FREESURFER_HOME", raising=False)
    (tmp_path / "bin").mkdir()
    (tmp_path / "bin" / "python").touch()
    _tp(monkeypatch, lambda name: tmp_path)
    assert reg._has_skullstrip_method() is True

    def boom(name):
        raise RuntimeError
    _tp(monkeypatch, boom)
    assert reg._has_skullstrip_method() is False


def test_find_cached_skullstrip_fallback(fake_subject):
    sp = fake_subject.paths
    src = Path("/x/T1w.nii.gz")
    cache = reg._get_skull_stripped_cache_path(src, sp)
    assert reg._find_cached_skullstrip_fallback(src, sp, cache) is None
    old = cache.parent / "T1w_deadbeef_brain.nii.gz"
    new = cache.parent / "T1w_cafe0000_brain.nii.gz"
    old.touch()
    new.touch()
    os.utime(old, (time.time() - 100, time.time() - 100))
    assert reg._find_cached_skullstrip_fallback(src, sp, cache) == new
    cache.touch()
    assert reg._find_cached_skullstrip_fallback(src, sp, cache) == cache


def test_find_cached_skullstrip_fallback_loose_glob(fake_subject):
    sp = fake_subject.paths
    src = Path("/x/T1w.nii.gz")
    cache = reg._get_skull_stripped_cache_path(src, sp)
    loose = cache.parent / "T1w-something-brain.nii.gz"
    loose.touch()
    assert reg._find_cached_skullstrip_fallback(src, sp, cache) == loose


def test_find_native_t1w_preference_order(fake_subject):
    sp = fake_subject.paths
    t1 = sp.native_anat / f"sub-{SID}_T1w.nii.gz"
    assert reg._find_native_t1w(sp) == t1
    t1.unlink()
    assert reg._find_native_t1w(sp) is None
    other = sp.native_anat / "flair.nii.gz"
    other.touch()
    assert reg._find_native_t1w(sp) == other  # any-file fallback
    t1like = sp.native_anat / "mprage_T1.nii.gz"
    t1like.touch()
    assert reg._find_native_t1w(sp) == t1like
    (sp.native_anat / f"sub-{SID}_T1c.nii.gz").touch()
    assert reg._find_native_t1w(sp).name == f"sub-{SID}_T1c.nii.gz"


def test_find_native_t1w_uncompressed(fake_subject):
    sp = fake_subject.paths
    (sp.native_anat / f"sub-{SID}_T1w.nii.gz").unlink()
    (sp.native_anat / "foo.nii").touch()
    assert reg._find_native_t1w(sp).name == "foo.nii"
    (sp.native_anat / "t1x.nii").touch()
    assert reg._find_native_t1w(sp).name == "t1x.nii"


# --------------------------------------------- _ensure_skull_stripped_generic

def test_skullstrip_skips_4d_label_and_unreadable(fake_subject, tmp_path):
    sp = fake_subject.paths
    four_d = _nii(tmp_path / "d.nii.gz", shape=(3, 3, 3, 2))
    assert reg._ensure_skull_stripped_generic(four_d, sp, tmp_path / "c.nii.gz") is None
    lab = _nii(tmp_path / "x_aseg.nii.gz")
    assert reg._ensure_skull_stripped_generic(lab, sp, tmp_path / "c.nii.gz") is None
    assert reg._ensure_skull_stripped_generic(tmp_path / "missing.nii.gz", sp, tmp_path / "c.nii.gz") is None


def test_skullstrip_fresh_cache_reused(fake_subject, fake_exec, tmp_path):
    sp = fake_subject.paths
    src = _nii(tmp_path / "t1.nii.gz")
    cache = tmp_path / "cache.nii.gz"
    cache.touch()
    os.utime(src, (time.time() - 50, time.time() - 50))
    assert reg._ensure_skull_stripped_generic(src, sp, cache) == cache
    assert fake_exec.calls == []


def test_skullstrip_no_backend_uses_stale_cache_or_none(fake_subject, fake_exec, monkeypatch, tmp_path):
    sp = fake_subject.paths
    fake_exec.which_missing |= {"docker", "mri_synthstrip"}
    monkeypatch.delenv("FREESURFER_HOME", raising=False)
    _tp(monkeypatch, lambda n: None)
    src = _nii(tmp_path / "t1.nii.gz")
    cache = reg._get_skull_stripped_cache_path(src, sp)
    assert reg._ensure_skull_stripped_generic(src, sp, cache) is None
    cache.touch()
    os.utime(cache, (time.time() - 500, time.time() - 500))  # stale
    assert reg._ensure_skull_stripped_generic(src, sp, cache) == cache


def test_skullstrip_synthstrip_native(fake_subject, fake_exec, monkeypatch, tmp_path):
    sp = fake_subject.paths
    monkeypatch.setenv("FREESURFER_HOME", "/fs")
    fake_exec.which_missing.add("docker")
    src = _nii(tmp_path / "t1.nii.gz")
    cache = tmp_path / "out" / "brain.nii.gz"
    fake_exec.script("mri_synthstrip", creates=[cache])
    assert reg._ensure_skull_stripped_generic(src, sp, cache) == cache
    argv = fake_exec.assert_called("mri_synthstrip").cmd
    assert argv == ["mri_synthstrip", "-i", str(src), "-o", str(cache), "--no-csf"]


@pytest.mark.parametrize("gpu", [False, True])
def test_skullstrip_docker_image_and_mounts(fake_subject, fake_exec, monkeypatch, tmp_path, gpu):
    sp = fake_subject.paths
    monkeypatch.delenv("FREESURFER_HOME", raising=False)
    monkeypatch.delenv("NVIDIA_VISIBLE_DEVICES", raising=False)
    fake_exec.set_gpu(gpu)
    src = _nii(tmp_path / "t1.nii.gz")
    cache = tmp_path / "out" / "brain.nii.gz"
    fake_exec.script("synthstrip", creates=[cache])
    assert reg._ensure_skull_stripped_generic(src, sp, cache) == cache
    cmd = fake_exec.assert_called("synthstrip").cmd
    assert ("--gpus" in cmd) is gpu
    assert cmd[cmd.index("-i") + 1] == "/input/t1.nii.gz"
    assert cmd[cmd.index("-o") + 1] == "/output/brain.nii.gz"
    assert ("freesurfer/synthstrip:1.8-gpu" if gpu else "freesurfer/synthstrip:1.8") in cmd


def test_skullstrip_docker_gpu_via_env(fake_subject, fake_exec, monkeypatch, tmp_path):
    sp = fake_subject.paths
    monkeypatch.delenv("FREESURFER_HOME", raising=False)
    monkeypatch.setenv("NVIDIA_VISIBLE_DEVICES", "all")
    src = _nii(tmp_path / "t1.nii.gz")
    cache = tmp_path / "brain.nii.gz"
    fake_exec.script("synthstrip", creates=[cache])
    reg._ensure_skull_stripped_generic(src, sp, cache)
    assert "--gpus" in fake_exec.assert_called("synthstrip").cmd


def test_skullstrip_hdbet_fallback_and_stale_salvage(fake_subject, fake_exec, monkeypatch, tmp_path):
    sp = fake_subject.paths
    monkeypatch.delenv("FREESURFER_HOME", raising=False)
    fake_exec.which_missing.add("docker")
    env_dir = tmp_path / "env"
    (env_dir / "bin").mkdir(parents=True)
    (env_dir / "bin" / "python").touch()
    _tp(monkeypatch, lambda n: env_dir)
    src = _nii(tmp_path / "t1.nii.gz")
    cache = tmp_path / "out" / "brain.nii.gz"
    fake_exec.script("hd_bet", creates=[cache])
    assert reg._ensure_skull_stripped_generic(src, sp, cache) == cache
    assert fake_exec.assert_called("hd_bet").cmd[1:3] == ["-m", "hd_bet"]


def test_skullstrip_all_backends_fail_returns_none(fake_subject, fake_exec, monkeypatch, tmp_path):
    sp = fake_subject.paths
    monkeypatch.delenv("FREESURFER_HOME", raising=False)
    _tp(monkeypatch, lambda n: None)
    src = _nii(tmp_path / "t1.nii.gz")
    cache = tmp_path / "out" / "brain.nii.gz"
    fake_exec.script("synthstrip", returncode=1)
    assert reg._ensure_skull_stripped_generic(src, sp, cache) is None


# ------------------------------------------------------- _warp_to_mni_core

def test_warp_source_missing_404(env):
    sub, _, _ = env
    with pytest.raises(HTTPException) as e:
        reg._warp_to_mni_core(sub.paths, sub.root, "processed/nope.nii.gz", "s")
    assert e.value.status_code == 404


def test_warp_no_reference_shows_file_as_is(fake_subject, fake_exec):
    src = _nii(fake_subject.root / "processed" / "x.nii.gz")
    out = reg._warp_to_mni_core(fake_subject.paths, fake_subject.root, "processed/x.nii.gz", "s")
    assert out == {"display_path": "processed/x.nii.gz", "is_temp": False, "source_space": "native", "registered": False}
    assert src.exists() and not fake_exec.calls


def test_warp_preproc_and_same_grid_passthrough(env):
    sub, ex, ref = env
    rel = str(ref.relative_to(sub.root))
    out = reg._warp_to_mni_core(sub.paths, sub.root, rel, "s")
    assert out == {"display_path": rel, "is_temp": False, "source_space": "mni", "registered": False}
    same = sub.add_nifti("processed/tracts/same_grid.nii.gz")
    rel2 = str(same.relative_to(sub.root))
    assert reg._warp_to_mni_core(sub.paths, sub.root, rel2, "s")["registered"] is False
    assert ex.calls == []


def test_warp_unreadable_affine_400(env):
    sub, _, _ = env
    bad = sub.root / "processed" / "bad.nii.gz"
    bad.write_bytes(b"not nifti")
    with pytest.raises(HTTPException) as e:
        reg._warp_to_mni_core(sub.paths, sub.root, "processed/bad.nii.gz", "s")
    assert e.value.status_code == 400


def test_warp_ants_registers_then_applies(env):
    sub, ex, ref = env
    _nii(sub.root / "processed" / "other" / "scan.nii.gz")
    out_path = _temp_out(sub.paths, "scan")
    ex.script("antsRegistrationSyNQuick.sh", creates=[])  # mat created below via hook
    key = reg._grid_hash(reg._nib_affine_key(sub.root / "processed/other/scan.nii.gz"))
    mat = sub.paths.transformations / f"grid-{key}_to_qsiprep" / "output0GenericAffine.mat"
    ex.script("antsRegistrationSyNQuick.sh", creates=[mat])
    ex.script("antsApplyTransforms", creates=[out_path])
    res = reg._warp_to_mni_core(sub.paths, sub.root, "processed/other/scan.nii.gz", "sess")
    assert res == {"display_path": str(out_path.relative_to(sub.root)), "is_temp": True,
                   "source_space": "other", "registered": True}
    r = ex.assert_called("antsRegistrationSyNQuick.sh").cmd
    assert r[:3] == ["antsRegistrationSyNQuick.sh", "-d", "3"]
    assert r[r.index("-f") + 1] == str(ref)
    assert r[r.index("-t") + 1] == "a"
    a = ex.assert_called("antsApplyTransforms").cmd
    assert "-e" not in a and "-n" not in a
    assert a[a.index("-t") + 1] == str(mat)
    # second call: cached output, no new tool calls
    n = len(ex.calls)
    again = reg._warp_to_mni_core(sub.paths, sub.root, "processed/other/scan.nii.gz", "sess")
    assert again["registered"] and len(ex.calls) == n


def test_warp_ants_cached_transform_skips_registration_and_4d_flag(env):
    sub, ex, _ = env
    src = _nii(sub.root / "processed" / "other" / "dwi.nii.gz", shape=(3, 3, 3, 2))
    key = reg._grid_hash(reg._nib_affine_key(src))
    mat = sub.paths.transformations / f"grid-{key}_to_qsiprep" / "output0GenericAffine.mat"
    mat.parent.mkdir(parents=True)
    mat.touch()
    ex.script("antsApplyTransforms", creates=[_temp_out(sub.paths, "dwi")])
    reg._warp_to_mni_core(sub.paths, sub.root, "processed/other/dwi.nii.gz", "sess")
    ex.assert_not_called("antsRegistrationSyNQuick")
    a = ex.assert_called("antsApplyTransforms").cmd
    assert a[a.index("-e") + 1] == "3"


def test_warp_ants_registration_failure_500(env):
    sub, ex, _ = env
    _nii(sub.root / "processed" / "other" / "scan.nii.gz")
    ex.script("antsRegistrationSyNQuick.sh", returncode=1)
    with pytest.raises(HTTPException) as e:
        reg._warp_to_mni_core(sub.paths, sub.root, "processed/other/scan.nii.gz", "s")
    assert e.value.status_code == 500 and "ANTs registration failed" in e.value.detail


def test_warp_ants_apply_failure_500(env):
    sub, ex, _ = env
    src = _nii(sub.root / "processed" / "other" / "scan.nii.gz")
    key = reg._grid_hash(reg._nib_affine_key(src))
    mat = sub.paths.transformations / f"grid-{key}_to_qsiprep" / "output0GenericAffine.mat"
    mat.parent.mkdir(parents=True)
    mat.touch()
    ex.script("antsApplyTransforms", returncode=2)
    with pytest.raises(HTTPException) as e:
        reg._warp_to_mni_core(sub.paths, sub.root, "processed/other/scan.nii.gz", "s")
    assert e.value.status_code == 500 and "antsApplyTransforms failed" in e.value.detail


def test_warp_label_volume_without_transform_is_returned_native(env):
    sub, ex, _ = env
    _nii(sub.root / "processed" / "other" / "x_dseg.nii.gz")
    res = reg._warp_to_mni_core(sub.paths, sub.root, "processed/other/x_dseg.nii.gz", "s")
    assert res == {"display_path": "processed/other/x_dseg.nii.gz", "is_temp": False,
                   "source_space": "native", "registered": False}
    assert ex.calls == []


def test_warp_label_volume_with_transform_uses_nearest_neighbor(env):
    sub, ex, _ = env
    src = _nii(sub.root / "processed" / "other" / "x_dseg.nii.gz")
    key = reg._grid_hash(reg._nib_affine_key(src))
    mat = sub.paths.transformations / f"grid-{key}_to_qsiprep" / "output0GenericAffine.mat"
    mat.parent.mkdir(parents=True)
    mat.touch()
    ex.script("antsApplyTransforms", creates=[_temp_out(sub.paths, "x_dseg")])
    reg._warp_to_mni_core(sub.paths, sub.root, "processed/other/x_dseg.nii.gz", "sess")
    a = ex.assert_called("antsApplyTransforms").cmd
    assert a[a.index("-n") + 1] == "NearestNeighbor"
    ex.assert_not_called("antsRegistrationSyNQuick")


def test_warp_session_id_sanitised(env):
    sub, ex, _ = env
    src = _nii(sub.root / "processed" / "other" / "scan.nii.gz")
    key = reg._grid_hash(reg._nib_affine_key(src))
    mat = sub.paths.transformations / f"grid-{key}_to_qsiprep" / "output0GenericAffine.mat"
    mat.parent.mkdir(parents=True)
    mat.touch()
    out = _temp_out(sub.paths, "scan", "a_b_c")
    ex.script("antsApplyTransforms", creates=[out])
    res = reg._warp_to_mni_core(sub.paths, sub.root, "processed/other/scan.nii.gz", "a/b c")
    assert "session_temps/a_b_c/" in res["display_path"]


def test_warp_segmentation_native_registers_t1_and_applies_nn(env):
    sub, ex, ref = env
    t1 = sub.paths.native_anat / f"sub-{SID}_T1w.nii.gz"
    nib.save(nib.Nifti1Image(np.zeros((4, 4, 4), np.float32), np.diag([2, 2, 2, 1.0])), str(t1))
    seg = _nii(sub.root / "processed" / "segmentations" / "synthseg.nii.gz")
    mat = sub.paths.transformations / "native_to_qsiprep" / "output0GenericAffine.mat"
    ex.script("antsRegistrationSyNQuick.sh", creates=[mat])
    ex.script("antsApplyTransforms", creates=[_temp_out(sub.paths, "synthseg")])
    res = reg._warp_to_mni_core(sub.paths, sub.root, "processed/segmentations/synthseg.nii.gz", "sess")
    assert res["source_space"] == "native" and res["registered"]
    r = ex.assert_called("antsRegistrationSyNQuick.sh").cmd
    assert r[r.index("-m") + 1] == str(t1)  # no skull-strip backend -> original T1
    a = ex.assert_called("antsApplyTransforms").cmd
    assert a[a.index("-n") + 1] == "NearestNeighbor" and a[a.index("-i") + 1] == str(seg)


def test_warp_segmentation_registration_failure_500(env):
    sub, ex, _ = env
    _nii(sub.paths.native_anat / f"sub-{SID}_T1w.nii.gz")
    _nii(sub.root / "processed" / "segmentations" / "synthseg.nii.gz")
    ex.script("antsRegistrationSyNQuick.sh", returncode=1)
    with pytest.raises(HTTPException) as e:
        reg._warp_to_mni_core(sub.paths, sub.root, "processed/segmentations/synthseg.nii.gz", "s")
    assert e.value.status_code == 500


def test_warp_segmentation_apply_failure_500(env):
    sub, ex, _ = env
    _nii(sub.paths.native_anat / f"sub-{SID}_T1w.nii.gz")
    _nii(sub.root / "processed" / "segmentations" / "synthseg.nii.gz")
    mat = sub.paths.transformations / "native_to_qsiprep" / "output0GenericAffine.mat"
    mat.parent.mkdir(parents=True)
    mat.touch()
    ex.script("antsApplyTransforms", returncode=1)
    with pytest.raises(HTTPException) as e:
        reg._warp_to_mni_core(sub.paths, sub.root, "processed/segmentations/synthseg.nii.gz", "s")
    assert "antsApplyTransforms failed" in e.value.detail


def test_warp_segmentation_without_t1_returned_unregistered(env):
    sub, ex, _ = env
    (sub.paths.native_anat / f"sub-{SID}_T1w.nii.gz").unlink()
    _nii(sub.root / "processed" / "segmentations" / "synthseg.nii.gz")
    res = reg._warp_to_mni_core(sub.paths, sub.root, "processed/segmentations/synthseg.nii.gz", "s")
    assert res["registered"] is False and res["source_space"] == "native"
    assert ex.calls == []


def test_warp_freesurfer_aseg_uses_orig_mgz(env):
    sub, ex, _ = env
    mri = sub.paths.freesurfer / f"sub-{SID}" / "mri"
    mri.mkdir(parents=True)
    (mri / "orig.mgz").touch()
    _nii(sub.root / "derivatives" / "freesurfer" / "aseg.nii.gz")
    mat = sub.paths.transformations / "freesurfer_to_qsiprep" / "output0GenericAffine.mat"
    ex.script("antsRegistrationSyNQuick.sh", creates=[mat])
    ex.script("antsApplyTransforms", creates=[_temp_out(sub.paths, "aseg")])
    res = reg._warp_to_mni_core(sub.paths, sub.root, "derivatives/freesurfer/aseg.nii.gz", "sess")
    assert res["source_space"] == "freesurfer"
    r = ex.assert_called("antsRegistrationSyNQuick.sh").cmd
    assert r[r.index("-m") + 1] == str(mri / "orig.mgz")


def test_warp_native_anat_label_uses_native_t1_transform(env):
    sub, ex, _ = env
    t1 = sub.paths.native_anat / f"sub-{SID}_T1w.nii.gz"
    _nii(t1)
    lesion = _nii(sub.paths.native_anat / "lesion_label.nii.gz", scale=2.0)
    mat = sub.paths.transformations / "native_to_qsiprep" / "output0GenericAffine.mat"
    ex.script("antsRegistrationSyNQuick.sh", creates=[mat])
    ex.script("antsApplyTransforms", creates=[_temp_out(sub.paths, "lesion_label")])
    res = reg._warp_to_mni_core(sub.paths, sub.root, f"sub-{SID}/anat/lesion_label.nii.gz", "sess")
    assert res["source_space"] == "native" and res["registered"]
    assert ex.assert_called("antsRegistrationSyNQuick.sh").cmd[
        ex.assert_called("antsRegistrationSyNQuick.sh").cmd.index("-m") + 1] == str(t1)
    a = ex.assert_called("antsApplyTransforms").cmd
    assert a[a.index("-i") + 1] == str(lesion)


def test_warp_native_anat_label_cached_transform_apply_failure(env):
    sub, ex, _ = env
    _nii(sub.paths.native_anat / f"sub-{SID}_T1w.nii.gz")
    _nii(sub.paths.native_anat / "lesion_label.nii.gz")
    mat = sub.paths.transformations / "native_to_qsiprep" / "output0GenericAffine.mat"
    mat.parent.mkdir(parents=True)
    mat.touch()
    ex.script("antsApplyTransforms", returncode=1)
    with pytest.raises(HTTPException) as e:
        reg._warp_to_mni_core(sub.paths, sub.root, f"sub-{SID}/anat/lesion_label.nii.gz", "s")
    assert e.value.status_code == 500


def test_warp_native_anat_label_registration_failure_falls_through(env):
    sub, ex, _ = env
    _nii(sub.paths.native_anat / f"sub-{SID}_T1w.nii.gz")
    _nii(sub.paths.native_anat / "lesion_label.nii.gz")
    ex.script("antsRegistrationSyNQuick.sh", returncode=1)
    res = reg._warp_to_mni_core(sub.paths, sub.root, f"sub-{SID}/anat/lesion_label.nii.gz", "s")
    # label volume with no grid transform -> returned untouched
    assert res["registered"] is False


def test_warp_native_anat_uses_skull_stripped_copy(env, monkeypatch):
    sub, ex, _ = env
    src = _nii(sub.paths.native_anat / "flair.nii.gz")
    stripped = tmp = sub.paths.processed / "cache" / "skullstrip" / "flair_brain.nii.gz"
    _nii(stripped)
    monkeypatch.setattr(reg, "_ensure_skull_stripped_generic", lambda s, sp, c: stripped)
    key = reg._grid_hash(reg._nib_affine_key(stripped))
    mat = sub.paths.transformations / f"grid-{key}_to_qsiprep" / "output0GenericAffine.mat"
    ex.script("antsRegistrationSyNQuick.sh", creates=[mat])
    ex.script("antsApplyTransforms", creates=[_temp_out(sub.paths, "flair")])
    reg._warp_to_mni_core(sub.paths, sub.root, f"sub-{SID}/anat/flair.nii.gz", "sess")
    r = ex.assert_called("antsRegistrationSyNQuick.sh").cmd
    assert r[r.index("-m") + 1] == str(tmp)
    assert src.exists()


def test_is_within_is_component_wise(tmp_path):
    from app.services.registration import _is_within
    base = tmp_path / "processed" / "segmentations"
    assert _is_within(base / "aseg.nii.gz", base)
    assert not _is_within(tmp_path / "processed" / "segmentations-old" / "a.nii.gz", base)


def test_warp_parcellation_uses_skull_stripped_reference_when_qsiprep_t1_missing(fake_subject, fake_exec, monkeypatch):
    # e.g. "black": preprocessing/ keeps only the skull-stripped ACPC T1 the viewer displays
    fake_exec.which_missing |= {"docker", "mri_synthstrip"}
    monkeypatch.delenv("FREESURFER_HOME", raising=False)
    sp = fake_subject.paths
    ref = fake_subject.add_nifti(f"processed/preprocessing/sub-{SID}_desc-preproc_T1w_skull_stripped.nii.gz")
    t1 = sp.native_anat / f"sub-{SID}_T1w.nii.gz"
    nib.save(nib.Nifti1Image(np.zeros((4, 4, 4), np.float32), np.diag([2, 2, 2, 1.0])), str(t1))
    rel = f"derivatives/freesurfer/sub-{SID}/mri/aparc+aseg_space-native.nii.gz"
    seg = _nii(fake_subject.root / rel)
    mat = sp.transformations / "native_to_qsiprep" / "output0GenericAffine.mat"
    fake_exec.script("antsRegistrationSyNQuick.sh", creates=[mat])
    fake_exec.script("antsApplyTransforms", creates=[_temp_out(sp, "aparc+aseg_space-native")])
    assert sp.structural_preproc is None and sp.display_reference == ref
    res = reg._warp_to_mni_core(sp, fake_subject.root, rel, "sess")
    assert res["registered"] and res["source_space"] == "native"
    r = fake_exec.assert_called("antsRegistrationSyNQuick.sh").cmd
    assert r[r.index("-f") + 1] == str(ref)
    a = fake_exec.assert_called("antsApplyTransforms").cmd
    assert a[a.index("-r") + 1] == str(ref) and a[a.index("-i") + 1] == str(seg)
