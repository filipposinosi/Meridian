"""SynthStrip standalone: argv builder, route validation/traversal, job lifecycle, dependency check/install argv."""
import hashlib
import os
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

from app import core
from app.services import dependency_install as di
from app.services import synthstrip as ss

SID = "subj-001"
BASE = f"/api/subjects/{SID}"
SRC = f"sub-{SID}/anat/sub-{SID}_T1w.nii.gz"
IMG = ss.IMAGE
_detect_gpu = ss.gpu_available
_container_user = ss.container_user
_check_container_access = ss.check_container_access


@pytest.fixture(autouse=True)
def no_host_gpu(monkeypatch):
    monkeypatch.setattr(ss, "gpu_available", lambda: False)
    monkeypatch.setattr(ss, "container_user", lambda d: (501, 20))
    monkeypatch.setattr(ss, "check_container_access", lambda *a: None)


@pytest.mark.parametrize("outcome, expected", [
    (SimpleNamespace(returncode=0, stdout="GPU-123\n"), True),
    (SimpleNamespace(returncode=0, stdout=""), False),
    (SimpleNamespace(returncode=1, stdout="GPU-123\n"), False),
    (OSError("unavailable"), False),
    (ss.subprocess.TimeoutExpired("nvidia-smi", 10), False),
])
def test_gpu_detection(monkeypatch, outcome, expected):
    monkeypatch.setattr(ss.shutil, "which", lambda n: "/usr/bin/nvidia-smi")

    def run(argv, **kwargs):
        assert argv == ["/usr/bin/nvidia-smi", "--query-gpu=uuid", "--format=csv,noheader"]
        assert kwargs["timeout"] == 10
        if isinstance(outcome, Exception):
            raise outcome
        return outcome

    monkeypatch.setattr(ss.subprocess, "run", run)
    assert _detect_gpu() is expected


# ------------------------------------------------------------------ argv builder
def _argv(**kw):
    return ss.build_argv("docker", Path("/d/anat/t1.nii.gz"), Path("/d/processed/skullstrip/t1_desc-brain.nii.gz"),
                         Path("/d/processed/skullstrip/t1_desc-brainmask.nii.gz"), uid=501, gid=20, **kw)


HEAD = ["docker", "run", "--rm", "--platform", "linux/amd64", "-u", "501:20",
        "--mount", "type=bind,source=/d/anat,target=/d/anat,readonly",
        "--mount", "type=bind,source=/d/processed/skullstrip,target=/d/processed/skullstrip"]
TAIL = ["-i", "/d/anat/t1.nii.gz", "-o", "/d/processed/skullstrip/t1_desc-brain.nii.gz",
        "-m", "/d/processed/skullstrip/t1_desc-brainmask.nii.gz"]


def test_argv_defaults_are_minimal():
    assert _argv() == HEAD + [IMG] + TAIL


def test_argv_no_csf_and_border():
    assert _argv(no_csf=True) == HEAD + [IMG] + TAIL + ["--no-csf"]
    assert _argv(border=2.5) == HEAD + [IMG] + TAIL + ["-b", "2.5"]
    assert _argv(no_csf=True, border=0) == HEAD + [IMG] + TAIL + ["--no-csf", "-b", "0"]


def test_argv_paediatric_in_image_model_drops_no_csf():
    m = "/freesurfer/models/synthstrip.infant.1.pt"
    assert _argv(paediatric=True, no_csf=True, model=m) == HEAD + [IMG] + TAIL + ["--model", m]


def test_argv_paediatric_downloaded_model_mounts_read_only():
    m = "/tools/synthstrip/synthstrip.infant.1.pt"
    argv = _argv(paediatric=True, model=m, model_mount=Path("/tools/synthstrip"), border=3)
    assert argv == (HEAD + ["--mount", "type=bind,source=/tools/synthstrip,target=/tools/synthstrip,readonly", IMG] + TAIL + ["--model", m, "-b", "3"])


def test_argv_without_uid_omits_user():
    argv = ss.build_argv("docker", Path("/a/t.nii"), Path("/a/o.nii.gz"), Path("/a/m.nii.gz"))
    assert "-u" not in argv


def test_argv_same_folder_mounts_once_writable_and_rejects_commas():
    argv = ss.build_argv("docker", Path("/d/a/t.nii"), Path("/d/a/o.nii.gz"), Path("/d/a/m.nii.gz"))
    assert argv.count("--mount") == 1 and "readonly" not in argv[argv.index("--mount") + 1]
    with pytest.raises(ss.SynthStripError, match="comma"):
        ss.build_argv("docker", Path("/d,x/t.nii"), Path("/d/o.nii.gz"), Path("/d/m.nii.gz"))


def test_output_names(data_root):
    root = data_root / "subj-001"
    out = root / "processed" / "skullstrip"
    assert ss.output_paths(root, root / "anat" / "t1.nii.gz") == (out / "t1_desc-brain.nii.gz", out / "t1_desc-brainmask.nii.gz")
    assert ss.output_paths(root, root / "anat" / "t1.nii")[0].name == "t1_desc-brain.nii.gz"


# ------------------------------------------------------------------ infant model
@pytest.fixture
def tools(tmp_path, monkeypatch):
    monkeypatch.setattr(ss, "_model_dir", lambda: tmp_path / "tools" / "synthstrip")
    return tmp_path / "tools" / "synthstrip"


def test_infant_model_found_in_image(fake_exec, tools):
    fake_exec.script("--entrypoint ls", stdout="synthstrip.1.pt\nsynthstrip.infant.1.pt\n")
    assert ss.ensure_infant_model("docker") == ("/freesurfer/models/synthstrip.infant.1.pt", None)
    call = fake_exec.calls[0]
    assert call.cmd == ["docker", "run", "--rm", "--platform", "linux/amd64", "--entrypoint", "ls", IMG, "/freesurfer/models"]
    assert (tools / "infant_in_image").read_text() == "1"
    n = len(fake_exec.calls)
    ss.ensure_infant_model("docker")  # cached: no second docker call
    assert len(fake_exec.calls) == n


def test_infant_model_downloaded_trust_on_first_use(fake_exec, tools, monkeypatch):
    fake_exec.script("--entrypoint ls", stdout="synthstrip.1.pt\n")
    payload = b"weights-v1"
    urls = []

    class Resp:
        def __init__(self, data, url=None): self.data, self.pos, self.url = data, 0, url or ss.INFANT_URL
        def geturl(self): return self.url
        def __enter__(self): return self
        def __exit__(self, *a): return False
        def read(self, n):
            chunk, self.pos = self.data[self.pos:self.pos + n], self.pos + n
            return chunk

    def urlopen(req, timeout=0):
        urls.append(req.full_url)
        return Resp(payload)
    monkeypatch.setattr(ss.urllib.request, "urlopen", urlopen)
    model, mount = ss.ensure_infant_model("docker")
    assert urls == [ss.INFANT_URL] and mount == tools and Path(model) == tools / "synthstrip.infant.1.pt"
    assert (tools / "synthstrip.infant.1.pt.sha256").read_text() == hashlib.sha256(payload).hexdigest()
    ss.ensure_infant_model("docker")
    assert len(urls) == 1  # reused, verified against the pinned hash
    (tools / "synthstrip.infant.1.pt").write_bytes(b"tampered")
    with pytest.raises(ss.SynthStripError, match="changed"):
        ss.ensure_infant_model("docker")


def test_infant_download_failure_is_clear(fake_exec, tools, monkeypatch):
    fake_exec.script("--entrypoint ls", stdout="x\n")
    monkeypatch.setattr(ss.urllib.request, "urlopen", lambda *a, **k: (_ for _ in ()).throw(OSError("offline")))
    with pytest.raises(ss.SynthStripError, match="offline"):
        ss.ensure_infant_model("docker")
    assert not list(tools.glob("*.part"))


# ------------------------------------------------------------------ route
@pytest.fixture
def ready(fake_subject, fake_exec, monkeypatch):
    """Docker + SynthStrip available; docker run creates both outputs."""
    monkeypatch.setattr("app.routes.skullstrip.docker_daemon_probe", lambda b=None: (True, ""))
    monkeypatch.setattr("app.routes.skullstrip.check_optional_dependency", lambda k: {"installed": True})
    monkeypatch.setattr("app.routes.skullstrip.docker_cli", lambda: "docker")
    src = fake_subject.root / SRC
    brain, mask = ss.output_paths(fake_subject.root, src)
    fake_exec.script(IMG, creates=[brain, mask], stdout="done")
    fake_subject.src = src
    return fake_subject


def _wait(client, job_id):
    for _ in range(200):
        r = client.get(f"{BASE}/skullstrip-jobs/{job_id}")
        if r.json()["status"] in ("done", "error"):
            return r.json()
        time.sleep(0.02)
    raise AssertionError("job did not finish")


def test_post_runs_job_and_reports_outputs(client, ready, fake_exec):
    r = client.post(f"{BASE}/skullstrip-file", json={"source_path": SRC, "no_csf": True, "border": 2})
    assert r.status_code == 200
    job = _wait(client, r.json()["id"])
    assert job["status"] == "done"
    assert job["outputs"] == {"brain": "processed/skullstrip/sub-subj-001_T1w_desc-brain.nii.gz",
                              "mask": "processed/skullstrip/sub-subj-001_T1w_desc-brainmask.nii.gz"}
    call = fake_exec.calls[-1].cmd
    assert call[:5] == ["docker", "run", "--rm", "--platform", "linux/amd64"]
    assert call[call.index(IMG) + 1:] == [
        "-i", str(ready.src), "-o", str(ready.root / "processed/skullstrip/sub-subj-001_T1w_desc-brain.nii.gz"),
        "-m", str(ready.root / "processed/skullstrip/sub-subj-001_T1w_desc-brainmask.nii.gz"), "--no-csf", "-b", "2"]
    assert "done" in job["log"]


def test_settings_defaults_apply_and_request_overrides(client, ready, fake_exec, monkeypatch):
    monkeypatch.setattr("app.modules.params.resolve.load_module_defaults", lambda m: {})
    monkeypatch.setattr("app.routes.skullstrip.load_module_defaults", lambda m: {"no_csf": True, "border": 3})
    r = client.post(f"{BASE}/skullstrip-file", json={"source_path": SRC})
    _wait(client, r.json()["id"])
    assert fake_exec.calls[-1].cmd[-3:] == ["--no-csf", "-b", "3"]
    r = client.post(f"{BASE}/skullstrip-file", json={"source_path": SRC, "no_csf": True, "border": 3})
    # same parameters, outputs newer than the source: reused, no second docker run
    n = len(fake_exec.find(IMG))
    assert _wait(client, r.json()["id"])["status"] == "done"
    assert len(fake_exec.find(IMG)) == n
    # changed parameters: rerun even though the outputs are current
    r = client.post(f"{BASE}/skullstrip-file", json={"source_path": SRC, "no_csf": False, "border": 1})
    _wait(client, r.json()["id"])
    assert len(fake_exec.find(IMG)) == n + 1


def test_changed_source_reruns(client, ready, fake_exec):
    r = client.post(f"{BASE}/skullstrip-file", json={"source_path": SRC})
    _wait(client, r.json()["id"])
    now = time.time() + 100
    os.utime(ready.src, (now, now))
    n = len(fake_exec.find(IMG))
    r = client.post(f"{BASE}/skullstrip-file", json={"source_path": SRC})
    _wait(client, r.json()["id"])
    assert len(fake_exec.find(IMG)) == n + 1


def test_unchanged_source_reuses_outputs(client, ready, fake_exec):
    now = time.time() + 100
    for p in ss.output_paths(ready.root, ready.src):
        p.parent.mkdir(parents=True, exist_ok=True)
        p.touch()
        os.utime(p, (now, now))
    resolved = ss.resolve_params("synthstrip", {"params": {}})
    ss.write_params_sidecar(ss.sidecar_dir(ready.root, ready.src), "synthstrip", resolved, "synthstrip", ss.IMAGE)
    r = client.post(f"{BASE}/skullstrip-file", json={"source_path": SRC})
    assert r.json()["status"] == "done" and "reusing" in r.json()["log"][0]
    assert not fake_exec.find(IMG)


def test_failed_docker_run_sets_error(client, ready, fake_exec):
    fake_exec.script(IMG, returncode=125, stdout="boom")
    r = client.post(f"{BASE}/skullstrip-file", json={"source_path": SRC})
    job = _wait(client, r.json()["id"])
    assert job["status"] == "error" and "exit 125" in job["error"]


@pytest.mark.parametrize("path", ["../x.nii.gz", "/etc/passwd", f"sub-{SID}/../../x.nii.gz", "a\x00b.nii.gz"])
def test_traversal_rejected(client, ready, path):
    assert client.post(f"{BASE}/skullstrip-file", json={"source_path": path}).status_code == 400


def test_validation_errors(client, ready, fake_subject):
    assert client.post(f"{BASE}/skullstrip-file", json={"source_path": "nope.nii.gz"}).status_code == 404
    (fake_subject.root / "notes.txt").write_text("x")
    assert client.post(f"{BASE}/skullstrip-file", json={"source_path": "notes.txt"}).status_code == 400
    assert client.post(f"{BASE}/skullstrip-file", json={"source_path": SRC, "border": 99}).status_code == 422
    assert client.post("/api/subjects/missing/skullstrip-file", json={"source_path": SRC}).status_code == 404
    assert client.post("/api/subjects/..%2Fx/skullstrip-file", json={"source_path": SRC}).status_code in (400, 404)


def test_docker_missing_or_synthstrip_missing_is_409(client, ready, monkeypatch):
    monkeypatch.setattr("app.routes.skullstrip.docker_daemon_probe", lambda b=None: (False, "docker CLI not found"))
    r = client.post(f"{BASE}/skullstrip-file", json={"source_path": SRC})
    assert r.status_code == 409 and "Dependencies" in r.json()["detail"]
    monkeypatch.setattr("app.routes.skullstrip.docker_daemon_probe", lambda b=None: (True, ""))
    monkeypatch.setattr("app.routes.skullstrip.check_optional_dependency", lambda k: {"installed": False})
    r = client.post(f"{BASE}/skullstrip-file", json={"source_path": SRC})
    assert r.status_code == 409 and "SynthStrip is not installed" in r.json()["detail"]


def test_job_lookup_is_subject_scoped(client, ready, fake_subject):
    r = client.post(f"{BASE}/skullstrip-file", json={"source_path": SRC})
    jid = r.json()["id"]
    _wait(client, jid)
    assert client.get(f"{BASE}/skullstrip-jobs/nope").status_code == 404
    other = fake_subject.root.parent / "subj-002"
    other.mkdir(exist_ok=True)
    assert client.get(f"/api/subjects/subj-002/skullstrip-jobs/{jid}").status_code == 404


def test_log_tail_is_bounded():
    ss._JOBS["j"] = {"log": [], "status": "running"}
    ss._log("j", "\n".join(str(i) for i in range(200)))
    assert len(ss._JOBS["j"]["log"]) == ss.LOG_TAIL
    del ss._JOBS["j"]


# ------------------------------------------------------------------ dependency
def test_dependency_entry_and_check_argv(monkeypatch):
    dep = core.OPTIONAL_DEPENDENCIES["synthstrip"]
    assert dep["check_command"] == "docker image inspect freesurfer/synthstrip:1.8"
    assert dep["requires"] == ["docker"] and core.DEPENDENCY_GROUPS["synthstrip"] == "segmentation"
    seen = []
    monkeypatch.setattr(core.shutil, "which", lambda n: "/usr/bin/docker")
    monkeypatch.setattr(core.subprocess, "run", lambda argv, **k: seen.append(argv) or SimpleNamespace(returncode=0, stdout="[\n{}\n]", stderr=""))
    res = core._check_optional_dependency_base("synthstrip")
    assert seen == [["docker", "image", "inspect", "freesurfer/synthstrip:1.8"]]
    assert res == {"installed": True, "version": "1.8", "error": None}
    monkeypatch.setattr(core.subprocess, "run", lambda argv, **k: SimpleNamespace(returncode=1, stdout="", stderr="Error: No such image"))
    assert core._check_optional_dependency_base("synthstrip")["installed"] is False
    assert core.is_dependency_installable(dep)


def test_install_pulls_image_and_records_infant_model(monkeypatch):
    with di.DEP_INSTALL_LOCK:
        di.DEP_INSTALL_STATUS["synthstrip"] = {"status": "installing", "progress": 0, "logs": []}
    monkeypatch.setattr(di, "docker_cli", lambda: "/x/docker")
    cmds = []
    monkeypatch.setattr(di, "_stream_command", lambda k, argv, **kw: cmds.append([str(a) for a in argv]) or 0)
    monkeypatch.setattr(ss, "image_has_infant_model", lambda d: False)
    assert di._install_docker_image("synthstrip", core.OPTIONAL_DEPENDENCIES["synthstrip"])
    assert cmds == [["/x/docker", "pull", "--platform", "linux/amd64", "freesurfer/synthstrip:1.8"]]
    assert any("downloaded on first use" in line for line in di.DEP_INSTALL_STATUS["synthstrip"]["logs"])


def test_install_failure_messages(monkeypatch):
    with di.DEP_INSTALL_LOCK:
        di.DEP_INSTALL_STATUS["synthstrip"] = {"status": "installing", "progress": 0, "logs": []}
    dep = core.OPTIONAL_DEPENDENCIES["synthstrip"]
    monkeypatch.setattr(di, "docker_cli", lambda: None)
    assert di._install_docker_image("synthstrip", dep) is False
    assert "Docker is required" in di.DEP_INSTALL_STATUS["synthstrip"]["error_msg"]
    monkeypatch.setattr(di, "docker_cli", lambda: "/x/docker")
    monkeypatch.setattr(di, "_stream_command", lambda *a, **k: 1)
    monkeypatch.setattr(di, "docker_daemon_probe", lambda b=None: (False, "Cannot connect"))
    assert di._install_docker_image("synthstrip", dep) is False
    assert "not running" in di.DEP_INSTALL_STATUS["synthstrip"]["error_msg"]


def test_synthstrip_param_specs_and_defaults():
    from app.modules.params import get_param_specs, resolve_params
    specs = {s.name: s for s in get_param_specs("synthstrip")}
    assert set(specs) == {"no_csf", "paediatric", "border"}
    assert specs["border"].tier == "advanced" and specs["border"].default == 1
    assert resolve_params("synthstrip", {}, {}).values == {"no_csf": False, "paediatric": False, "border": 1}
    assert resolve_params("synthstrip", {"params": {"border": 99}}, {}).values["border"] == 10


# ------------------------------------------------------------------ hardening
def _resp_factory(data, url=None):
    class R:
        def __init__(self): self.pos = 0
        def __enter__(self): return self
        def __exit__(self, *a): return False
        def geturl(self): return url or ss.INFANT_URL
        def read(self, n):
            chunk, self.pos = data[self.pos:self.pos + n], self.pos + n
            return chunk
    return R


def test_infant_download_rejects_non_https_redirect(fake_exec, tools, monkeypatch):
    fake_exec.script("--entrypoint ls", stdout="x\n")
    monkeypatch.setattr(ss.urllib.request, "urlopen", lambda *a, **k: _resp_factory(b"abc", "http://evil/x")())
    with pytest.raises(ss.SynthStripError, match="non-https"):
        ss.ensure_infant_model("docker")
    assert not list(tools.glob("synthstrip.infant*"))


def test_infant_download_size_cap_deletes_part(fake_exec, tools, monkeypatch):
    fake_exec.script("--entrypoint ls", stdout="x\n")
    monkeypatch.setattr(ss, "MAX_MODEL_BYTES", 10)
    monkeypatch.setattr(ss.urllib.request, "urlopen", lambda *a, **k: _resp_factory(b"x" * 100)())
    with pytest.raises(ss.SynthStripError, match="500 MB"):
        ss.ensure_infant_model("docker")
    assert not list(tools.glob("synthstrip.infant*"))


def test_pin_mismatch_refuses(fake_exec, tools):
    fake_exec.script("--entrypoint ls", stdout="x\n")
    tools.mkdir(parents=True)
    (tools / "synthstrip.infant.1.pt").write_bytes(b"new")
    (tools / "synthstrip.infant.1.pt.sha256").write_text(hashlib.sha256(b"old").hexdigest())
    with pytest.raises(ss.SynthStripError, match="changed since"):
        ss.ensure_infant_model("docker")


def test_argv_names_container():
    argv = _argv(name="meridian-synthstrip-abc")
    assert argv[:7] == ["docker", "run", "--rm", "--platform", "linux/amd64", "--name", "meridian-synthstrip-abc"]


def test_duplicate_requests_share_one_job(client, ready, fake_exec, monkeypatch):
    import threading
    gate, started = threading.Event(), threading.Event()
    real_run = ss.subprocess.run

    def slow(argv, *a, **k):
        if IMG in argv:
            started.set()
            gate.wait(5)
        return real_run(argv, *a, **k)
    monkeypatch.setattr(ss.subprocess, "run", slow)
    r1 = client.post(f"{BASE}/skullstrip-file", json={"source_path": SRC}).json()
    assert started.wait(5)
    r2 = client.post(f"{BASE}/skullstrip-file", json={"source_path": SRC}).json()
    assert r2["id"] == r1["id"]
    r3 = client.post(f"{BASE}/skullstrip-file", json={"source_path": SRC, "no_csf": True}).json()
    assert r3["id"] != r1["id"]  # different options are a different job
    gate.set()
    assert _wait(client, r1["id"])["status"] == "done"
    assert len(fake_exec.find(IMG)) >= 1


def test_timeout_removes_container(client, ready, fake_exec, monkeypatch):
    real_run = ss.subprocess.run

    def run(argv, *a, **k):
        if IMG in argv:
            raise ss.subprocess.TimeoutExpired(argv, 1)
        return real_run(argv, *a, **k)
    monkeypatch.setattr(ss.subprocess, "run", run)
    fake_exec.script("rm -f", stdout="")
    r = client.post(f"{BASE}/skullstrip-file", json={"source_path": SRC})
    assert _wait(client, r.json()["id"])["error"] == "SynthStrip timed out"
    rm = fake_exec.find("rm -f")[0].cmd
    assert rm[:3] == ["docker", "rm", "-f"] and rm[3].startswith("meridian-synthstrip-")


def test_docker_found_only_in_docker_app_bin_proceeds(client, fake_subject, fake_exec, monkeypatch):
    """The route resolves docker like the dependency check (Docker.app's bin dir), not just PATH."""
    from app.services import dependency_install as dep
    cli = Path("/Applications/Docker.app/Contents/Resources/bin/docker")
    monkeypatch.setattr(dep.shutil, "which", lambda n: None)
    monkeypatch.setattr(dep, "resolve_installed_binary", lambda k: cli)
    probed = []
    monkeypatch.setattr("app.routes.skullstrip.docker_daemon_probe", lambda b=None: probed.append(b) or (True, ""))
    monkeypatch.setattr("app.routes.skullstrip.check_optional_dependency", lambda k: {"installed": True})
    src = fake_subject.root / SRC
    for p in ss.output_paths(fake_subject.root, src):
        p.parent.mkdir(parents=True, exist_ok=True)
        p.touch()
    r = client.post(f"{BASE}/skullstrip-file", json={"source_path": SRC})
    assert r.status_code == 200 and probed == [str(cli)]


def test_only_one_container_runs_at_a_time(data_root, monkeypatch):
    tmp_path = data_root / "subj-001"
    import threading
    running, peak, lock = [0], [0], threading.Lock()
    release = threading.Event()

    def fake_run(argv, *a, **k):
        with lock:
            running[0] += 1
            peak[0] = max(peak[0], running[0])
        release.wait(0.3)
        for i, flag in enumerate(argv):
            if flag in ("-o", "-m"):
                Path(argv[i + 1]).touch()
        with lock:
            running[0] -= 1
        return SimpleNamespace(returncode=0, stdout="", stderr="")
    monkeypatch.setattr(ss.subprocess, "run", fake_run)
    srcs = []
    for n in range(3):
        src = tmp_path / "anat" / f"t{n}.nii.gz"
        src.parent.mkdir(exist_ok=True)
        src.touch()
        srcs.append(src)
    jobs = [ss.start_job("s", tmp_path, src, docker="docker", no_csf=False, paediatric=False, border=1.0) for src in srcs]
    assert {j["status"] for j in jobs} <= {"queued", "running"}
    deadline = time.time() + 10
    while time.time() < deadline and not all((ss.get_job(j["id"]) or {}).get("status") == "done" for j in jobs):
        time.sleep(0.02)
    assert all(ss.get_job(j["id"])["status"] == "done" for j in jobs) and peak[0] == 1


def test_gpu_detection_without_cli(monkeypatch):
    monkeypatch.setattr(ss.shutil, "which", lambda n: None)
    assert _detect_gpu() is False


def test_gpu_job_uses_gpu_image_and_flags(client, ready, fake_exec, monkeypatch):
    monkeypatch.setattr(ss, "gpu_available", lambda: True)
    brain, mask = ss.output_paths(ready.root, ready.src)
    fake_exec.script(ss.GPU_IMAGE, creates=[brain, mask], stdout="GPU done")
    r = client.post(f"{BASE}/skullstrip-file", json={"source_path": SRC})
    job = _wait(client, r.json()["id"])
    assert job["status"] == "done"
    argv = fake_exec.find(ss.GPU_IMAGE)[-1].cmd
    assert argv[argv.index("--gpus") + 1] == "all"
    assert "--gpu" in argv and IMG not in argv
    assert "-u" in argv and "--mount" in argv
    assert any(ss.GPU_IMAGE in line for line in job["log"])


def test_gpu_argv_preserves_paediatric_options():
    model = "/tools/synthstrip/synthstrip.infant.1.pt"
    argv = _argv(use_gpu=True, paediatric=True, no_csf=True, model=model,
                 model_mount=Path("/tools/synthstrip"), border=3)
    assert argv == (HEAD[:7] + ["--gpus", "all"] + HEAD[7:] +
                    ["--mount", "type=bind,source=/tools/synthstrip,target=/tools/synthstrip,readonly",
                     ss.GPU_IMAGE] + TAIL + ["--gpu", "--model", model, "-b", "3"])


@pytest.mark.parametrize("options, expected", [
    ('["name=seccomp,profile=builtin"]', (1000, 1001)),
    ('["name=seccomp,profile=builtin", "name=rootless"]', (0, 0)),
    ('[]', (1000, 1001)),
])
def test_container_user_mapping(monkeypatch, options, expected):
    monkeypatch.setattr(ss.os, "getuid", lambda: 1000)
    monkeypatch.setattr(ss.os, "getgid", lambda: 1001)
    def run(argv, **kwargs):
        assert argv == ["docker", "info", "--format", "{{json .SecurityOptions}}"]
        return SimpleNamespace(returncode=0, stdout=options)
    monkeypatch.setattr(ss.subprocess, "run", run)
    assert _container_user("docker") == expected


@pytest.mark.parametrize("stdout, code", [("bad JSON", 0), ("null", 0), ("[]", 1)])
def test_container_user_probe_failure(monkeypatch, stdout, code):
    monkeypatch.setattr(ss.subprocess, "run", lambda *a, **k: SimpleNamespace(returncode=code, stdout=stdout))
    with pytest.raises(ss.SynthStripError, match="user mapping"):
        _container_user("docker")


def test_access_probes_preserve_existing_outputs(tmp_path, monkeypatch):
    import subprocess
    import sys
    src, brain, mask = [tmp_path / n for n in ("input.nii", "brain.nii", "mask.nii")]
    for p in (src, brain, mask):
        p.write_bytes(b"original")
    entries = set(tmp_path.iterdir())
    ss.check_output_access(brain, mask)
    real_run = subprocess.run
    def run(argv, **kwargs):
        assert argv[argv.index("--entrypoint") + 1] == "/usr/bin/env"
        assert argv[argv.index("-u") + 1] == "0:0"
        return real_run([sys.executable] + argv[argv.index("-c"):], **kwargs)
    monkeypatch.setattr(ss.subprocess, "run", run)
    argv = ss.build_argv("docker", src, brain, mask, uid=0, gid=0)
    _check_container_access(argv, src, brain, mask)
    assert all(p.read_bytes() == b"original" for p in (src, brain, mask))
    assert set(tmp_path.iterdir()) == entries


def test_container_access_failure_skips_model(client, ready, fake_exec, monkeypatch):
    def fail(*args):
        raise ss.SynthStripError("Docker cannot access the skull-strip input or output files")
    monkeypatch.setattr(ss, "check_container_access", fail)
    r = client.post(f"{BASE}/skullstrip-file", json={"source_path": SRC})
    job = _wait(client, r.json()["id"])
    assert job["status"] == "error" and "cannot access" in job["error"]
    assert not fake_exec.find(IMG)


def test_outputs_without_matching_sidecar_are_rerun(client, ready, fake_exec):
    now = time.time() + 100
    for p in ss.output_paths(ready.root, ready.src):
        p.parent.mkdir(parents=True, exist_ok=True)
        p.touch()
        os.utime(p, (now, now))
    r = client.post(f"{BASE}/skullstrip-file", json={"source_path": SRC})
    assert _wait(client, r.json()["id"])["status"] == "done"
    assert len(fake_exec.find(IMG)) == 1
    sidecar = ss.sidecar_dir(ready.root, ready.src)
    assert ss.read_params_hash(sidecar) == ss.params_hash(False, False, 1.0)
