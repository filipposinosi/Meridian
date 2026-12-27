"""Live registration service + routes (synthetic 32^3 volumes, no external tools)."""
import json
import threading

import nibabel as nib
import numpy as np
import pytest

from app.core import SubjectPaths
from app.services import live_registration as lr

SID = "subj-001"
BASE = f"/api/subjects/{SID}"
REF_REL = f"processed/preprocessing/sub-{SID}_desc-preproc_T1w.nii.gz"
SHIFT = np.array([5.0, -3.0, 2.0])  # RAS mm applied to the moving image


def _blobs(n=32):
    g = np.mgrid[0:n, 0:n, 0:n].astype(np.float32)
    data = np.zeros((n, n, n), np.float32)
    for c, s, a in [((12, 14, 16), 4.0, 1.0), ((20, 18, 12), 3.0, 0.7), ((16, 10, 20), 3.5, 0.5),
                    ((10, 22, 14), 3.0, 0.8)]:
        d2 = sum((g[i] - c[i]) ** 2 for i in range(3))
        data += a * np.exp(-d2 / (2 * s * s))
    return data


def _affine(offset=(0, 0, 0)):
    a = np.diag([2.0, 2.0, 2.0, 1.0])
    a[:3, 3] = [-30.0, -30.0, -30.0]
    a[:3, 3] += offset
    return a


@pytest.fixture
def setup(data_root):
    root = data_root / SID
    ref = root / REF_REL
    ref.parent.mkdir(parents=True)
    nib.save(nib.Nifti1Image(_blobs(), _affine()), str(ref))
    mov = root / "processed" / "moving_T2w.nii.gz"
    # same content, world position shifted by SHIFT; cropped in x so the geometric centres
    # differ and the initializer alone cannot recover the shift (the optimizer must).
    nib.save(nib.Nifti1Image(_blobs()[:26], _affine(SHIFT)), str(mov))
    return SubjectPaths(SID), root, "processed/moving_T2w.nii.gz"


def _plan(setup, **kw):
    sp, root, src = setup
    plan = lr.plan_live_registration(sp, root, src, "sess", **kw)
    assert isinstance(plan, lr.LivePlan)
    return plan


# ----------------------------------------------------------------- convention
def test_matrix_conversion_roundtrip_and_known_shift():
    # ITK maps fixed(LPS) -> moving(LPS): moving point = fixed point + t, t = (-5, 3, 2) LPS.
    # moving->fixed in LPS is inv(T): translation (5, -3, -2); flipping x,y gives RAS (-5, 3, -2).
    t = np.eye(4)
    t[:3, 3] = [-5.0, 3.0, 2.0]
    m = lr.itk_hom_to_ras_matrix(t)
    assert np.allclose(m[:3, 3], [-5.0, 3.0, -2.0])
    assert np.allclose(m[:3, :3], np.eye(3))
    assert np.allclose(lr.ras_matrix_to_itk_hom(m), t)


def test_matrix_conversion_rotation_consistency():
    th = 0.3
    r = np.eye(4)
    r[:2, :2] = [[np.cos(th), -np.sin(th)], [np.sin(th), np.cos(th)]]
    r[:3, 3] = [1, 2, 3]
    m = lr.itk_hom_to_ras_matrix(r)
    assert np.allclose(lr.ras_matrix_to_itk_hom(m), r)
    # z-axis rotation is unchanged by the x/y flip conjugation except translation signs
    assert np.allclose(m[:2, :2], np.linalg.inv(r[:2, :2]))


# ------------------------------------------------------------------ end to end
def test_service_recovers_known_ras_shift(setup):
    plan = _plan(setup, transform="rigid", metric="mi")
    job = lr.LiveJob()
    lr.run_live_registration(job, plan)
    ev = job.events
    assert ev[-1]["type"] == "done", ev[-1]
    m = np.array(ev[-1]["matrix"]).reshape(4, 4)
    assert np.allclose(m[:3, 3], -SHIFT, atol=1.0), m
    assert np.allclose(m[:3, :3], np.eye(3), atol=0.05)

    levels = [e for e in ev if e["type"] == "level"]
    assert [(e["level"], e["levels"], e["shrink"]) for e in levels] == [(0, 3, 4), (1, 3, 2), (2, 3, 1)]
    for k in range(3):
        iters = [e for e in ev if e["type"] == "iter" and e["level"] == k]
        assert len(iters) >= 1
        assert all(np.isfinite(e["metric"]) and len(e["matrix"]) == 16 for e in iters)
    assert any(e == {"type": "stage", "stage": "init"} for e in ev)
    assert np.isfinite(ev[-1]["metric"])
    first = next(e for e in ev if e["type"] == "iter")
    assert ev[-1]["metric"] < first["metric"]  # metric is minimised

    # resampled output coincides with the final matrix: registered affine = matrix @ moving affine
    out = plan.root / ev[-1]["display_path"]
    assert out.exists()
    ref_img = nib.load(str(plan.ref_abs))
    out_data = np.asarray(nib.load(str(out)).dataobj)
    assert out_data.shape == ref_img.shape
    inner = (slice(6, 26),) * 3
    assert np.corrcoef(out_data[inner].ravel(), np.asarray(ref_img.dataobj)[inner].ravel())[0, 1] > 0.95
    assert np.allclose(m @ nib.load(str(plan.src_abs)).affine, ref_img.affine, atol=1.0)


@pytest.mark.parametrize("transform,metric", [("affine", "ssd"), ("rigid", "ncc")])
def test_other_methods_run(setup, transform, metric):
    job = lr.LiveJob()
    lr.run_live_registration(job, _plan(setup, transform=transform, metric=metric))
    assert job.events[-1]["type"] == "done", job.events[-1]


def test_native_anat_is_not_skull_stripped(setup, monkeypatch):
    """The live path no longer skull-strips; the metric is masked to the reference foreground."""
    sp, root, _ = setup
    anat = root / f"sub-{SID}" / "anat" / f"sub-{SID}_T1w.nii.gz"
    anat.parent.mkdir(parents=True, exist_ok=True)
    nib.save(nib.Nifti1Image(_blobs(), _affine(SHIFT)), str(anat))
    plan = lr.plan_live_registration(sp, root, str(anat.relative_to(root)), "sess", transform="rigid")
    job = lr.LiveJob()
    lr.run_live_registration(job, plan)
    assert {"type": "stage", "stage": "skullstrip"} not in job.events
    assert job.events[0] == {"type": "stage", "stage": "init"}
    assert job.events[-1]["type"] == "done"


def _set_levels(monkeypatch, coarsest, finest):
    from app.services.settings import settings_store
    settings_store.update({"general": {"registrationCoarsestLevel": coarsest,
                                       "registrationFinestLevel": finest}})


def test_levels_from_settings_drive_level_events_and_cache_key(setup, monkeypatch):
    _set_levels(monkeypatch, 8, 2)
    plan = _plan(setup, transform="rigid")
    assert plan.levels == (8, 4, 2)
    job = lr.LiveJob()
    lr.run_live_registration(job, plan)
    assert job.events[-1]["type"] == "done", job.events[-1]
    levels = [e for e in job.events if e["type"] == "level"]
    assert [(e["level"], e["levels"], e["shrink"]) for e in levels] == [(0, 3, 8), (1, 3, 4), (2, 3, 2)]
    m = np.array(job.events[-1]["matrix"]).reshape(4, 4)
    assert np.allclose(m[:3, 3], -SHIFT, atol=2.0), m  # coarse-only run: looser tolerance
    # different level tuple -> different cache entry
    _set_levels(monkeypatch, 4, 1)
    assert _plan(setup, transform="rigid").cache_file != plan.cache_file


def test_single_level_from_settings(setup, monkeypatch):
    _set_levels(monkeypatch, 2, 2)
    job = lr.LiveJob()
    lr.run_live_registration(job, _plan(setup, transform="rigid"))
    assert job.events[-1]["type"] == "done"
    assert [(e["levels"], e["shrink"]) for e in job.events if e["type"] == "level"] == [(1, 2)]


def test_pyramid_downsamples_moving_once_and_masks_reference():
    sitk = lr._sitk()
    fixed = sitk.GetImageFromArray(np.pad(_blobs(), 16).astype(np.float32))
    moving = sitk.GetImageFromArray(np.pad(_blobs(), 16).astype(np.float32))
    moving.SetSpacing((0.5, 0.5, 0.5))
    fixed.SetSpacing((1.0, 1.0, 1.0))
    pyr = lr._build_pyramid(fixed, moving, (4, 2, 1))
    assert [p[0].GetSize()[0] for p in pyr] == [16, 32, 64]
    # moving never stays finer than the level's fixed spacing
    assert [round(p[1].GetSpacing()[0], 3) for p in pyr] == [4.0, 2.0, 1.0]
    f, m, mask, n = pyr[-1]
    assert mask is not None and 500 <= n < np.prod(f.GetSize())  # foreground only


# ------------------------------------------------------------------ fast path
def test_fast_path_same_grid(data_root, setup):
    sp, root, _ = setup
    same = root / "processed" / "same_grid.nii.gz"
    nib.save(nib.Nifti1Image(_blobs(), _affine()), str(same))
    assert lr.plan_live_registration(sp, root, "processed/same_grid.nii.gz", "s") == {
        "job_id": None, "display_path": "processed/same_grid.nii.gz", "registered": False, "matrix": None}


def test_without_reference_the_file_is_shown_as_is(setup):
    # Not preprocessed yet: no default reference, so no registration and no error.
    sp, root, src = setup
    (root / REF_REL).unlink()
    assert lr.plan_live_registration(sp, root, src, "s") == {
        "job_id": None, "display_path": src, "registered": False, "matrix": None}
    # An explicit reference that does not exist is still an error.
    with pytest.raises(lr.HTTPException) as e:
        lr.plan_live_registration(sp, root, src, "s", reference_path="processed/missing.nii.gz")
    assert e.value.status_code == 400


def test_fast_path_after_cached_result(setup, client):
    plan = _plan(setup, transform="rigid")
    job = lr.LiveJob()
    lr.run_live_registration(job, plan)
    assert job.events[-1]["type"] == "done"
    r = client.post(f"{BASE}/live-registration",
                    json={"source_path": plan.source_path, "session_id": "sess", "transform": "rigid"})
    assert r.status_code == 200
    assert r.json() == {"job_id": None, "display_path": job.events[-1]["display_path"], "registered": True,
                        "matrix": job.events[-1]["matrix"]}
    # a different session reuses the cached transform without running a job
    plan.out_path.unlink()
    r2 = client.post(f"{BASE}/live-registration",
                     json={"source_path": plan.source_path, "session_id": "other", "transform": "rigid"})
    assert r2.json()["job_id"] is None and r2.json()["registered"] is True
    assert (plan.root / r2.json()["display_path"]).exists()


def test_validation_errors(setup, client):
    r = client.post(f"{BASE}/live-registration", json={"source_path": "nope.nii.gz", "session_id": "s"})
    assert r.status_code == 404
    r = client.post(f"{BASE}/live-registration",
                    json={"source_path": "x", "session_id": "s", "metric": "bogus"})
    assert r.status_code == 422


# --------------------------------------------------------------------- cancel
def test_cancel_stops_job_thread(setup, monkeypatch, client):
    started = threading.Event()
    real = lr._configure_metric

    def slow_metric(reg, metric):
        real(reg, metric)
        started.set()
    monkeypatch.setattr(lr, "_configure_metric", slow_metric)

    sp, root, src = setup
    r = client.post(f"{BASE}/live-registration",
                    json={"source_path": src, "session_id": "c", "transform": "affine"})
    job_id = r.json()["job_id"]
    assert job_id
    job = lr.get_job(job_id)
    assert started.wait(10)
    assert client.post(f"{BASE}/live-registration/{job_id}/cancel").json() == {"ok": True}
    job.thread.join(timeout=30)
    assert not job.thread.is_alive()
    assert job.events[-1] == {"type": "cancelled"}
    assert not any(e["type"] == "done" for e in job.events)


def test_cancel_unknown_job_404(client):
    assert client.post(f"{BASE}/live-registration/nope/cancel").status_code == 404


# ------------------------------------------------------------------------ SSE
def test_sse_replays_buffered_events(client):
    job = lr.LiveJob()
    lr._JOBS[job.job_id] = job
    job.emit({"type": "stage", "stage": "init"})
    job.emit({"type": "level", "level": 0, "levels": 3, "shrink": 4})
    job.emit({"type": "done", "display_path": "x", "metric": -0.5, "matrix": [0.0] * 16})
    try:
        with client.stream("GET", f"{BASE}/live-registration/{job.job_id}/events") as r:
            assert r.status_code == 200
            assert r.headers["content-type"].startswith("text/event-stream")
            body = "".join(r.iter_text())
    finally:
        lr._JOBS.pop(job.job_id, None)
    events = [json.loads(line[len("data: "):]) for line in body.split("\n\n") if line.startswith("data: ")]
    assert [e["type"] for e in events] == ["stage", "level", "done"]


def test_sse_unknown_job_404(client):
    assert client.get(f"{BASE}/live-registration/nope/events").status_code == 404


# ------------------------------------------------------- cache key / dedupe
def test_method_change_sequence_keeps_results_separate(setup, client):
    sp, root, src = setup
    outs = {}
    for t in ("affine", "rigid", "affine"):
        plan = lr.plan_live_registration(sp, root, src, "sess", transform=t)
        if isinstance(plan, lr.LivePlan):
            job = lr.LiveJob()
            lr.run_live_registration(job, plan)
            outs.setdefault(t, plan.out_path)
        else:
            assert t == "affine" and plan["registered"] is True
            assert plan["display_path"] == str(outs["affine"].relative_to(root))
    assert outs["affine"] != outs["rigid"]
    assert "_mni_tmp" not in outs["affine"].name and "_mni_tmp" not in outs["rigid"].name
    assert outs["affine"].exists() and outs["rigid"].exists()


def test_identical_start_while_running_returns_same_job(setup, monkeypatch, client):
    release = threading.Event()
    real = lr._configure_metric

    def gated(reg, metric):
        release.wait(10)
        real(reg, metric)
    monkeypatch.setattr(lr, "_configure_metric", gated)
    _, _, src = setup
    body = {"source_path": src, "session_id": "d", "transform": "rigid"}
    a = client.post(f"{BASE}/live-registration", json=body).json()["job_id"]
    b = client.post(f"{BASE}/live-registration", json=body).json()["job_id"]
    c = client.post(f"{BASE}/live-registration", json={**body, "transform": "affine"}).json()["job_id"]
    release.set()
    assert a and a == b and c != a
    for j in (a, c):
        lr.get_job(j).thread.join(timeout=30)


def test_start_does_not_dedupe_onto_cancelled_job(setup, monkeypatch, client):
    release = threading.Event()
    real = lr._configure_metric

    def gated(reg, metric):
        release.wait(10)
        real(reg, metric)
    monkeypatch.setattr(lr, "_configure_metric", gated)
    _, _, src = setup
    body = {"source_path": src, "session_id": "dc", "transform": "rigid"}
    a = client.post(f"{BASE}/live-registration", json=body).json()["job_id"]
    assert client.post(f"{BASE}/live-registration/{a}/cancel").json() == {"ok": True}
    b = client.post(f"{BASE}/live-registration", json=body).json()["job_id"]
    release.set()
    assert a and b and b != a
    for j in (a, b):
        lr.get_job(j).thread.join(timeout=30)
    assert lr.get_job(a).events[-1] == {"type": "cancelled"}
    assert lr.get_job(b).events[-1]["type"] == "done"
