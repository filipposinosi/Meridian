"""HTTP-level tests for app/routes/registration.py (all external tools faked)."""
import os
import threading
import time

import pytest

from app.services.nifti_tree import _nib_affine_key
from app.services.registration import _grid_hash

SID = "subj-001"
BASE = f"/api/subjects/{SID}"
MNI_REL = f"processed/preprocessing/sub-{SID}_desc-preproc_T1w.nii.gz"
NATIVE_REL = f"sub-{SID}/anat/sub-{SID}_T1w.nii.gz"
NATIVE_OUT = f"sub-{SID}/anat/sub-{SID}_T1w_space-mni.nii.gz"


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


@pytest.fixture
def reg(fake_subject, fake_exec, monkeypatch):
    """Subject with native (4^3) and MNI/qsiprep (5^3) references."""
    fake_subject.add_nifti(MNI_REL, shape=(5, 5, 5))
    fake_exec.strict = True
    root = fake_subject.root
    xf = root / "processed" / "transformations"
    fake_exec.script("antsRegistrationSyNQuick.sh",
                     creates=[xf / "native_to_qsiprep" / "output0GenericAffine.mat"])
    fake_exec.script("antsApplyTransforms", creates=[root / NATIVE_OUT])
    fake_subject.xf = xf
    return fake_subject


def _post(client, source, target="mni", sid=SID):
    return client.post(f"/api/subjects/{sid}/register-file",
                       json={"source_path": source, "target_space": target})


# ---------------------------------------------------------------- register-file
def test_cache_miss_runs_one_registration_and_one_apply(client, reg, fake_exec):
    r = _post(client, NATIVE_REL)
    assert r.status_code == 200
    assert r.json() == {"output_path": NATIVE_OUT}
    assert (reg.root / NATIVE_OUT).exists()
    assert (reg.xf / "native_to_qsiprep" / "output0GenericAffine.mat").exists()
    assert len(fake_exec.find("antsRegistrationSyNQuick.sh")) == 1
    apply_calls = fake_exec.find("antsApplyTransforms")
    assert len(apply_calls) == 1
    assert str(reg.root / MNI_REL) in apply_calls[0].line  # reference = MNI image


def test_cache_hit_skips_registration(client, reg, fake_exec):
    mat = reg.xf / "native_to_qsiprep" / "output0GenericAffine.mat"
    mat.parent.mkdir(parents=True)
    mat.touch()
    r = _post(client, NATIVE_REL)
    assert r.status_code == 200
    fake_exec.assert_not_called("antsRegistrationSyNQuick.sh")
    assert len(fake_exec.find("antsApplyTransforms")) == 1


def test_reverse_cached_transform_applied_inverted(client, reg, fake_exec):
    rev = reg.xf / "qsiprep_to_native" / "output0GenericAffine.mat"
    rev.parent.mkdir(parents=True)
    rev.touch()
    r = _post(client, NATIVE_REL)
    assert r.status_code == 200
    fake_exec.assert_not_called("antsRegistrationSyNQuick.sh")
    call = fake_exec.assert_called("antsApplyTransforms")
    assert f"[{rev},1]" in call.line


def test_cache_dir_without_matrix_recomputes(client, reg, fake_exec):
    (reg.xf / "native_to_qsiprep").mkdir(parents=True)  # empty/corrupt cache dir
    assert _post(client, NATIVE_REL).status_code == 200
    assert len(fake_exec.find("antsRegistrationSyNQuick.sh")) == 1


def test_existing_output_not_reapplied(client, reg, fake_exec):
    out = reg.root / NATIVE_OUT
    out.write_bytes(b"cached")
    future = time.time() + 60
    os.utime(out, (future, future))
    mat = reg.xf / "native_to_qsiprep" / "output0GenericAffine.mat"
    mat.parent.mkdir(parents=True)
    mat.touch()
    r = _post(client, NATIVE_REL)
    assert r.status_code == 200 and r.json()["output_path"] == NATIVE_OUT
    assert fake_exec.calls == []


def test_stale_or_empty_output_is_rewarped(client, reg, fake_exec):
    out = reg.root / NATIVE_OUT
    mat = reg.xf / "native_to_qsiprep" / "output0GenericAffine.mat"
    mat.parent.mkdir(parents=True)
    mat.touch()
    out.write_bytes(b"old")  # older than the source below
    past = time.time() - 600
    os.utime(out, (past, past))
    assert _post(client, NATIVE_REL).status_code == 200
    assert len(fake_exec.find("antsApplyTransforms")) == 1 and out.read_bytes() == b"warped"
    out.write_bytes(b"")  # empty leftover from a killed run
    assert _post(client, NATIVE_REL).status_code == 200
    assert len(fake_exec.find("antsApplyTransforms")) == 2


def test_label_and_mask_sources_use_nearest_neighbor_others_do_not(client, reg, fake_exec):
    mat = reg.xf / "native_to_qsiprep" / "output0GenericAffine.mat"
    mat.parent.mkdir(parents=True)
    mat.touch()
    assert _post(client, NATIVE_REL).status_code == 200
    for name in (f"sub-{SID}_aseg.nii.gz", f"sub-{SID}_lesion-mask.nii.gz"):
        reg.add_nifti(f"sub-{SID}/anat/{name}", shape=(4, 4, 4))
        assert _post(client, f"sub-{SID}/anat/{name}").status_code == 200
    calls = fake_exec.find("antsApplyTransforms")
    assert [c.cmd[c.cmd.index("-n") + 1] if "-n" in c.cmd else None for c in calls] == [
        None, "NearestNeighbor", "NearestNeighbor"]


def test_failed_apply_leaves_no_output_or_part_file(client, reg, fake_exec):
    mat = reg.xf / "native_to_qsiprep" / "output0GenericAffine.mat"
    mat.parent.mkdir(parents=True)
    mat.touch()
    fake_exec.script("antsApplyTransforms", returncode=1)
    assert _post(client, NATIVE_REL).status_code == 500
    anat = (reg.root / NATIVE_OUT).parent
    assert not (reg.root / NATIVE_OUT).exists() and not list(anat.glob("*.part*"))


def test_mni_named_source_inferred_as_mni(client, reg, fake_exec):
    """A file on the qsiprep grid is 'mni'; asking for native runs mni->native."""
    fake_exec.script("antsRegistrationSyNQuick.sh",
                     creates=[reg.xf / "qsiprep_to_native" / "output0GenericAffine.mat"])
    out = f"processed/preprocessing/sub-{SID}_desc-preproc_T1w_space-native.nii.gz"
    fake_exec.script("antsApplyTransforms", creates=[reg.root / out])
    r = _post(client, MNI_REL, target="native")
    assert r.status_code == 200 and r.json() == {"output_path": out}
    reg_call = fake_exec.assert_called("antsRegistrationSyNQuick.sh")
    assert f"-m {reg.root / MNI_REL}" in reg_call.line
    assert f"-f {reg.root / NATIVE_REL}" in reg_call.line


def test_dwi_shares_native_grid_and_is_inferred_native(client, reg, fake_exec):
    """4D DWI is compared by its first 3 dims/affine: same grid as native T1 -> 'native'."""
    dwi = f"sub-{SID}/dwi/sub-{SID}_dwi.nii.gz"
    out = f"sub-{SID}/dwi/sub-{SID}_dwi_space-mni.nii.gz"
    fake_exec.script("antsApplyTransforms", creates=[reg.root / out])
    r = _post(client, dwi)
    assert r.status_code == 200 and r.json() == {"output_path": out}
    assert "native_to_qsiprep" in fake_exec.assert_called("antsRegistrationSyNQuick.sh").line


def test_same_space_copies_without_tools(client, reg, fake_exec):
    r = _post(client, MNI_REL, target="mni")
    out = f"processed/preprocessing/sub-{SID}_desc-preproc_T1w_space-mni.nii.gz"
    assert r.status_code == 200 and r.json() == {"output_path": out}
    assert (reg.root / out).read_bytes() == (reg.root / MNI_REL).read_bytes()
    assert fake_exec.calls == []


def test_target_space_is_case_insensitive(client, reg, fake_exec):
    assert _post(client, MNI_REL, target="MNI").status_code == 200


def test_invalid_target_space(client, reg, fake_exec):
    r = _post(client, NATIVE_REL, target="atlas")
    assert r.status_code == 400 and "Invalid target space" in r.json()["detail"]
    assert fake_exec.calls == []


def test_target_reference_missing(client, reg, fake_exec):
    r = _post(client, NATIVE_REL, target="freesurfer")
    assert r.status_code == 400 and "reference image not found" in r.json()["detail"]


def test_unknown_source_space_rejected(client, reg, fake_exec):
    reg.add_nifti("processed/other/odd.nii.gz", shape=(7, 7, 7))
    r = _post(client, "processed/other/odd.nii.gz")
    assert r.status_code == 400 and "Cannot infer source space" in r.json()["detail"]
    assert fake_exec.calls == []


def test_missing_source_404(client, reg):
    assert _post(client, "processed/nope.nii.gz").status_code == 404


def test_unknown_subject_404(client, reg):
    assert _post(client, NATIVE_REL, sid="ghost").status_code == 404


@pytest.mark.parametrize("src", ["../subj-002/x.nii.gz", "/etc/hosts",
                                 "sub-subj-001/../../subj-002/x.nii.gz"])
def test_traversal_source_rejected(client, reg, fake_exec, src):
    r = _post(client, src)
    assert r.status_code == 400
    assert fake_exec.calls == []


@pytest.mark.parametrize("body", [{}, {"source_path": "a"}, {"target_space": "mni"}])
def test_invalid_body_422(client, reg, body):
    assert client.post(f"{BASE}/register-file", json=body).status_code == 422


def test_ants_registration_failure_500(client, reg, fake_exec):
    fake_exec.script("antsRegistrationSyNQuick.sh", returncode=1)
    r = _post(client, NATIVE_REL)
    assert r.status_code == 500 and "ANTs registration failed" in r.json()["detail"]
    fake_exec.assert_not_called("antsApplyTransforms")


def test_apply_failure_500(client, reg, fake_exec):
    fake_exec.script("antsApplyTransforms", returncode=1)  # latest script wins, creates nothing
    r = _post(client, NATIVE_REL)
    assert r.status_code == 500 and "antsApplyTransforms failed" in r.json()["detail"]


def test_concurrent_same_pair_registers_once(client, reg, fake_exec):
    orig = fake_exec._record

    def slow(args, cwd=None, env=None):
        if "antsRegistrationSyNQuick.sh" in " ".join(map(str, args)):
            time.sleep(0.3)  # let the second request arrive and queue on the pair lock
        return orig(args, cwd, env)

    fake_exec._record = slow
    results = []

    def go():
        results.append(_post(client, NATIVE_REL))

    threads = [threading.Thread(target=go) for _ in range(2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=20)
    assert [r.status_code for r in results] == [200, 200]
    assert {r.json()["output_path"] for r in results} == {NATIVE_OUT}
    assert len(fake_exec.find("antsRegistrationSyNQuick.sh")) == 1
    assert len(fake_exec.find("antsApplyTransforms")) == 1


# ---------------------------------------------------------------- warp-to-mni
def _warp(client, source, session="sess1", sid=SID):
    return client.post(f"/api/subjects/{sid}/warp-to-mni",
                       json={"source_path": source, "session_id": session})


def test_warp_preproc_named_already_aligned(client, reg, fake_exec):
    r = _warp(client, MNI_REL)
    assert r.json() == {"display_path": MNI_REL, "is_temp": False,
                        "source_space": "mni", "registered": False}
    assert fake_exec.calls == []


def test_warp_other_grid_registers_to_session_temp(client, reg, fake_exec):
    rel = "processed/other/foo.nii.gz"
    src = reg.add_nifti(rel, shape=(6, 6, 6))
    grid = _grid_hash(_nib_affine_key(src))
    temp_rel = "processed/session_temps/sess1/foo_mni_tmp.nii.gz"
    fake_exec.script("antsRegistrationSyNQuick.sh",
                     creates=[reg.xf / f"grid-{grid}_to_qsiprep" / "output0GenericAffine.mat"])
    fake_exec.script("antsApplyTransforms", creates=[reg.root / temp_rel])
    r = _warp(client, rel)
    assert r.status_code == 200
    assert r.json() == {"display_path": temp_rel, "is_temp": True,
                        "source_space": "other", "registered": True}
    assert len(fake_exec.find("antsRegistrationSyNQuick.sh")) == 1
    # second call reuses the temp file: no further tool calls
    n = len(fake_exec.calls)
    assert _warp(client, rel).json()["display_path"] == temp_rel
    assert len(fake_exec.calls) == n


def test_warp_label_volume_without_cached_transform_not_registered(client, reg, fake_exec):
    rel = "processed/other/sub-subj-001_aseg.nii.gz"
    reg.add_nifti(rel, shape=(6, 6, 6))
    r = _warp(client, rel)
    assert r.json()["registered"] is False and r.json()["display_path"] == rel
    assert fake_exec.calls == []


def test_warp_missing_source_404(client, reg):
    assert _warp(client, "processed/nope.nii.gz").status_code == 404


def test_warp_traversal_rejected(client, reg, fake_exec):
    assert _warp(client, "../subj-002/x.nii.gz").status_code == 400
    assert fake_exec.calls == []


def test_warp_without_reference_shows_file_as_is(client, fake_subject, fake_exec):
    # Not preprocessed yet: nothing to align to, the viewer loads the native file without an error.
    r = _warp(client, NATIVE_REL)
    assert r.status_code == 200
    assert r.json() == {"display_path": NATIVE_REL, "is_temp": False, "source_space": "native", "registered": False}
    assert not fake_exec.calls


def test_warp_unknown_subject_404(client, reg):
    assert _warp(client, NATIVE_REL, sid="ghost").status_code == 404


def test_warp_invalid_body_422(client, reg):
    assert client.post(f"{BASE}/warp-to-mni", json={"source_path": "a"}).status_code == 422


# ---------------------------------------------------------------- cleanup-session-temps
def test_cleanup_session_temps_deletes_dir_and_registry(client, reg):
    from app.services import registration as svc
    tdir = reg.root / "processed" / "session_temps" / "sess1"
    tdir.mkdir(parents=True)
    (tdir / "a_mni_tmp.nii.gz").touch()
    svc._SESSION_TEMPS["sess1"] = [str(tdir / "a_mni_tmp.nii.gz")]
    r = client.delete(f"{BASE}/cleanup-session-temps", params={"session_id": "sess1"})
    assert r.status_code == 200 and r.json() == {"deleted_dirs": 1}
    assert not tdir.exists()
    assert "sess1" not in svc._SESSION_TEMPS


def test_cleanup_session_temps_nothing_to_delete(client, reg):
    r = client.delete(f"{BASE}/cleanup-session-temps", params={"session_id": "none"})
    assert r.json() == {"deleted_dirs": 0}


def test_cleanup_session_id_sanitised_against_traversal(client, reg):
    keep = reg.root / "processed" / "keepme"
    keep.mkdir(parents=True, exist_ok=True)
    r = client.delete(f"{BASE}/cleanup-session-temps", params={"session_id": "../../keepme"})
    assert r.status_code == 200 and r.json() == {"deleted_dirs": 0}
    assert keep.exists()


def test_cleanup_requires_session_id(client, reg):
    assert client.delete(f"{BASE}/cleanup-session-temps").status_code == 422


def test_cleanup_rejects_empty_sanitised_session_id(client, reg):
    tdir = reg.root / "processed" / "session_temps" / "sess1"
    tdir.mkdir(parents=True)
    r = client.delete(f"{BASE}/cleanup-session-temps", params={"session_id": ""})
    assert r.status_code == 400
    assert tdir.exists()


def test_same_space_mgz_is_converted_not_raw_copied(client, reg, fake_exec):
    import gzip
    import nibabel as nib
    import numpy as np
    src = reg.root / "processed" / "segmentations" / "aseg.mgz"
    src.parent.mkdir(parents=True, exist_ok=True)
    nib.save(nib.MGHImage(np.ones((5, 5, 5), dtype=np.int32), np.eye(4)), str(src))
    r = _post(client, "processed/segmentations/aseg.mgz", target="mni")
    assert r.status_code == 200, r.text
    out = reg.root / r.json()["output_path"]
    assert out.name == "aseg_space-mni.nii.gz"
    with gzip.open(out, "rb") as fh:  # a real gzip stream, not renamed MGH bytes
        fh.read(4)
    assert nib.load(str(out)).shape == (5, 5, 5)
    assert fake_exec.calls == []
