"""Tests for app.modules.build_masks (cortical dilation + TractSeg ROI/seeding masks).

The module is a thin orchestrator over MRtrix3 (maskfilter / mrthreshold / mrgrid), so
tests assert the exact command lines and the on-disk layout under processed/segmentations/roi.
"""
import shutil

import pytest

import app.modules.build_masks as bm
from app.modules import MODULE_EXECUTORS
from tests.conftest import make_segmentation

SID = "subj-001"


class E:
    pass


@pytest.fixture
def env(fake_exec, fake_subject):
    e = E()
    e.subj, e.sp, e.logs = fake_subject, fake_subject.paths, []
    e.ctx = {"run_id": "masks-run"}
    e.seg = e.sp.segmentations
    e.roi = e.seg / "roi"
    e.t1 = fake_subject.add_nifti(f"processed/preprocessing/sub-{SID}_desc-preproc_T1w.nii.gz")
    return e


def _run(e, ctx=True):
    return bm.run_build_masks(e.sp, e.logs.append, None, e.ctx if ctx else None)


def _cortical(e, *names):
    d = e.seg / "cortical"
    d.mkdir(parents=True, exist_ok=True)
    for n in names:
        e.subj.add_nifti(f"processed/segmentations/cortical/{n}")
    return d


def _tractseg(e, endings=(), bundles=()):
    base = "processed/tractseg_run/tractseg_output"
    for n in endings:
        e.subj.add_nifti(f"{base}/endings_segmentations/{n}")
    for n in bundles:
        e.subj.add_nifti(f"{base}/bundle_segmentations/{n}")
    return e.subj.root / base


def _cmds(fake_exec, tool):
    return [c.cmd for c in fake_exec.calls if c.cmd[0] == tool]


def test_registered_executor():
    assert MODULE_EXECUTORS["buildMasks"] is bm.run_build_masks


def test_empty_subject_creates_roi_dir_and_runs_nothing(env, fake_exec):
    _run(env)
    assert fake_exec.calls == []
    assert env.roi.is_dir() and list(env.roi.iterdir()) == []
    assert "No TractSeg endings segmentations found" in env.logs
    assert "No TractSeg bundle segmentations found" in env.logs
    assert env.logs[-1] == "buildMasks finished"


def test_works_without_ctx(env, fake_exec):
    _cortical(env, "a.nii.gz")
    _run(env, ctx=False)
    assert len(_cmds(fake_exec, "maskfilter")) == 1


# ---- step 1: cortical dilation -------------------------------------------------

def test_cortical_dilation_commands_sorted(env, fake_exec):
    cort = _cortical(env, "rh.nii.gz", "lh.nii.gz")
    (cort / "notes.txt").write_text("ignored")
    fake_exec.strict = True
    fake_exec.script("maskfilter")
    _run(env)
    dil = cort / "dilated"
    assert dil.is_dir()
    assert _cmds(fake_exec, "maskfilter") == [
        ["maskfilter", str(cort / "lh.nii.gz"), "dilate", "-npass", "4", str(dil / "lh.nii.gz")],
        ["maskfilter", str(cort / "rh.nii.gz"), "dilate", "-npass", "4", str(dil / "rh.nii.gz")],
    ]


def test_cortical_dilation_uses_real_segmentation_file(env, fake_exec):
    make_segmentation(env.subj.root, [3, 7], [10, 10])
    cort = env.seg / "cortical"
    cort.mkdir()
    shutil.copy(env.seg / "synthseg_parc.nii.gz", cort / "synthseg_parc.nii.gz")
    fake_exec.script("maskfilter", creates=[cort / "dilated" / "synthseg_parc.nii.gz"])
    _run(env)
    assert (cort / "dilated" / "synthseg_parc.nii.gz").exists()
    assert fake_exec.assert_called("maskfilter").cmd[1] == str(cort / "synthseg_parc.nii.gz")


def test_cortical_already_dilated_is_skipped(env, fake_exec):
    cort = _cortical(env, "lh.nii.gz")
    (cort / "dilated").mkdir()
    _run(env)
    fake_exec.assert_not_called("maskfilter")
    assert "Cortical masks already dilated – skipping" in env.logs


def test_no_cortical_dir_no_dilation(env, fake_exec):
    _run(env)
    assert not (env.seg / "cortical").exists()
    assert not any("dilat" in l.lower() for l in env.logs)


def test_dilation_failure_non_critical_continues(env, fake_exec):
    cort = _cortical(env, "a.nii.gz", "b.nii.gz")
    fake_exec.script("maskfilter", returncode=1, stdout="bad\n")
    _run(env)
    assert len(_cmds(fake_exec, "maskfilter")) == 2
    assert env.logs[-1] == "buildMasks finished"


def test_dilation_exception_is_logged_and_continues(env, fake_exec, monkeypatch):
    _cortical(env, "a.nii.gz", "b.nii.gz")

    def boom(*a, **k):
        raise RuntimeError("kaboom")

    monkeypatch.setattr(bm, "run_cmd", boom)
    _run(env)
    warns = [l for l in env.logs if l.startswith("[WARN] Failed to dilate")]
    assert len(warns) == 2 and "a.nii.gz: kaboom" in warns[0]


# ---- step 2: inclusion ROIs from endings ---------------------------------------

def test_endings_become_include_masks_grouped_by_bundle(env, fake_exec):
    ts = _tractseg(env, endings=["CST_left_b.nii.gz", "CST_left_e.nii.gz", "AF_right_b.nii.gz"])
    fake_exec.strict = True
    fake_exec.script("mrgrid")
    _run(env)
    ends = ts / "endings_segmentations"
    grids = _cmds(fake_exec, "mrgrid")
    expected = []
    for name in ("AF_right_b.nii.gz", "CST_left_b.nii.gz", "CST_left_e.nii.gz"):
        prefix = name.rsplit("_", 1)[0]
        expected.append([
            "mrgrid", str(ends / name), "regrid", "-template", str(env.t1),
            str(env.roi / prefix / f"include_{name}"),
            "-interp", "nearest", "-datatype", "int32", "-force",
        ])
    assert grids == expected
    assert (env.roi / "CST_left").is_dir() and (env.roi / "AF_right").is_dir()
    assert "No TractSeg endings segmentations found" not in env.logs


def test_existing_include_mask_not_regenerated(env, fake_exec):
    _tractseg(env, endings=["CST_b.nii.gz", "CST_e.nii.gz"])
    done = env.roi / "CST" / "include_CST_b.nii.gz"
    done.parent.mkdir(parents=True)
    done.touch()
    _run(env)
    grids = _cmds(fake_exec, "mrgrid")
    assert len(grids) == 1 and grids[0][-6].endswith("include_CST_e.nii.gz")


def test_endings_only_no_exclusion_or_seeding(env, fake_exec):
    _tractseg(env, endings=["CST_b.nii.gz"])
    _run(env)
    fake_exec.assert_not_called("maskfilter")
    fake_exec.assert_not_called("mrthreshold")
    assert "No TractSeg bundle segmentations found" in env.logs


# ---- step 3: exclusion + seeding from bundles ----------------------------------------

def test_bundle_exclusion_and_seeding_commands(env, fake_exec):
    ts = _tractseg(env, bundles=["CST_left.nii.gz"])
    bdir = env.roi / "CST_left"
    tmp = bdir / "_tmp_dilate_CST_left.nii.gz"
    excl = bdir / "exclude_1.nii.gz"
    seed = bdir / "seeding.nii.gz"
    fake_exec.strict = True
    fake_exec.script("maskfilter", creates=[tmp])
    fake_exec.script("mrthreshold")
    fake_exec.script("mrgrid")
    _run(env)
    src = ts / "bundle_segmentations" / "CST_left.nii.gz"

    def regrid(i, o):
        return ["mrgrid", str(i), "regrid", "-template", str(env.t1), str(o),
                "-interp", "nearest", "-datatype", "int32", "-force"]

    assert [c.cmd for c in fake_exec.calls] == [
        ["maskfilter", str(src), "dilate", "-npass", "16", str(tmp)],
        ["mrthreshold", str(tmp), "-invert", str(excl)],
        regrid(excl, excl),
        regrid(src, seed),
    ]
    assert not tmp.exists(), "temporary dilation file must be removed"
    assert "No TractSeg bundle segmentations found" not in env.logs


def test_bundle_name_strips_nii_gz_suffix(env, fake_exec):
    _tractseg(env, bundles=["MCP.nii.gz", "ST_FO_left.nii.gz"])
    _run(env)
    assert (env.roi / "MCP").is_dir() and (env.roi / "ST_FO_left").is_dir()
    assert not (env.roi / "MCP.nii.gz").exists()


def test_existing_exclusion_and_seeding_are_kept(env, fake_exec):
    _tractseg(env, bundles=["CST.nii.gz"])
    bdir = env.roi / "CST"
    bdir.mkdir(parents=True)
    (bdir / "exclude_1.nii.gz").touch()
    (bdir / "seeding.nii.gz").touch()
    _run(env)
    assert fake_exec.calls == []


def test_existing_exclusion_still_generates_missing_seeding(env, fake_exec):
    ts = _tractseg(env, bundles=["CST.nii.gz"])
    bdir = env.roi / "CST"
    bdir.mkdir(parents=True)
    (bdir / "exclude_1.nii.gz").touch()
    _run(env)
    grids = _cmds(fake_exec, "mrgrid")
    assert len(grids) == 1
    assert grids[0][1] == str(ts / "bundle_segmentations" / "CST.nii.gz")
    assert grids[0][5] == str(bdir / "seeding.nii.gz")
    fake_exec.assert_not_called("maskfilter")


def test_threshold_skipped_when_dilation_output_missing(env, fake_exec):
    _tractseg(env, bundles=["CST.nii.gz"])
    # maskfilter "succeeds" but produces no tmp file
    _run(env)
    fake_exec.assert_called("maskfilter")
    fake_exec.assert_not_called("mrthreshold")
    # seeding is still produced
    assert any(c.cmd[0] == "mrgrid" and c.cmd[5].endswith("seeding.nii.gz") for c in fake_exec.calls)


def test_exclusion_exception_skips_exclusion_but_still_seeds(env, fake_exec, monkeypatch):
    _tractseg(env, bundles=["CST.nii.gz"])
    real = bm.run_cmd
    calls = []

    def flaky(cmd, *a, **k):
        calls.append(cmd[0])
        if cmd[0] == "maskfilter":
            raise RuntimeError("no memory")
        return real(cmd, *a, **k)

    monkeypatch.setattr(bm, "run_cmd", flaky)
    _run(env)
    assert any("Exclusion generation failed for CST: no memory" in l for l in env.logs)
    assert calls == ["maskfilter", "mrgrid"]  # only the seeding regrid after failure


def test_seeding_failure_is_logged_not_raised(env, fake_exec, monkeypatch):
    _tractseg(env, bundles=["CST.nii.gz"])
    bdir = env.roi / "CST"
    bdir.mkdir(parents=True)
    (bdir / "exclude_1.nii.gz").touch()
    monkeypatch.setattr(bm, "run_cmd", lambda *a, **k: (_ for _ in ()).throw(RuntimeError("io")))
    _run(env)
    assert any("Failed to copy seeding mask for CST: io" in l for l in env.logs)
    assert env.logs[-1] == "buildMasks finished"


def test_endings_and_bundles_share_roi_dir_per_bundle(env, fake_exec):
    _tractseg(env, endings=["CST_b.nii.gz"], bundles=["CST.nii.gz"])
    _run(env)
    # "CST_b" -> prefix "CST"; bundle "CST" -> same folder
    outs = sorted(c.cmd[5] for c in fake_exec.calls if c.cmd[0] == "mrgrid")
    bdir = env.roi / "CST"
    assert outs == sorted([str(bdir / "include_CST_b.nii.gz"), str(bdir / "exclude_1.nii.gz"),
                           str(bdir / "seeding.nii.gz")])


def test_first_tractseg_output_dirs_win(env, fake_exec):
    _tractseg(env, endings=["A_b.nii.gz"])
    env.subj.add_nifti("processed/zzz/tractseg_output/endings_segmentations/Z_b.nii.gz")
    _run(env)
    roi_dirs = {p.name for p in env.roi.iterdir()}
    assert len(roi_dirs) == 1 and roi_dirs <= {"A", "Z"}  # only one tractseg_output used


def test_no_structural_template_passes_none_string(env, fake_exec):
    # structural_preproc is None when no *-preproc_T1w exists; module then stringifies None
    env.t1.unlink()
    _tractseg(env, endings=["CST_b.nii.gz"])
    _run(env)
    cmd = fake_exec.assert_called("mrgrid").cmd
    assert cmd[cmd.index("-template") + 1] == "None"


def test_cancelled_dilation_propagates(env, fake_exec):
    import app.core as core
    _cortical(env, "a.nii.gz")
    fake_exec.script("maskfilter", stdout="x\n")
    core.RUN_CANCEL["masks-run"] = True
    # cancelled before spawn: run_cmd raises RuntimeError('Cancelled') and step 1 must let it propagate
    with pytest.raises(RuntimeError, match="Cancelled"):
        _run(env)
    assert _cmds(fake_exec, "maskfilter") == []
    core.RUN_CANCEL.pop("masks-run", None)


def test_cancellation_is_not_swallowed_and_stops_spawning(env, fake_exec, monkeypatch):
    from app.modules import exec_utils
    _cortical(env, "a.nii.gz", "b.nii.gz", "c.nii.gz")
    monkeypatch.setattr(exec_utils, "is_run_cancelled",
                        lambda rid: any(c.cmd[0] == "maskfilter" for c in fake_exec.calls))
    with pytest.raises(RuntimeError, match="Cancelled"):
        _run(env)
    assert len(_cmds(fake_exec, "maskfilter")) == 1
