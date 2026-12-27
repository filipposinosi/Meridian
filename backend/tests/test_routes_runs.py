"""HTTP-level tests for app/routes/runs.py (run queue driven with fake module executors).

Gaps only: run-history rotation/ordering is covered by test_run_history.py.
No real module ever runs: ``MODULE_EXECUTORS`` entries are replaced by fast fakes
and gated fakes (bounded waits) so queued -> running -> terminal transitions are
deterministic.
"""
import asyncio
import json
import threading
import time

import pytest

import app.core as core
import app.errors as errors
from app.modules import MODULE_EXECUTORS

SID = "subj-001"
TERMINAL = {"completed", "error", "cancelled"}


def _wait(client, run_id, want=TERMINAL, timeout=3.0):
    deadline = time.time() + timeout
    st = None
    while time.time() < deadline:
        st = client.get(f"/api/run/{run_id}").json()
        if st["status"] in want:
            return st
        time.sleep(0.01)
    raise AssertionError(f"run {run_id} never reached {want}; last={st}")


@pytest.fixture
def env(client, data_root, monkeypatch, tmp_path):
    """Isolated run registries/history, fake executors and a gate to hold runs."""
    core.RUNS.clear()
    core.RUN_LOGS.clear()
    gate = threading.Event()
    seen = []

    def fast(sp, log):
        seen.append(sp.subject_id)
        log("hello from fast")

    def boom(sp, log):
        raise RuntimeError("kaboom")

    def gated(sp, log, opts, ctx):
        seen.append(("gated", opts))
        gate.wait(5)
        if core.is_run_cancelled(ctx["run_id"]):
            raise RuntimeError("Cancelled by user")
        log("gated done")

    monkeypatch.setitem(MODULE_EXECUTORS, "fastmod", fast)
    monkeypatch.setitem(MODULE_EXECUTORS, "boommod", boom)
    monkeypatch.setitem(MODULE_EXECUTORS, "gatedmod", gated)

    class Env:
        pass

    e = Env()
    e.gate, e.seen, e.history = gate, seen, tmp_path / "state" / "runs.jsonl"
    yield e
    gate.set()  # never leave the worker blocked
    deadline = time.time() + 3
    while time.time() < deadline and any(
            r.get("status") in ("queued", "running", "cancelling") for r in list(core.RUNS.values())):
        time.sleep(0.01)
    core.RUNS.clear()
    core.RUN_LOGS.clear()


def _start(client, modules, subject=SID, **extra):
    body = {"selection": {"subject_id": subject, "modules": modules, **extra}}
    r = client.post("/api/run", json=body)
    assert r.status_code == 200, r.text
    return r.json()["run_id"]


def test_submit_run_completes_and_records_history(client, env):
    rid = _start(client, ["fastmod"])
    assert rid.startswith(f"{SID}-")
    st = _wait(client, rid)
    assert st["status"] == "completed" and st["message"] == "All modules finished"
    assert st["subject"] == SID and st["modules"] == ["fastmod"]
    assert st["algorithm"] == "mrtrix_singleshell_ss3t_noACT"
    assert st["module_progress"][0]["status"] == "completed" and st["module_progress"][0]["progress"] == 100
    assert env.seen == [SID]
    deadline = time.time() + 2
    hist = []
    while time.time() < deadline and not hist:
        hist = client.get("/api/runs/history").json()["runs"]
        time.sleep(0.01)
    assert hist[0]["run_id"] == rid and hist[0]["status"] == "completed" and hist[0]["modules"] == ["fastmod"]


def test_status_transitions_queued_running_done(client, env):
    first = _start(client, ["gatedmod"], module_options={"gatedmod": {"k": 1}}, algorithm="myalgo")
    assert _wait(client, first, want={"running"})["algorithm"] == "myalgo"
    second = _start(client, ["fastmod"])
    st = client.get(f"/api/run/{second}").json()
    assert st["status"] == "queued" and st["queue_position"] == 1
    active = {a["run_id"]: a for a in client.get("/api/runs/active").json()["active_runs"]}
    assert active[first]["status"] == "running" and "elapsed" in active[first]
    assert active[second]["status"] == "queued" and active[second]["queue_position"] == 1
    env.gate.set()
    assert _wait(client, first)["status"] == "completed"
    assert _wait(client, second)["status"] == "completed"
    assert ("gated", {"k": 1}) in env.seen


def test_failed_module_marks_run_error(client, env):
    rid = _start(client, ["boommod", "fastmod"])
    st = _wait(client, rid)
    assert st["status"] == "error" and st["message"] == "One or more modules failed"
    assert [m["status"] for m in st["module_progress"]] == ["error", "completed"]  # siblings still run
    hist = client.get("/api/runs/history").json()["runs"]
    assert hist[0]["run_id"] == rid and hist[0]["status"] == "error"


def test_unknown_executor_is_skipped(client, env):
    rid = _start(client, ["nosuchmod"])
    st = _wait(client, rid)
    assert st["status"] == "completed"
    assert st["module_progress"][0]["status"] == "skipped"


def test_run_validation_and_unknown_status(client, env):
    assert client.post("/api/run", json={"selection": {"subject_id": SID, "modules": []}}).status_code == 422
    assert client.post("/api/run", json={}).status_code == 422
    r = client.get("/api/run/does-not-exist")
    assert r.status_code == 200 and r.json() == {"run_id": "does-not-exist", "status": "unknown", "message": "Run not found"}


def test_run_needing_docker_is_refused_without_docker(client, env, fake_exec, monkeypatch):
    import app.errors as errors
    monkeypatch.setattr(errors, "_docker_cache", (0.0, None))
    fake_exec.which_missing.add("docker")
    r = client.post("/api/run", json={"selection": {"subject_id": SID, "modules": ["preprocessing"]}})
    assert r.status_code == 503
    assert not core.RUNS
    r = client.post("/api/multi-run", json={"subject_ids": [SID], "modules": ["preprocessing"]})
    assert r.status_code == 503 and not core.RUNS


def test_cancel_unknown_and_finished_run(client, env):
    r = client.post("/api/run/nope/cancel")
    assert r.status_code == 400
    rid = _start(client, ["fastmod"])
    _wait(client, rid)
    assert client.post(f"/api/run/{rid}/cancel").status_code == 400  # already terminal


def test_cancel_running_run(client, env):
    rid = _start(client, ["gatedmod"])
    _wait(client, rid, want={"running"})
    r = client.post(f"/api/run/{rid}/cancel")
    assert r.status_code == 200 and r.json() == {"status": "cancelling"}
    assert client.get(f"/api/run/{rid}").json()["status"] == "cancelling"
    env.gate.set()
    st = _wait(client, rid)
    assert st["status"] == "cancelled" and st["message"] == "Cancelled"
    assert client.get("/api/runs/history").json()["runs"][0]["status"] == "cancelled"


def test_cancel_queued_run_is_never_executed(client, env):
    first = _start(client, ["gatedmod"])
    _wait(client, first, want={"running"})
    second = _start(client, ["fastmod"])
    assert client.post(f"/api/run/{second}/cancel").status_code == 200
    env.gate.set()
    assert _wait(client, first)["status"] == "completed"
    assert _wait(client, second)["status"] == "cancelled"
    assert env.seen.count(SID) == 0  # fast module never ran
    assert "cancelled while queued" in core._run_log_path(second).read_text()


def test_skip_module(client, env):
    assert client.post("/api/run/nope/module/fastmod/skip").status_code == 400
    first = _start(client, ["gatedmod"])
    _wait(client, first, want={"running"})
    rid = _start(client, ["fastmod", "boommod"])
    assert client.post(f"/api/run/{rid}/module/zzz/skip").status_code == 400
    r = client.post(f"/api/run/{rid}/module/boommod/skip")
    assert r.status_code == 200 and r.json() == {"status": "skipping"}
    env.gate.set()
    st = _wait(client, rid)
    assert st["status"] == "completed"  # skipped failure module did not fail the run
    assert [m["status"] for m in st["module_progress"]] == ["completed", "cancelled"]


def test_batch_status_dedupes_and_flags_unknown(client, env):
    rid = _start(client, ["fastmod"])
    _wait(client, rid)
    r = client.post("/api/runs/status", json={"run_ids": [rid, rid, "", "ghost"]})
    runs = r.json()["runs"]
    assert [x["status"] for x in runs] == ["completed", "unknown"]
    # the unknown entry carries its run_id so the UI can clear a "disconnected" run
    assert runs[1]["run_id"] == "ghost"
    assert client.post("/api/runs/status", json={}).status_code == 422


class _FakeRequest:
    """Request stub: connected for ``ticks`` polls, then disconnected."""

    def __init__(self, ticks):
        self.ticks = ticks

    async def is_disconnected(self):
        self.ticks -= 1
        return self.ticks < 0


def _drain(resp):
    # The TestClient buffers whole responses, so an endless SSE route would never return
    # over HTTP; drive the route's generator directly with a request that disconnects.
    async def go():
        return [chunk async for chunk in resp.body_iterator]
    return asyncio.run(asyncio.wait_for(go(), 5))


def test_logs_sse_streams_buffered_lines(client, env, monkeypatch):
    from app.routes import runs as runs_routes
    monkeypatch.setattr(runs_routes.asyncio, "sleep", lambda s: _noop())
    core.append_log("sse-run", "first line")
    core.append_log("sse-run", "second line")
    assert "sse-run" not in core.RUN_LOGS  # run logs live on disk only, never buffered in memory
    resp = asyncio.run(runs_routes.stream_logs("sse-run", _FakeRequest(2)))
    assert resp.media_type == "text/event-stream"
    chunks = _drain(resp)
    assert len(chunks) == 2
    assert chunks[0].startswith("data: [") and chunks[0].endswith("first line\n\n")
    assert chunks[1].endswith("second line\n\n")
    # unknown run: stream just idles until the client leaves
    assert _drain(asyncio.run(runs_routes.stream_logs("ghost", _FakeRequest(1)))) == []


async def _noop():
    return None


def test_runs_stream_reports_active_run_once(client, env, monkeypatch):
    from app.routes import runs as runs_routes
    monkeypatch.setattr(runs_routes.asyncio, "sleep", lambda s: _noop())
    rid = _start(client, ["fastmod"])
    _wait(client, rid)
    core.RUNS["live-run"] = {"status": "running", "subject": SID, "modules": ["x"], "run_id": "live-run"}
    try:
        chunks = _drain(asyncio.run(runs_routes.stream_runs(_FakeRequest(3))))
    finally:
        core.RUNS.pop("live-run", None)  # a fake "running" entry would stall env teardown
    assert len(chunks) == 1  # unchanged payload is not re-sent
    payload = json.loads(chunks[0][len("data: "):])
    # the finished run was seeded as already reported; only the active one is pushed
    assert [p["run_id"] for p in payload] == ["live-run"]


def test_menu_availability(client, env):
    menu = client.get("/api/menu").json()["menu"]
    assert menu and [m["index"] for m in menu] == list(range(1, len(menu) + 1))
    for item in menu:
        assert item["available"] == all(item["available_modules"].values())


def test_multi_run_validation_and_start(client, env):
    assert client.post("/api/multi-run", json={"subject_ids": [], "modules": ["fastmod"]}).status_code == 422
    assert client.post("/api/multi-run", json={"subject_ids": [SID], "modules": []}).status_code == 422
    r = client.post("/api/multi-run", json={"subject_ids": [SID, "subj-002", "../bad"], "modules": ["fastmod"]})
    assert r.status_code == 200
    body = r.json()
    assert body["started_count"] == 2 and body["requested_count"] == 3 and len(body["run_ids"]) == 2
    assert {rid.rsplit("-", 1)[0] for rid in body["run_ids"]} == {SID, "subj-002"}
    for rid in body["run_ids"]:
        assert _wait(client, rid)["status"] == "completed"
    r = client.post("/api/multi-run", json={"subject_ids": ["../bad"], "modules": ["fastmod"]})
    assert r.status_code == 500


def test_module_options_endpoints_and_dependencies(client, env):
    assert client.get("/api/module/nosuchmodule/options").status_code in (200, 404)
    r = client.get("/api/system/dependencies")
    assert r.status_code == 200 and isinstance(r.json(), dict)


@pytest.mark.parametrize("choice", ["TractCloud", "FODSeg"])
def test_run_rejects_removed_autotracking_frameworks(client, env, monkeypatch, choice):
    monkeypatch.setitem(MODULE_EXECUTORS, "autotracking", lambda sp, log, opts, ctx: None)
    bad = {"autotracking": {"choice": choice}}
    r = client.post("/api/run", json={"selection": {"subject_id": SID, "modules": ["autotracking"],
                                                    "module_options": bad}})
    assert r.status_code == 422
    assert "no longer available" in r.text


# ---- ACT prerequisite: segmentBrainStructures auto-inserted before reconstruction ----
ACT = "mrtrix_singleshell_ss3t_ACT-hsvs"


def _act_run(client, modules, choice=ACT):
    opts = {"reconstruction": {"choice": choice}} if choice else {}
    rid = _start(client, modules, module_options=opts)
    return _wait(client, rid)["modules"]


@pytest.fixture
def act_env(env, monkeypatch):
    for m in ("segmentBrainStructures", "reconstruction"):
        monkeypatch.setitem(MODULE_EXECUTORS, m, lambda sp, log, *a, **k: None)
    # The executors are fakes, so the run needs no real Docker (CI's macOS runners have none).
    monkeypatch.setattr(errors, "docker_problem", lambda: None)
    return env


def test_act_without_brain_structures_inserts_segmentation(client, act_env):
    assert _act_run(client, ["reconstruction"]) == ["segmentBrainStructures", "reconstruction"]


def test_act_with_brain_structures_unchanged(client, act_env):
    sp = core.SubjectPaths(SID)
    f = sp.freesurfer / f"sub-{SID}" / "mri" / "aparc+aseg.mgz"
    f.parent.mkdir(parents=True, exist_ok=True)
    f.write_bytes(b"x")
    assert _act_run(client, ["reconstruction"]) == ["segmentBrainStructures", "reconstruction"]  # volumes only: no surfaces
    for h in ("lh", "rh"):
        for k in ("white", "pial"):
            (f.parents[1] / "surf" / f"{h}.{k}").parent.mkdir(parents=True, exist_ok=True)
            (f.parents[1] / "surf" / f"{h}.{k}").write_bytes(b"x")
    assert _act_run(client, ["reconstruction"]) == ["reconstruction"]


def test_noact_unchanged(client, act_env):
    assert _act_run(client, ["reconstruction"], choice="mrtrix_singleshell_ss3t_noACT") == ["reconstruction"]


def test_existing_segmentation_not_duplicated(client, act_env):
    assert _act_run(client, ["segmentBrainStructures", "reconstruction"]) == ["segmentBrainStructures", "reconstruction"]


def test_multi_run_inserts_once(client, act_env):
    r = client.post("/api/multi-run", json={"subject_ids": [SID], "modules": ["reconstruction"],
                                            "module_options": {"reconstruction": {"choice": ACT}}})
    assert r.status_code == 200, r.text
    # fresh subject: preprocessing is auto-added too, segmentation sits between it and reconstruction
    assert _wait(client, r.json()["run_ids"][0])["modules"] == ["preprocessing", "segmentBrainStructures", "reconstruction"]
