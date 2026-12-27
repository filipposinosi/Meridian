"""Tests for app.modules.track_bundles (tckedit-based bundle extraction)."""
import pytest

import app.modules.track_bundles as tb
from app.modules import MODULE_EXECUTORS

THREADS = 3
SID = "subj-001"


@pytest.fixture
def env(fake_exec, fake_subject, monkeypatch):
    monkeypatch.setattr(tb, "get_safe_thread_count", lambda: THREADS)
    progress = []
    ctx = {"run_id": "trackbundles-run", "set_progress": progress.append, "_progress": progress}
    proc = fake_subject.root / "processed"
    return type("E", (), dict(subj=fake_subject, sp=fake_subject.paths, logs=[], ctx=ctx,
                              proc=proc, roi=proc / "segmentations" / "roi"))()


def _roi(e, bundle, files=("include1.nii.gz",)):
    d = e.roi / bundle
    d.mkdir(parents=True, exist_ok=True)
    for f in files:
        e.subj.add_nifti(str(d.relative_to(e.subj.root) / f))
    return d


def _wb(e, name="sub-x_ifod2_streamlines.tck", where="processed/mrtrix_singleshell_ss3t_noACT/derivatives/dwi", n=2):
    return e.subj.add_tck(f"{where}/{name}", n)


def _fod(e):
    return e.subj.add_nifti(
        "processed/mrtrix_singleshell_ss3t_noACT/derivatives/dwi/"
        f"sub-{SID}_model-ss3t_param-fod_label-WM_dwimap.nii.gz"
    )


def _run(e, opts=None, ctx=True):
    return tb.run_track_bundles(e.sp, e.logs.append, opts, e.ctx if ctx else None)


def _tckedits(fake_exec):
    return [c.cmd for c in fake_exec.calls if c.cmd[0] == "tckedit"]


def test_registered_executor():
    assert MODULE_EXECUTORS["trackBundles"] is tb.run_track_bundles


# ---- early exits -------------------------------------------------------------

def test_no_roi_dir_raises_without_commands(env, fake_exec):
    _wb(env)
    with pytest.raises(RuntimeError):
        _run(env)
    assert fake_exec.calls == []
    assert any("No ROI directory" in line for line in env.logs)
    assert not any("finished" in line for line in env.logs)
    # the partial output is removed and never promoted to the final name
    assert not (env.proc / "tracts" / "AF.tmp.tck").exists()
    assert not (env.proc / "tracts" / "AF.tck").exists()


def test_roi_folders_without_include_masks(env, fake_exec):
    _roi(env, "AF", files=("exclude1.nii.gz",))
    _wb(env)
    _run(env)
    assert fake_exec.calls == []
    assert any("No ROI folders with inclusion masks" in line for line in env.logs)


def test_all_bundles_already_tracked(env, fake_exec):
    _roi(env, "AF")
    env.subj.add_tck("processed/tracts/AF.tck")
    _wb(env)
    _run(env)
    assert fake_exec.calls == []
    assert any("All bundles with ROIs already have" in line for line in env.logs)


def test_no_whole_brain_tractogram_raises(env, fake_exec):
    _roi(env, "AF")
    with pytest.raises(RuntimeError):
        _run(env)
    assert fake_exec.calls == []
    assert any("No whole-brain tractogram found" in line for line in env.logs)
    assert not (env.proc / "tracts" / "AF.tck").exists()


def test_roi_dir_found_when_nested(env, fake_exec):
    d = env.subj.root / "derivatives" / "x" / "segmentations" / "roi" / "CST"
    d.mkdir(parents=True)
    env.subj.add_nifti("derivatives/x/segmentations/roi/CST/include_a.nii.gz")
    _wb(env)
    _run(env)
    assert len(_tckedits(fake_exec)) == 1


# ---- tckedit commands --------------------------------------------------------

def test_tckedit_command_per_missing_bundle(env, fake_exec):
    _roi(env, "AF", files=("include2.nii.gz", "include1.nii.gz", "exclude1.nii.gz", "other.nii.gz"))
    _roi(env, "CST", files=("include1.nii.gz",))
    wb = _wb(env)
    _run(env)
    cmds = _tckedits(fake_exec)
    assert len(cmds) == 2
    af = env.roi / "AF"
    assert cmds[0] == [
        "tckedit", str(wb), str(env.proc / "tracts" / "AF.tmp.tck"),
        "-nthreads", str(THREADS), "-force",
        "-exclude", str(af / "exclude1.nii.gz"),
        "-include", str(af / "include1.nii.gz"),
        "-include", str(af / "include2.nii.gz"),
    ]
    assert cmds[1][2] == str(env.proc / "tracts" / "CST.tmp.tck")
    assert cmds[1][-2:] == ["-include", str(env.roi / "CST" / "include1.nii.gz")]
    assert not any("other.nii.gz" in a for a in cmds[0])
    assert [c.cmd[0] for c in fake_exec.calls] == ["tckedit", "tckedit"]


def test_outputs_land_in_processed_tracts(env, fake_exec):
    _roi(env, "AF")
    _wb(env)
    fake_exec.script("tckedit", creates=[env.proc / "tracts" / "AF.tmp.tck"])
    _run(env)
    assert (env.proc / "tracts" / "AF.tck").exists()  # renamed from the temp sibling on success
    assert not (env.proc / "tracts" / "AF.tmp.tck").exists()
    assert fake_exec.assert_called("tckedit").cmd[2] == str(env.proc / "tracts" / "AF.tmp.tck")


def test_existing_bundle_not_retracked(env, fake_exec):
    _roi(env, "AF")
    _roi(env, "CST")
    env.subj.add_tck("processed/tracts/AF.tck")
    _wb(env)
    _run(env)
    cmds = _tckedits(fake_exec)
    assert [c[2] for c in cmds] == [str(env.proc / "tracts" / "CST.tmp.tck")]
    assert any("2 ROI folders, 1 existing TCK" in line for line in env.logs)
    assert any("Tracking 1 missing bundles: CST" in line for line in env.logs)


def test_non_dir_entries_in_roi_dir_ignored(env, fake_exec):
    _roi(env, "AF")
    (env.roi / "notes.txt").write_text("x")
    _wb(env)
    _run(env)
    assert len(_tckedits(fake_exec)) == 1


def test_thread_count_from_core(env, fake_exec):
    _roi(env, "AF")
    _wb(env)
    _run(env)
    c = fake_exec.assert_called("tckedit").cmd
    assert c[c.index("-nthreads") + 1] == str(THREADS)
    assert any(f"-nthreads {THREADS}" in line for line in env.logs)


def test_progress_and_final_log(env, fake_exec):
    for b in ("AF", "CST", "UF", "IFOF"):
        _roi(env, b)
    _wb(env)
    _run(env)
    assert env.ctx["_progress"] == [25, 50, 75, 100, 100]
    assert env.logs[-1] == "trackBundles finished"
    assert sum("Completed bundle" in line for line in env.logs) == 4


def test_runs_without_ctx_or_opts(env, fake_exec):
    _roi(env, "AF")
    _wb(env)
    _run(env, ctx=False)
    assert env.logs[-1] == "trackBundles finished"


def test_default_logger_used_without_log(env, fake_exec, capsys):
    _roi(env, "AF")
    _wb(env)
    tb.run_track_bundles(env.sp, None, None, None)
    assert "trackBundles finished" in capsys.readouterr().out


@pytest.mark.parametrize("opts", [
    {"inputs": {"reliability": "script.py"}},
    {"reliability": "script.py"},
])
def test_reliability_option_warns_and_is_ignored(env, fake_exec, opts):
    _roi(env, "AF")
    _wb(env)
    _run(env, opts)
    assert any("Reliability script option is deprecated" in line for line in env.logs)
    assert not any("script.py" in c.line for c in fake_exec.calls)
    assert len(_tckedits(fake_exec)) == 1


def test_no_reliability_no_warning(env, fake_exec):
    _roi(env, "AF")
    _wb(env)
    _run(env, {"inputs": {}})
    assert not any("deprecated" in line for line in env.logs)


# ---- failures ------------------------------------------------------------------

def test_tckedit_failure_raises_and_stops(env, fake_exec):
    _roi(env, "AF")
    _roi(env, "CST")
    _wb(env)
    fake_exec.script("AF.tmp.tck", returncode=1, stdout="tckedit: ERROR\n", creates=[env.proc / "tracts" / "AF.tmp.tck"])
    with pytest.raises(RuntimeError, match=r"Command failed \(1\): tckedit"):
        _run(env)
    assert "tckedit: ERROR" in env.logs
    assert len(_tckedits(fake_exec)) == 1
    assert not any("Completed bundle" in line for line in env.logs)
    assert not any("finished" in line for line in env.logs)


# ---- whole-brain tractogram discovery ---------------------------------------------

def _source(fake_exec):
    return fake_exec.assert_called("tckedit").cmd[1]


def test_prefers_canonical_name_near_fod(env, fake_exec):
    _roi(env, "AF")
    _fod(env)
    canon = _wb(env, "a_ifod2_streamlines.tck", n=1)
    _wb(env, "b_ifod2_other.tck", n=20)
    _run(env)
    assert _source(fake_exec) == str(canon)


def test_largest_canonical_match_near_fod(env, fake_exec):
    _roi(env, "AF")
    _fod(env)
    _wb(env, "a_ifod2_streamlines.tck", n=1)
    big = _wb(env, "b_ifod2_streamlines.tck", n=30)
    _run(env)
    assert _source(fake_exec) == str(big)


def test_wildcard_ifod2_near_fod(env, fake_exec):
    _roi(env, "AF")
    _fod(env)
    t = _wb(env, "x_ifod2_sift.tck")
    _run(env)
    assert _source(fake_exec) == str(t)


def _write_gz(path, data):
    import gzip
    with gzip.open(path, "wb") as fh:
        fh.write(data)


def test_cancelled_gunzip_leaves_no_partial_file(tmp_path, monkeypatch):
    from app.modules import exec_utils
    gz = tmp_path / "x_ifod2.tck.gz"
    _write_gz(gz, b"A" * 10)
    monkeypatch.setattr(exec_utils, "is_run_cancelled", lambda rid: True)
    with pytest.raises(RuntimeError, match="Cancelled"):
        exec_utils.gunzip_atomic(gz, {"run_id": "r"})
    assert gz.exists() and not (tmp_path / "x_ifod2.tck").exists() and not list(tmp_path.glob("*.part"))


def test_gz_near_fod_is_decompressed(env, fake_exec):
    _roi(env, "AF")
    _fod(env)
    d = env.proc / "mrtrix_singleshell_ss3t_noACT/derivatives/dwi"
    gz = d / "x_ifod2_streamlines.tck.gz"
    _write_gz(gz, b"TCKDATA")
    _run(env)
    assert (d / "x_ifod2_streamlines.tck").read_bytes() == b"TCKDATA"
    assert not gz.exists() and not list(d.glob("*.part"))
    assert _source(fake_exec) == str(d / "x_ifod2_streamlines.tck")
    assert any("Decompressing 1 gzipped" in line for line in env.logs)
    assert [c.cmd[0] for c in fake_exec.calls] == ["tckedit"]


def test_gunzip_failure_then_no_tractogram_raises(env, fake_exec):
    _roi(env, "AF")
    _fod(env)
    d = env.proc / "mrtrix_singleshell_ss3t_noACT/derivatives/dwi"
    (d / "x_ifod2.tck.gz").write_bytes(b"not gzip")  # corrupt archive
    with pytest.raises(RuntimeError):
        _run(env)
    assert not list(d.glob("*.tck")) and not list(d.glob("*.part"))
    assert any("Failed to decompress" in line for line in env.logs)
    assert any("No whole-brain tractogram found" in line for line in env.logs)
    fake_exec.assert_not_called("tckedit")


def test_broad_search_without_fod(env, fake_exec):
    _roi(env, "AF")
    t = _wb(env, "x_ifod2_streamlines.tck", where="processed/elsewhere")
    _run(env)
    assert _source(fake_exec) == str(t)


@pytest.mark.parametrize("name", ["brain_whole_brain_v2.tck", "tracks.tck"])
def test_broad_search_alternate_names(env, fake_exec, name):
    _roi(env, "AF")
    t = _wb(env, name, where="processed/elsewhere")
    _run(env)
    assert _source(fake_exec) == str(t)


def test_broad_search_excludes_tracts_dir(env, fake_exec):
    _roi(env, "AF")
    env.subj.add_tck("processed/tracts/CST_ifod2_big.tck", 40)  # already-filtered output
    with pytest.raises(RuntimeError):
        _run(env)
    fake_exec.assert_not_called("tckedit")
    assert any("No whole-brain tractogram found" in line for line in env.logs)


def test_broad_search_gz_fallback(env, fake_exec):
    _roi(env, "AF")
    d = env.proc / "elsewhere"
    d.mkdir()
    gz = d / "x_ifod2_streamlines.tck.gz"
    _write_gz(gz, b"TCKDATA")
    _run(env)
    assert not gz.exists()
    assert _source(fake_exec) == str(d / "x_ifod2_streamlines.tck")
    assert any("gzipped whole-brain candidate" in line for line in env.logs)


def test_gz_in_tracts_dir_ignored(env, fake_exec):
    _roi(env, "AF")
    gz = env.proc / "tracts" / "x_ifod2.tck.gz"
    gz.touch()
    with pytest.raises(RuntimeError):
        _run(env)
    fake_exec.assert_not_called("gunzip")


def test_last_resort_any_tck_prefers_named(env, fake_exec):
    _roi(env, "AF")
    _wb(env, "zz_random.tck", where="processed/misc", n=30)
    named = _wb(env, "my_tracks_run.tck", where="processed/misc", n=1)
    _run(env)
    assert _source(fake_exec) == str(named)


def test_last_resort_largest_when_no_named(env, fake_exec):
    _roi(env, "AF")
    _wb(env, "small.tck", where="processed/misc", n=1)
    big = _wb(env, "large.tck", where="processed/misc", n=30)
    _run(env)
    assert _source(fake_exec) == str(big)


def test_strict_happy_path_runs_only_tckedit(env, fake_exec):
    _roi(env, "AF")
    _wb(env, "good_ifod2_streamlines.tck")
    fake_exec.strict = True
    fake_exec.script("tckedit", creates=[env.proc / "tracts" / "AF.tck"])
    _run(env)
    assert [c.cmd[0] for c in fake_exec.calls] == ["tckedit"]


# ---- targeted bundle tracking (user-drawn & existing bundles) ----------------

def test_targeted_bundle_tracks_user_drawn_rois_even_if_tck_exists(env, fake_exec):
    import numpy as np

    _roi(env, "AF", files=("include1.nii.gz",))
    mask = np.ones((4, 4, 4), dtype=np.uint8)
    for fname in ("ROI_1.nii.gz", "exclude_midline.nii.gz", "seeding.nii.gz"):
        env.subj.add_nifti(f"processed/segmentations/roi/CST_L/{fname}", data=mask)
    env.subj.add_tck("processed/tracts/CST_L.tck")
    wb = _wb(env)

    _run(env, opts={"bundle": "CST_L"})

    cmds = _tckedits(fake_exec)
    assert len(cmds) == 1
    cst = env.roi / "CST_L"
    assert cmds[0] == [
        "tckedit", str(wb), str(env.proc / "tracts" / "CST_L.tmp.tck"),
        "-nthreads", str(THREADS), "-force",
        "-exclude", str(cst / "exclude_midline.nii.gz"),
        "-include", str(cst / "ROI_1.nii.gz"),
    ]


def test_targeted_bundle_filters_requested_roi_files_and_skips_empty_real_nifti(env, fake_exec):
    import nibabel as nib
    import numpy as np

    folder = env.roi / "Untitled_1"
    folder.mkdir(parents=True, exist_ok=True)
    aff = np.eye(4)
    nonempty = np.zeros((4, 4, 4), dtype=np.uint8)
    nonempty[1, 1, 1] = 1
    nib.save(nib.Nifti1Image(nonempty, aff), str(folder / "ROI_1.nii.gz"))
    nib.save(nib.Nifti1Image(np.zeros((4, 4, 4), dtype=np.uint8), aff), str(folder / "ROI_2.nii.gz"))
    nib.save(nib.Nifti1Image(nonempty, aff), str(folder / "ROI_hidden.nii.gz"))
    wb = _wb(env)

    _run(env, opts={"bundle": "Untitled_1", "roi_files": ["ROI_1", "ROI_2"]})

    cmds = _tckedits(fake_exec)
    assert len(cmds) == 1
    assert cmds[0] == [
        "tckedit", str(wb), str(env.proc / "tracts" / "Untitled_1.tmp.tck"),
        "-nthreads", str(THREADS), "-force",
        "-include", str(folder / "ROI_1.nii.gz"),
    ]


def test_targeted_bundle_raises_when_all_rois_empty_or_missing(env, fake_exec):
    import nibabel as nib
    import numpy as np

    folder = env.roi / "Untitled_2"
    folder.mkdir(parents=True, exist_ok=True)
    nib.save(nib.Nifti1Image(np.zeros((4, 4, 4), dtype=np.uint8), np.eye(4)), str(folder / "ROI_1.nii.gz"))
    _wb(env)

    with pytest.raises(RuntimeError, match="No valid inclusion ROIs"):
        _run(env, opts={"bundle": "Untitled_2"})
    assert fake_exec.calls == []


@pytest.mark.parametrize("name", ["../..", "../x", "a/b", "a\\b", "..", ""])
def test_resolve_bundle_roi_folder_rejects_traversal(tmp_path, name):
    roi = tmp_path / "proc" / "roi"
    (roi / "AF").mkdir(parents=True)
    (tmp_path / "x").mkdir()
    assert tb._resolve_bundle_roi_folder([roi], name) is None
    assert tb._resolve_bundle_roi_folder([roi], "AF") == roi / "AF"


def test_targeted_bundle_traversal_name_never_reaches_tckedit(env, fake_exec):
    _roi(env, "AF")
    _wb(env)
    with pytest.raises(RuntimeError, match="No valid inclusion ROIs"):
        _run(env, opts={"bundle": "../../segmentations/roi/AF"})
    assert _tckedits(fake_exec) == []
