"""DSI Studio launcher: tck->trk conversion and argv building (Popen mocked)."""
import os
import time
from pathlib import Path

import nibabel as nib
import numpy as np
import pytest

from app.routes import external_tools as et

SID = "subj-001"


def test_convert_tck_to_trk_cached(fake_subject, tmp_path):
    tck = fake_subject.add_tck("processed/tracts/tck/a.tck", n_streamlines=3)
    ref = fake_subject.root / f"sub-{SID}/anat/sub-{SID}_T1w.nii.gz"
    out_dir = tmp_path / "trk_dsi"
    trk = et.convert_tract_to_trk(tck, ref, out_dir)
    assert trk.suffix == ".trk" and trk.parent == out_dir
    loaded = nib.streamlines.load(str(trk))
    assert len(loaded.streamlines) == 3
    img = nib.load(str(ref))
    assert np.allclose(loaded.header["voxel_to_rasmm"], img.affine)
    assert list(loaded.header["dimensions"]) == list(img.shape[:3])
    m = trk.stat().st_mtime_ns
    assert et.convert_tract_to_trk(tck, ref, out_dir) == trk
    assert trk.stat().st_mtime_ns == m  # reused, not rewritten
    future = time.time() + 100
    os.utime(tck, (future, future))
    et.convert_tract_to_trk(tck, ref, out_dir)
    assert trk.stat().st_mtime_ns != m  # source newer -> regenerated


def test_build_args(tmp_path):
    a = et.build_dsi_studio_args("dsi", Path("/x/t1.nii.gz"), [Path("/a.trk"), Path("/b.trk")], tmp_path)
    assert a[0] == "dsi" and a[1].endswith(".csv")
    assert Path(a[1]).read_text().splitlines() == [
        "open_fib,/x/t1.nii.gz,,", "open_tract,/a.trk,,", "open_tract,/b.trk,,"]


def _patch(monkeypatch):
    calls = []
    monkeypatch.setattr(et, "check_optional_dependency", lambda n: {"installed": True})
    monkeypatch.setattr(et.subprocess, "Popen", lambda args, **k: calls.append(args))
    return calls


def test_open_uses_requested_tracts(client, fake_subject, monkeypatch):
    calls = _patch(monkeypatch)
    fake_subject.add_tck("processed/tracts/tck/a.tck")
    fake_subject.add_tck("processed/tracts/tck/b.tck")
    r = client.post("/api/dsi-studio/open", json={
        "subject_id": SID, "tract_paths": ["processed/tracts/tck/a.tck"]})
    assert r.status_code == 200, r.text
    tract_arg = Path(calls[0][1]).read_text()
    assert "/a_" in tract_arg and "/b_" not in tract_arg


def test_open_defaults_to_all_tracts(client, fake_subject, monkeypatch):
    calls = _patch(monkeypatch)
    fake_subject.add_tck("processed/tracts/tck/a.tck")
    fake_subject.add_tck("processed/tracts/deep/b.tck")
    r = client.post("/api/dsi-studio/open", json={"subject_id": SID})
    assert r.status_code == 200, r.text
    tract_arg = Path(calls[0][1]).read_text()
    assert "/a_" in tract_arg and "/b_" in tract_arg


@pytest.mark.parametrize("bad", ["../../etc/passwd.tck", "/etc/x.tck", "processed/tracts/a.txt"])
def test_open_rejects_bad_paths(client, fake_subject, monkeypatch, bad):
    calls = _patch(monkeypatch)
    r = client.post("/api/dsi-studio/open", json={"subject_id": SID, "tract_paths": [bad]})
    assert r.status_code == 400 and not calls
