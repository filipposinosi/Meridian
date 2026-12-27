"""Unit tests for app.services.tract_export (conversion, slicer, network mesh/mask)."""
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from app.services import tract_export as te

SID = "subj-001"


# ------------------------------------------------------------------ slicer

def test_find_slicer_executable_known_path(monkeypatch):
    target = "/usr/local/bin/Slicer"
    monkeypatch.setattr(Path, "exists", lambda self: str(self) == target)
    assert te._find_slicer_executable() == target


def test_find_slicer_executable_appimage_and_path(monkeypatch):
    monkeypatch.setattr(Path, "exists", lambda self: False)
    monkeypatch.setattr(te.glob, "glob", lambda pat: ["/home/u/Applications/Slicer-5.AppImage"])
    assert te._find_slicer_executable().endswith("Slicer-5.AppImage")
    monkeypatch.setattr(te.glob, "glob", lambda pat: [])
    monkeypatch.setattr(te.shutil, "which", lambda n: "/x/3DSlicer" if n == "3DSlicer" else None)
    assert te._find_slicer_executable() == "/x/3DSlicer"
    monkeypatch.setattr(te.shutil, "which", lambda n: None)
    assert te._find_slicer_executable() is None


def test_batch_convert_to_dicom(monkeypatch, tmp_path, fake_exec):
    monkeypatch.setattr(te, "_find_slicer_executable", lambda: None)
    assert te._batch_convert_to_dicom([("a", "b", "c")], SID, tmp_path) is False

    monkeypatch.setattr(te, "_find_slicer_executable", lambda: "/fake/Slicer")
    jobs = [("/t/a.nii.gz", "/o/a", "tractA"), ("/t/b.nii.gz", "/o/b", "ref")]
    scripts = {}

    def run(argv, **kw):
        scripts["argv"] = argv
        scripts["text"] = Path(argv[-1]).read_text()
        return SimpleNamespace(returncode=0)
    monkeypatch.setattr(te.subprocess, "run", run)
    assert te._batch_convert_to_dicom(jobs, SID, tmp_path) is True
    assert scripts["argv"][:4] == ["/fake/Slicer", "--no-splash", "--no-main-window", "--python-script"]
    assert '("/t/a.nii.gz", "/o/a", "tractA", 1)' in scripts["text"]
    assert '("/t/b.nii.gz", "/o/b", "ref", 2)' in scripts["text"]
    assert not (tmp_path / "batch_dicom_convert.py").exists()  # script cleaned up

    monkeypatch.setattr(te.subprocess, "run", lambda *a, **k: SimpleNamespace(returncode=1))
    assert te._batch_convert_to_dicom(jobs, SID, tmp_path) is False

    def boom(*a, **k):
        raise subprocess.TimeoutExpired("x", 1)
    monkeypatch.setattr(te.subprocess, "run", boom)
    assert te._batch_convert_to_dicom(jobs, SID, tmp_path) is False
    assert not (tmp_path / "batch_dicom_convert.py").exists()


def test_batch_convert_to_dicom_hostile_names_stay_inert(monkeypatch, tmp_path):
    monkeypatch.setattr(te, "_find_slicer_executable", lambda: "/fake/Slicer")
    evil = 'x"), __import__("os").system("touch /tmp/pwned"), ("'
    jobs = [(f"/t/{evil}.nii.gz", f"/o/{evil}", evil)]
    seen = {}

    def run(argv, **kw):
        seen["text"] = Path(argv[-1]).read_text()
        return SimpleNamespace(returncode=0)
    monkeypatch.setattr(te.subprocess, "run", run)
    assert te._batch_convert_to_dicom(jobs, evil, tmp_path) is True
    text = seen["text"]
    compile(text, "script", "exec")  # still syntactically valid
    import ast
    assigns = [n for n in ast.walk(ast.parse(text)) if isinstance(n, ast.Assign)
               and getattr(n.targets[0], "id", "") == "volumes"]
    # The hostile value must round-trip as one inert string literal (no calls in the data).
    assert ast.literal_eval(assigns[0].value) == [(f"/t/{evil}.nii.gz", f"/o/{evil}", evil, 1)]
    assert not [n for n in ast.walk(assigns[0].value) if isinstance(n, ast.Call)]


def test_tckmap_threshold_pipes_without_shell(monkeypatch, tmp_path):
    calls = {}

    class Prod:
        stdout = None

        def __init__(self, argv, **kw):
            calls["popen"] = (argv, kw)

        def wait(self, timeout=None):
            raise subprocess.TimeoutExpired("x", 1)

        def kill(self):
            calls["killed"] = True
    monkeypatch.setattr(te.subprocess, "Popen", Prod)
    monkeypatch.setattr(te.subprocess, "run", lambda argv, **kw: calls.setdefault("run", argv))
    te._tckmap_threshold(tmp_path / "t.nii.gz", tmp_path / "a.tck", tmp_path / "o.nii.gz")
    assert calls["popen"][0] == ["tckmap", "-template", str(tmp_path / "t.nii.gz"), str(tmp_path / "a.tck"), "-"]
    assert calls["run"] == ["mrthreshold", "-", "-abs", "5", str(tmp_path / "o.nii.gz")]
    assert calls["killed"]


# ----------------------------------------------------------- structural

def test_resolve_structural_prefers_preproc_then_native(fake_subject):
    sp = fake_subject.paths
    native = sp.native_anat / f"sub-{SID}_T1w.nii.gz"
    assert te._resolve_structural_for_conversion(sp) == native
    pre = fake_subject.add_nifti(f"processed/preprocessing/sub-{SID}_desc-preproc_T1w.nii.gz")
    assert te._resolve_structural_for_conversion(sp) == pre
    pre.unlink()
    native.unlink()
    assert te._resolve_structural_for_conversion(sp) is None


# ------------------------------------------------------------ conversion

def _emulate_nib(ex):
    """nib-trk2tck / nib-tck2trk write <input stem>.<ext> next to their input (the real behaviour)."""
    orig = ex._record

    def rec(args, cwd=None, env=None):
        out = orig(args, cwd, env)
        argv = [str(a) for a in args]
        if argv[0] == "nib-trk2tck":
            Path(argv[-1]).with_suffix(".tck").write_bytes(b"x")
        elif argv[0] == "nib-tck2trk":
            Path(argv[-1]).with_suffix(".trk").write_bytes(b"x")
        return out
    ex._record = rec


@pytest.fixture
def conv(fake_subject, fake_exec, tmp_path):
    tck = fake_subject.add_tck("processed/tracts/af.tck")
    out = tmp_path / "out"
    out.mkdir()
    return fake_subject, fake_exec, out, tck


def test_convert_requires_structural(conv):
    sub, ex, out, _ = conv
    (sub.paths.native_anat / f"sub-{SID}_T1w.nii.gz").unlink()
    with pytest.raises(HTTPException) as e:
        te._convert_tracts_core(out, sub.paths, SID, ["processed/tracts/af.tck"], ["tck"])
    assert e.value.status_code == 400


def test_convert_tck_copy_and_reference_nifti(conv):
    sub, ex, out, tck = conv
    files = te._convert_tracts_core(out, sub.paths, SID, ["processed/tracts/af.tck"], ["tck"])
    names = sorted(f.relative_to(out).as_posix() for f in files)
    assert names == ["af/af.tck", "reference/reference.nii.gz"]


def test_convert_missing_tract_skipped_and_falls_back_to_tracts_dir(conv):
    sub, ex, out, _ = conv
    files = te._convert_tracts_core(out, sub.paths, SID, ["nope/ghost.tck", "wrong/dir/af.tck"], ["tck"])
    assert any(f.name == "af.tck" for f in files)
    assert not (out / "ghost").exists()


def test_convert_trk_to_tck_and_back(conv):
    sub, ex, out, tck = conv
    trk = sub.root / "processed/tracts/bar.trk"
    trk.write_bytes(b"trk")
    ex.which_missing.discard("nib-trk2tck")
    _emulate_nib(ex)
    files = te._convert_tracts_core(out, sub.paths, SID, ["processed/tracts/bar.trk", "processed/tracts/af.tck"],
                                    ["tck", "trk"])
    names = {f.relative_to(out).as_posix() for f in files}
    assert {"bar/bar.tck", "bar/bar.trk", "af/af.tck", "af/af.trk"} <= names
    t2 = ex.assert_called("nib-tck2trk").cmd
    assert t2[1] == "-f" and t2[2].endswith("T1w.nii.gz") and Path(t2[3]).name == tck.name and Path(t2[3]).parent != tck.parent
    assert not (trk.parent / "bar.tck").exists() and not (tck.parent / "af.trk").exists()  # nothing left in tracts dir
    assert ex.assert_called("nib-trk2tck")
    assert not (out / "bar" / "_conv").exists()


def test_convert_vtk_and_nii_variants(conv):
    sub, ex, out, tck = conv
    ex.script("tckconvert", creates=[out / "af" / "af.vtk"])
    ex.script("scil_tractogram_to_volume.py", creates=[out / "af" / "af.nii.gz"])
    files = te._convert_tracts_core(out, sub.paths, SID, ["processed/tracts/af.tck"], ["vtk", "nii"])
    names = {f.name for f in files}
    assert {"af.vtk", "af.nii.gz"} <= names
    assert "--binary" in ex.assert_called("scil_tractogram_to_volume").cmd


def test_convert_trk_to_vtk_uses_nib_trk2tck(conv):
    sub, ex, out, _ = conv
    trk = sub.root / "processed/tracts/bundle.trk"
    trk.write_bytes(b"trk")
    ex.which_missing.discard("nib-trk2tck")
    _emulate_nib(ex)
    ex.script("tckconvert", creates=[out / "bundle" / "bundle.vtk"])
    files = te._convert_tracts_core(out, sub.paths, SID, ["processed/tracts/bundle.trk"], ["vtk"])
    names = {f.name for f in files}
    assert "bundle.vtk" in names
    assert "bundle._tmp_vtk.tck" not in names
    tck_conv = ex.assert_called("tckconvert").cmd
    assert tck_conv[1].endswith(".tck")


def test_convert_nii_fallback_tckmap(conv, monkeypatch):
    sub, ex, out, _ = conv
    ex.which_missing.add("scil_tractogram_to_volume.py")
    seen = {}

    def fake_thr(template, src, outfile):
        seen["args"] = (template, src, outfile)
        Path(outfile).touch()
    monkeypatch.setattr(te, "_tckmap_threshold", fake_thr)
    files = te._convert_tracts_core(out, sub.paths, SID, ["processed/tracts/af.tck"], ["nii"])
    assert any(f.name == "af.nii.gz" for f in files)
    assert seen["args"][2] == out / "af" / "af.nii.gz"


def test_convert_tools_missing_yields_only_reference(conv):
    sub, ex, out, _ = conv
    ex.which_missing |= {"tckconvert", "scil_tractogram_to_volume.py", "tckmap"}
    files = te._convert_tracts_core(out, sub.paths, SID, ["processed/tracts/af.tck"], ["vtk", "nii", "trk"])
    assert [f.name for f in files] == ["reference.nii.gz"]


def test_convert_dicom_batches_through_slicer(conv, monkeypatch):
    sub, ex, out, _ = conv
    ex.script("scil_tractogram_to_volume.py", creates=[out / "af" / "af_temp.nii.gz"])
    captured = {}

    def batch(jobs, subject_id, temp_path, series_start=1):
        captured["jobs"] = jobs
        for _, d, _ in jobs:
            Path(d).mkdir(parents=True, exist_ok=True)
            (Path(d) / "1.dcm").write_text("d")
        return True
    monkeypatch.setattr(te, "_batch_convert_to_dicom", batch)
    files = te._convert_tracts_core(out, sub.paths, SID, ["processed/tracts/af.tck"], ["dicom"])
    descs = [j[2] for j in captured["jobs"]]
    assert descs == ["af", "reference"]
    assert not (out / "reference" / "reference.nii.gz").exists()  # DICOM-only: no NIfTI reference
    assert any(f.name == "1.dcm" for f in files)
    assert not (out / "af" / "af_temp.nii.gz").exists()  # intermediate cleaned
    assert not (out / "reference" / "reference_rescaled.nii.gz").exists()  # temp copy cleaned


# ------------------------------------------------------- network mesh/mask

NET = "Default"


@pytest.fixture
def atlas(fake_subject):
    seg_rel = "processed/segmentations/atlas-Yeo_dseg.nii.gz"
    fake_subject.add_nifti(seg_rel)
    tsv = fake_subject.root / "processed" / "segmentations" / "atlas-Yeo_dseg.tsv"
    tsv.write_text("index\tnetwork_label\tnetwork_label_17network\n1\tDefault\tDefA\n2\tDefault\tDefB\n3\tVis\tVisA\n")
    return fake_subject, seg_rel


def _mrcalc_runner(monkeypatch, fail=False, record=None):
    def run(argv, **kw):
        if record is not None:
            record.append(list(argv))
        if argv[0] == "mrcalc":
            if fail:
                return SimpleNamespace(returncode=1, stderr="mrcalc exploded")
            Path(argv[argv.index("-force") - 1] if "-force" in argv else argv[-1]).touch()
        return SimpleNamespace(returncode=0, stderr="", stdout="")
    monkeypatch.setattr(te.subprocess, "run", run)


@pytest.mark.parametrize("fn", ["_network_mesh_for_export", "_ensure_network_mask_nifti_for_volume"])
def test_network_validation_errors(atlas, fn, tmp_path, fake_exec):
    sub, seg = atlas
    f = getattr(te, fn)
    sp = sub.paths
    assert "network_type" in f(sp, seg, "5networks", NET, tmp_path)[1]
    assert f(sp, "../etc/passwd", "7networks", NET, tmp_path)[1] == "Invalid path"
    assert f(sp, "processed/x.txt", "7networks", NET, tmp_path)[1] == "File type not allowed"
    assert f(sp, "processed/missing.nii.gz", "7networks", NET, tmp_path)[1] == "Parcellation file not found"
    odd = sub.add_nifti("processed/segmentations/weird.nii.gz")
    assert "atlas_id" in f(sp, "processed/segmentations/weird.nii.gz", "7networks", NET, tmp_path)[1]
    assert odd.exists()
    assert "No parcels" in f(sp, seg, "7networks", "Nonexistent", tmp_path)[1]
    (sub.root / "processed" / "segmentations" / "atlas-Yeo_dseg.tsv").unlink()
    assert "TSV file not found" in f(sp, seg, "7networks", NET, tmp_path)[1]


@pytest.mark.parametrize("fn", ["_network_mesh_for_export", "_ensure_network_mask_nifti_for_volume"])
def test_network_mrcalc_missing(atlas, fn, tmp_path, fake_exec):
    sub, seg = atlas
    fake_exec.which_missing.add("mrcalc")
    assert "mrcalc" in getattr(te, fn)(sub.paths, seg, "7networks", NET, tmp_path)[1]


@pytest.mark.parametrize("fn", ["_network_mesh_for_export", "_ensure_network_mask_nifti_for_volume"])
def test_network_mrcalc_failure(atlas, fn, tmp_path, fake_exec, monkeypatch):
    sub, seg = atlas
    _mrcalc_runner(monkeypatch, fail=True)
    path, err = getattr(te, fn)(sub.paths, seg, "7networks", NET, tmp_path)
    assert path is None and "mrcalc binary mask failed: mrcalc exploded" in err


def test_ensure_network_mask_builds_then_caches(atlas, tmp_path, fake_exec, monkeypatch):
    sub, seg = atlas
    rec = []
    _mrcalc_runner(monkeypatch, record=rec)
    work = tmp_path / "w"
    work.mkdir()
    path, err = te._ensure_network_mask_nifti_for_volume(sub.paths, seg, "7networks", NET, work)
    assert err == "" and path.exists()
    mr = [c for c in rec if c[0] == "mrcalc"]
    assert len(mr) == 2 and mr[0][2] == "1" and "-eq" in mr[0]  # indices 1, 2
    assert path.parent == sub.paths.processed / "cache" / "parcellation" or path.parent == work
    rec.clear()
    again, err = te._ensure_network_mask_nifti_for_volume(sub.paths, seg, "7networks", NET, work)
    assert err == "" and again.exists() and rec == []


def test_network_mesh_uses_cache_then_builds(atlas, tmp_path, fake_exec, monkeypatch):
    sub, seg = atlas
    rec = []
    _mrcalc_runner(monkeypatch, record=rec)
    sentinel = tmp_path / "mesh.obj"
    seen = {}

    def nii2mesh(mask, work):
        seen["mask"] = mask
        return sentinel, ""
    monkeypatch.setattr(te, "_run_nii2mesh_obj", nii2mesh)
    work = tmp_path / "w"
    work.mkdir()
    obj, err = te._network_mesh_for_export(sub.paths, seg, "17networks", "DefA", work)
    assert (obj, err) == (sentinel, "")
    assert seen["mask"].parent == work and seen["mask"].exists()
    assert len([c for c in rec if c[0] == "mrcalc"]) == 1  # only parcel 1 in 17-net DefA

    # Pre-existing mesh cache short-circuits everything
    import hashlib
    target = str(sub.root / seg)
    mt = Path(target).stat().st_mtime
    key = hashlib.md5(f"{target}:{mt}:7networks:{NET}:binary:mesh".encode()).hexdigest()[:16]
    cache = sub.paths.processed / "cache" / "parcellation" / f"Yeo_7networks_{NET}_{key}.obj"
    cache.parent.mkdir(parents=True, exist_ok=True)
    cache.write_text("v 0 0 0")
    rec.clear()
    assert te._network_mesh_for_export(sub.paths, seg, "7networks", NET, work) == (cache, "")
    assert rec == []


def test_network_mesh_reuses_nifti_cache(atlas, tmp_path, fake_exec, monkeypatch):
    sub, seg = atlas
    import hashlib
    target = str(sub.root / seg)
    mt = Path(target).stat().st_mtime
    key = hashlib.md5(f"{target}:{mt}:7networks:{NET}:binary".encode()).hexdigest()[:16]
    cache = sub.paths.processed / "cache" / "parcellation" / f"Yeo_7networks_{NET}_{key}.nii.gz"
    cache.parent.mkdir(parents=True, exist_ok=True)
    cache.write_bytes(b"mask")
    monkeypatch.setattr(te.subprocess, "run", lambda *a, **k: pytest.fail("no tool should run"))
    monkeypatch.setattr(te, "_run_nii2mesh_obj", lambda m, w: (None, "nii2mesh not installed"))
    work = tmp_path / "w"
    work.mkdir()
    assert te._network_mesh_for_export(sub.paths, seg, "7networks", NET, work) == (None, "nii2mesh not installed")
    assert (work / f"Yeo_7networks_{NET}.nii.gz").read_bytes() == b"mask"


def test_network_tsv_unreadable(atlas, tmp_path, fake_exec, monkeypatch):
    sub, seg = atlas
    monkeypatch.setattr(te, "parcel_indices_for_network", lambda *a: (_ for _ in ()).throw(RuntimeError("bad")))
    for fn in (te._network_mesh_for_export, te._ensure_network_mask_nifti_for_volume):
        assert fn(sub.paths, seg, "7networks", NET, tmp_path)[1] == "Failed to read TSV: bad"


# ------------------------------------------- unique output names (collision)

def test_unique_tract_stem_dedupes_and_is_idempotent():
    reg = {}
    a = Path("/s/tracts/tck/AF_L.tck")
    b = Path("/s/tracts/trk/AF_L.trk")
    c = Path("/s/other/AF_L.tck")
    assert te.unique_tract_stem(reg, a) == "AF_L"
    assert te.unique_tract_stem(reg, b) == "AF_L_2"
    assert te.unique_tract_stem(reg, c) == "AF_L_3"
    assert te.unique_tract_stem(reg, a) == "AF_L"
    assert te.unique_tract_stem(reg, c) == "AF_L_3"


def test_convert_tracts_same_basename_keeps_all(tmp_path):
    root = tmp_path / "subj"
    (root / "d1").mkdir(parents=True)
    (root / "d2").mkdir(parents=True)
    (root / "d1" / "AF_L.tck").write_bytes(b"one")
    (root / "d2" / "AF_L.tck").write_bytes(b"two")
    sp = SimpleNamespace(main_folder=root, tracts=root / "d1")
    ref = tmp_path / "t1.nii.gz"
    ref.write_bytes(b"x")
    out = tmp_path / "out"
    out.mkdir()
    reg = {}
    te._convert_tracts_core(out, sp, SID, ["d1/AF_L.tck"], ["tck"], structural=ref, stem_registry=reg)
    te._convert_tracts_core(out, sp, SID, ["d2/AF_L.tck"], ["tck"], structural=ref, stem_registry=reg)
    assert (out / "AF_L" / "AF_L.tck").read_bytes() == b"one"
    assert (out / "AF_L_2" / "AF_L_2.tck").read_bytes() == b"two"
    out2 = tmp_path / "out2"
    out2.mkdir()
    te._convert_tracts_core(out2, sp, SID, ["d1/AF_L.tck", "d2/AF_L.tck"], ["tck"], structural=ref)
    assert (out2 / "AF_L" / "AF_L.tck").read_bytes() == b"one"
    assert (out2 / "AF_L_2" / "AF_L_2.tck").read_bytes() == b"two"


def test_batch_dicom_script_has_unique_valid_series_uids(tmp_path, monkeypatch):
    """Each exported tract must be its own DICOM series, or viewers merge/overwrite them."""
    import re
    from app.services import tract_export as te

    captured = {}

    def fake_run(argv, **kw):
        captured['script'] = Path(argv[-1]).read_text()
        class R:
            returncode = 0
        return R()

    monkeypatch.setattr(te, '_find_slicer_executable', lambda: '/fake/Slicer')
    monkeypatch.setattr(te.subprocess, 'run', fake_run)
    te._batch_convert_to_dicom([('/a.nii.gz', '/o/a', 'AF_L')], 'S1', tmp_path)
    first = captured['script']
    te._batch_convert_to_dicom([('/b.nii.gz', '/o/b', 'AF_R')], 'S1', tmp_path)
    second = captured['script']

    assert '{study_id}' not in first
    study = re.findall(r"StudyInstanceUID', \"([0-9.]+)\"", first)
    assert study and re.fullmatch(r'2\.25\.\d+', study[0]) and len(study[0]) <= 64
    assert study == re.findall(r"StudyInstanceUID', \"([0-9.]+)\"", second)
    assert "exp.setTag('SeriesInstanceUID', series_uid)" in first
    assert 'series_uid = "2.25." + str(uuid.uuid4().int)' in first


def test_convert_deduplicated_stem_converts_and_leaves_no_strays(conv):
    sub, ex, out, tck = conv
    _emulate_nib(ex)
    ex.which_missing.discard("nib-trk2tck")
    a = sub.root / "processed/tracts/trk/AF_L.trk"
    b = sub.root / "processed/tracts/other/AF_L.trk"
    for p in (a, b):
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(b"trk")
    files = te._convert_tracts_core(out, sub.paths, SID, ["processed/tracts/trk/AF_L.trk", "processed/tracts/other/AF_L.trk"], ["tck"])
    names = {f.relative_to(out).as_posix() for f in files}
    assert {"AF_L/AF_L.tck", "AF_L_2/AF_L_2.tck"} <= names
    assert [p.name for p in sub.root.joinpath("processed/tracts").rglob("*.tck")] == ["af.tck"]


def test_convert_nib_timeout_skips_without_stray(conv, monkeypatch):
    sub, ex, out, _ = conv
    ex.which_missing.discard("nib-trk2tck")
    trk = sub.root / "processed/tracts/bar.trk"
    trk.write_bytes(b"trk")

    def boom(*a, **k):
        raise subprocess.TimeoutExpired("nib-trk2tck", 1)
    monkeypatch.setattr(te.subprocess, "run", boom)
    files = te._convert_tracts_core(out, sub.paths, SID, ["processed/tracts/bar.trk"], ["tck"])
    assert not any(f.name == "bar.tck" for f in files)
    assert not (out / "bar" / "_conv").exists()


def test_reference_exported_in_every_selected_volume_format(tmp_path):
    ref = tmp_path / "t1.nii.gz"; ref.write_bytes(b"nii")
    files, job = te._export_reference(tmp_path / "out", ref, ["tck", "dicom"])
    assert [f.name for f in files] == ["reference.nii.gz"]
    assert job is not None and job[2] == "reference"


def test_dicom_series_numbers_start_at_offset(tmp_path, monkeypatch):
    captured = {}

    def fake_run(argv, **kw):
        captured['script'] = Path(argv[-1]).read_text()
        class R:
            returncode = 0
        return R()
    monkeypatch.setattr(te, '_find_slicer_executable', lambda: '/fake/Slicer')
    monkeypatch.setattr(te.subprocess, 'run', fake_run)
    te._batch_convert_to_dicom([('/a.nii.gz', '/o/a', 'A'), ('/b.nii.gz', '/o/b', 'B')], 'S1', tmp_path, series_start=7)
    assert '"A", 7)' in captured['script'] and '"B", 8)' in captured['script']


def test_dicom_series_folders_get_unique_names(tmp_path, monkeypatch):
    out_a, out_b = tmp_path / "AF_L", tmp_path / "AF R"

    def fake_run(argv, **kw):
        for d in (out_a, out_b):  # what Slicer does: the same scene item id in every fresh run
            (d / "ScalarVolume_11").mkdir(parents=True)
            (d / "ScalarVolume_11" / "IMG0001.dcm").write_text("d")
        class R:
            returncode = 0
        return R()
    monkeypatch.setattr(te, '_find_slicer_executable', lambda: '/fake/Slicer')
    monkeypatch.setattr(te.subprocess, 'run', fake_run)
    te._batch_convert_to_dicom([('/a.nii.gz', str(out_a), 'AF_L'), ('/b.nii.gz', str(out_b), 'AF R')], 'S1', tmp_path, series_start=3)
    assert (out_a / "003_AF_L" / "IMG0001.dcm").exists()
    assert (out_b / "004_AF_R" / "IMG0001.dcm").exists()
    assert not list(tmp_path.rglob("ScalarVolume_*"))
