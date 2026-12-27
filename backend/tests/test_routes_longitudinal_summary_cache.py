"""The longitudinal summary GET must never run tck2connectome; it only reads cached matrices."""
import subprocess
from types import SimpleNamespace

import numpy as np
import pytest

from app.services import tck_matrix as tm

P = "/api/patients"
MAT = np.array([[0, 5, 1], [5, 0, 2], [1, 2, 0]], dtype=float)


@pytest.fixture
def setup(client, fake_subject, fake_exec, monkeypatch):
    for t in ("tck2connectome", "tcksample"):
        fake_exec.which_missing.discard(t)
    for rel in ("processed/reconstruction/tracks.tck", "processed/segmentations/seg-A_dseg.mif"):
        p = fake_subject.root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.touch()
    calls: list[list[str]] = []

    def run(argv, **kw):
        calls.append([str(a) for a in argv])
        out = argv[argv.index("-force") - 1]
        np.savetxt(out, MAT, delimiter=",")
        return SimpleNamespace(returncode=0, stderr="", stdout="")

    monkeypatch.setattr(tm.subprocess, "run", run)
    r = client.post(P, json={"patient_id": "pat", "timepoints": [
        {"subject_id": "subj-001", "date": "2025-01-01", "label": "a"},
        {"subject_id": "subj-002", "date": "2025-02-01", "label": "b"},
    ]})
    assert r.status_code == 200
    return fake_subject, calls


def test_summary_does_not_compute_when_nothing_cached(client, setup):
    _, calls = setup
    body = client.get(f"{P}/pat/longitudinal/summary").json()
    assert calls == []
    entry = body["connectivity_summary"][0]
    assert entry["atlas"] == "A" and entry["available_timepoints"] == 0 and entry["pending"] is True
    assert body["connectivity"]["increased"] == 0


def test_summary_uses_cached_matrix_and_explicit_endpoint_computes(client, setup):
    _, calls = setup
    r = client.get(f"{P}/pat/longitudinal/connectivity", params={"atlas": "A", "method": "count"})
    assert r.status_code == 200 and len(calls) == 1  # subj-002 has no tractogram, subj-001 computed
    calls.clear()
    entry = client.get(f"{P}/pat/longitudinal/summary").json()["connectivity_summary"][0]
    assert calls == [] and entry["available_timepoints"] == 1 and entry["pending"] is True


def test_summary_survives_subprocess_errors(client, setup, monkeypatch):
    from app.routes import longitudinal as lg

    def boom(*a, **k):
        raise subprocess.TimeoutExpired("tck2connectome", 1)

    monkeypatch.setattr(lg, "_compute_tck_matrix", boom)
    assert lg._subject_connectivity_matrix("subj-001", "A", "count") is None
    assert client.get(f"{P}/pat/longitudinal/summary").status_code == 200
