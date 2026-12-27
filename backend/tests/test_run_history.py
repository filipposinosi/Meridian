from app.services.run_history import read_history, record_run


def test_history_order_limit_and_corrupt_lines(tmp_path):
    p = tmp_path / "state" / "runs.jsonl"
    for i in range(3):
        record_run({"run_id": f"r{i}", "subject": "s", "modules": ["m"], "status": "completed", "started": 1.0}, p)
    with open(p, "a") as f:
        f.write("{not json\n[1]\n")
    record_run({"run_id": "r3", "subject": "s", "modules": ["m"], "status": "error", "message": "boom"}, p)
    h = read_history(50, p)
    assert [e["run_id"] for e in h] == ["r3", "r2", "r1", "r0"]
    assert h[0]["error"] == "boom"
    assert [e["run_id"] for e in read_history(2, p)] == ["r3", "r2"]
    assert read_history(5, tmp_path / "missing.jsonl") == []


def test_record_never_raises(tmp_path):
    blocker = tmp_path / "f"
    blocker.write_text("x")
    record_run({"run_id": "x"}, blocker / "runs.jsonl")


def test_history_endpoint(client):
    r = client.get("/api/runs/history?limit=5")
    assert r.status_code == 200 and isinstance(r.json()["runs"], list)


def test_rotation_and_tail_read(tmp_path, monkeypatch):
    from app.services import run_history as rh
    monkeypatch.setattr(rh, "MAX_BYTES", 400)
    monkeypatch.setattr(rh, "_CHUNK", 64)
    p = tmp_path / "runs.jsonl"
    for i in range(12):
        record_run({"run_id": f"r{i}", "subject": "s", "modules": ["m"], "status": "completed"}, p)
    assert p.with_name("runs.jsonl.1").exists()
    ids = [e["run_id"] for e in read_history(100, p)]
    assert ids[0] == "r11" and ids == sorted(ids, key=lambda x: -int(x[1:]))
    assert len(ids) >= 6
    assert [e["run_id"] for e in read_history(3, p)] == ["r11", "r10", "r9"]
