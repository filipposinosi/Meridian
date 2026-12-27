"""Tests for app.modules.exec_utils (command streaming, docker mounts, env resolution)."""
import subprocess
import sys
from pathlib import Path

import pytest

from app.modules import exec_utils
from app.modules.exec_utils import (
    CommandCancelled,
    docker_mount,
    ensure_uv_venv,
    resolve_python_environment,
    run_cmd,
    stream_command,
    update_progress,
)


@pytest.fixture
def logs():
    return []


@pytest.fixture(autouse=True)
def _clean_procs():
    import app.core as core

    yield
    core.ACTIVE_PROCS.pop("r1", None)


# ---------------------------------------------------------------- run_cmd

def test_run_cmd_logs_command_and_streams_lines(fake_exec, logs):
    fake_exec.script("mytool", stdout="one\ntwo\n")
    rc = run_cmd(["mytool", "--flag", Path("/x/y")], logs.append)
    assert rc == 0
    assert logs == ["$ mytool --flag /x/y", "one", "two"]
    assert fake_exec.assert_called("mytool").cmd == ["mytool", "--flag", "/x/y"]


def test_run_cmd_trims_long_lines(fake_exec, logs):
    fake_exec.script("mytool", stdout="a" * 50 + "\n")
    run_cmd(["mytool"], logs.append, trim=10)
    assert logs[1] == "a" * 10


def test_run_cmd_passes_cwd_and_env(fake_exec, logs, tmp_path):
    run_cmd(["mytool"], logs.append, cwd=tmp_path, env={"A": "1"})
    call = fake_exec.assert_called("mytool")
    assert call.cwd == str(tmp_path)
    assert call.env == {"A": "1"}


def test_run_cmd_nonzero_critical_raises(fake_exec, logs):
    fake_exec.script("badtool", returncode=3, stdout="boom\n")
    with pytest.raises(RuntimeError, match=r"Command failed \(3\): badtool --x"):
        run_cmd(["badtool", "--x"], logs.append)
    assert "boom" in logs


def test_run_cmd_nonzero_noncritical_returns_code(fake_exec, logs):
    fake_exec.script("badtool", returncode=7)
    assert run_cmd(["badtool"], logs.append, critical=False) == 7


def test_run_cmd_missing_binary_message(monkeypatch, logs):
    def boom(cmd, cwd, env):
        raise FileNotFoundError(cmd[0])

    monkeypatch.setattr(exec_utils, "_spawn_stream", boom)
    with pytest.raises(RuntimeError, match="was not found") as ei:
        run_cmd(["nosuchtool", "a"], logs.append)
    assert "nosuchtool" in str(ei.value)
    assert logs == ["$ nosuchtool a"]


def test_run_cmd_registers_process_with_run_id(fake_exec, logs):
    import app.core as core

    run_cmd(["mytool"], logs.append, ctx={"run_id": "r1"})
    assert len(core.ACTIVE_PROCS["r1"]) == 1


def test_run_cmd_no_registration_without_run_id(fake_exec, logs):
    import app.core as core

    before = {k: list(v) for k, v in core.ACTIVE_PROCS.items()}
    run_cmd(["mytool"], logs.append, ctx={})
    assert {k: list(v) for k, v in core.ACTIVE_PROCS.items()} == before


def _cancel_after_spawn():
    """is_run_cancelled stub: False for the pre-spawn check, True afterwards."""
    calls = []

    def cancelled(run_id):
        calls.append(run_id)
        return len(calls) > 1

    return cancelled


def test_cancelled_run_does_not_spawn(fake_exec, logs, monkeypatch):
    monkeypatch.setattr(exec_utils, "is_run_cancelled", lambda rid: True)
    with pytest.raises(RuntimeError, match="Cancelled"):
        run_cmd(["tool-a"], logs.append, ctx={"run_id": "r1"})
    with pytest.raises(CommandCancelled):
        stream_command(["tool-b"], logs.append, {"run_id": "r1"})
    assert fake_exec.calls == []
    assert not any(line.startswith("$ ") for line in logs)


def test_is_cancelled_error():
    assert exec_utils.is_cancelled_error(CommandCancelled("Cancelled"))
    assert exec_utils.is_cancelled_error(RuntimeError("Cancelled"))
    assert not exec_utils.is_cancelled_error(RuntimeError("Command failed (1): x"))
    assert not exec_utils.is_cancelled_error(ValueError("Cancelled"))


def test_read_error_kills_child_instead_of_hanging(fake_exec, logs, monkeypatch):
    fake_exec.script("badout", stdout="x\n")
    signalled = []
    orig = exec_utils._spawn_stream

    def spawn(cmd, cwd, env):
        p = orig(cmd, cwd, env)

        class Exploding:
            def __iter__(self):
                raise UnicodeDecodeError("utf-8", b"\xff", 0, 1, "bad")

        p.stdout = Exploding()
        return p

    monkeypatch.setattr(exec_utils, "_spawn_stream", spawn)
    monkeypatch.setattr(exec_utils, "_signal_group", lambda proc, kill=False: signalled.append(kill))
    with pytest.raises(UnicodeDecodeError):
        stream_command(["badout"], logs.append)
    assert signalled and signalled[0] is False


def test_spawn_decodes_with_replace_and_new_session(monkeypatch):
    seen = {}

    def fake_popen(args, **kw):
        seen.update(kw)
        return object()

    monkeypatch.setattr(exec_utils.subprocess, "Popen", fake_popen)
    exec_utils._spawn_stream(["x"], None, None)
    assert seen["errors"] == "replace"
    assert seen["start_new_session"] is True
    assert "preexec_fn" not in seen


def test_run_cmd_cancellation_after_first_line(fake_exec, logs, monkeypatch):
    fake_exec.script("slowtool", stdout="l1\nl2\nl3\n")
    seen = []

    def cancelled(run_id):
        seen.append(run_id)
        return len(seen) > 1  # not cancelled at spawn time, cancelled once output arrives

    monkeypatch.setattr(exec_utils, "is_run_cancelled", cancelled)
    with pytest.raises(RuntimeError, match="Cancelled") as ei:
        run_cmd(["slowtool"], logs.append, ctx={"run_id": "r1"})
    assert not isinstance(ei.value, CommandCancelled)  # translated by run_cmd
    assert seen == ["r1", "r1"]  # pre-spawn check, then stopped reading after first line
    assert logs == ["$ slowtool", "l1", "[INFO] Cancellation detected – terminating command"]


def test_run_cmd_custom_cancel_message(fake_exec, logs, monkeypatch):
    fake_exec.script("slowtool", stdout="l1\n")
    monkeypatch.setattr(exec_utils, "is_run_cancelled", lambda rid: True)
    with pytest.raises(RuntimeError, match="Cancelled"):
        run_cmd(["slowtool"], logs.append, ctx={"run_id": "r1"}, cancel_message="stop!")
    assert logs[-1] == "stop!"


def test_run_cmd_cancel_not_checked_without_run_id(fake_exec, logs, monkeypatch):
    fake_exec.script("slowtool", stdout="l1\n")
    monkeypatch.setattr(exec_utils, "is_run_cancelled", lambda rid: True)
    assert run_cmd(["slowtool"], logs.append, ctx={}) == 0


def test_stream_command_raises_commandcancelled(fake_exec, logs, monkeypatch):
    fake_exec.script("slowtool", stdout="l1\n")
    monkeypatch.setattr(exec_utils, "is_run_cancelled", lambda rid: True)
    with pytest.raises(CommandCancelled):
        stream_command(["slowtool"], logs.append, {"run_id": "r1"})


def test_stream_command_kill_failure_still_cancels(fake_exec, logs, monkeypatch):
    import os

    fake_exec.script("slowtool", stdout="l1\n")
    monkeypatch.setattr(exec_utils, "is_run_cancelled", _cancel_after_spawn())

    def bad_killpg(*a, **k):
        raise ProcessLookupError

    monkeypatch.setattr(os, "killpg", bad_killpg)
    with pytest.raises(CommandCancelled):
        stream_command(["slowtool"], logs.append, {"run_id": "r1"})


def test_stream_command_non_posix_terminates(fake_exec, logs, monkeypatch):
    terminated = []
    fake_exec.script("slowtool", stdout="l1\n")
    monkeypatch.setattr(exec_utils, "is_run_cancelled", _cancel_after_spawn())
    monkeypatch.setattr(exec_utils.os, "name", "nt")
    orig = exec_utils._spawn_stream

    def spawn(cmd, cwd, env):
        p = orig(cmd, cwd, env)
        p.terminate = lambda: terminated.append(True)
        return p

    monkeypatch.setattr(exec_utils, "_spawn_stream", spawn)
    with pytest.raises(CommandCancelled):
        stream_command(["slowtool"], logs.append, {"run_id": "r1"})
    assert terminated == [True]


# ---------------------------------------------------------------- docker_mount

def test_docker_mount_single_path(tmp_path):
    p = tmp_path / "a" / "file.nii.gz"
    assert docker_mount(p) == str(p.resolve())


def test_docker_mount_two_paths_common_ancestor(tmp_path):
    a = tmp_path / "subj" / "anat" / "t1.nii.gz"
    b = tmp_path / "subj" / "dwi" / "dwi.nii.gz"
    assert docker_mount(a, b) == str((tmp_path / "subj").resolve())


def test_docker_mount_value_error_falls_back_to_root(monkeypatch, tmp_path):
    def bad(paths):
        raise ValueError("mix")

    monkeypatch.setattr("os.path.commonpath", bad)
    assert docker_mount(tmp_path / "a", tmp_path / "b") == "/"


# ---------------------------------------------------------------- misc helpers

def test_update_progress_sets_value():
    got = []
    update_progress({"set_progress": got.append}, 42)
    assert got == [42]


@pytest.mark.parametrize("ctx", [None, {}, {"other": 1}])
def test_update_progress_tolerates_missing_ctx(ctx):
    update_progress(ctx, 10)  # must not raise


def test_default_logger_prefixes(capsys):
    exec_utils.default_logger("mod", "s1")("hello")
    assert capsys.readouterr().out == "[mod s1] hello\n"


# ---------------------------------------------------------------- resolve_python_environment

class _StubToolPaths:
    def __init__(self, root: Path, existing=None):
        self.root = root
        self.existing = existing

    def installed_environment(self, name):
        return self.existing

    def environment_destination(self, name):
        return self.root / name

    def reset_incomplete_environment(self, name):
        env = self.root / name
        if env.exists() and not (env / ".meridian-install-complete").exists():
            import shutil
            shutil.rmtree(env)
            return True
        return False

    def begin_environment_install(self, name):
        pass

    def end_environment_install(self, name):
        pass

    def mark_environment_complete(self, name):
        (self.root / name).mkdir(parents=True, exist_ok=True)
        (self.root / name / ".meridian-install-complete").write_text("ok")


@pytest.fixture
def stub_paths(monkeypatch, tmp_path):
    stub = _StubToolPaths(tmp_path / "envs")
    monkeypatch.setattr(exec_utils, "TOOL_PATHS", stub)
    return stub


def _make_env(root: Path) -> Path:
    py = root / "bin" / "python"
    py.parent.mkdir(parents=True)
    py.touch()
    return py


def test_resolve_uses_tools_venv_when_import_ok(fake_exec, stub_paths, tmp_path, logs):
    env = tmp_path / "envs" / "tv"
    py = _make_env(env)
    stub_paths.existing = env
    assert resolve_python_environment("tv", "scilpy", logs.append) == py
    assert fake_exec.assert_called("import scilpy").cmd[0] == str(py)


def test_resolve_tools_venv_fallback_when_import_fails(fake_exec, stub_paths, tmp_path, logs):
    env = tmp_path / "envs" / "tv"
    py = _make_env(env)
    stub_paths.existing = env
    fake_exec.script("import scilpy", returncode=1)
    assert resolve_python_environment("tv", "scilpy", logs.append) == py
    assert any("using tools venv as fallback" in line for line in logs)


def test_resolve_current_python(fake_exec, stub_paths, logs):
    assert resolve_python_environment("tv", "scilpy", logs.append) == Path(sys.executable)


def test_resolve_falls_back_to_path_python(fake_exec, stub_paths, logs):
    fake_exec.script(f"{sys.executable} -c import", returncode=1)
    result = resolve_python_environment("tv", "scilpy", logs.append)
    assert result == Path("/usr/bin/python3")


def test_resolve_tool_not_found_returns_none(fake_exec, stub_paths, logs):
    fake_exec.script("-c import", returncode=1)
    fake_exec.which_missing |= {"python3", "python"}
    assert resolve_python_environment("tv", "scilpy", logs.append) is None
    assert logs[-1] == "scilpy not found in any Python environment"


def test_resolve_not_found_when_path_pythons_fail(fake_exec, stub_paths, logs):
    fake_exec.script("-c import", returncode=1)
    assert resolve_python_environment("tv", "scilpy", logs.append) is None


def test_python_can_import_timeout(monkeypatch, logs):
    def run(*a, **k):
        raise subprocess.TimeoutExpired("x", 1)

    monkeypatch.setattr(subprocess, "run", run)
    assert exec_utils._python_can_import(Path("/p"), "pkg", logs.append, timeout=1) is False
    assert "timed out" in logs[0]


def test_python_can_import_exception(monkeypatch, logs):
    def run(*a, **k):
        raise OSError("nope")

    monkeypatch.setattr(subprocess, "run", run)
    assert exec_utils._python_can_import(Path("/p"), "pkg", logs.append) is False
    assert "nope" in logs[0]


def test_python_can_import_logs_stderr_on_failure(fake_exec, logs):
    assert exec_utils._python_can_import(Path("/p"), "pkg", logs.append) is True
    fake_exec.script("import pkg", returncode=1)
    assert exec_utils._python_can_import(Path("/p"), "pkg", logs.append) is False
    assert "Import check failed" in logs[0]


# ---------------------------------------------------------------- ensure_uv_venv

def test_ensure_uv_venv_existing_installed(fake_exec, stub_paths, tmp_path, logs):
    env = tmp_path / "envs" / "tv"
    _make_env(env)
    stub_paths.existing = env
    assert ensure_uv_venv("tv", log=logs.append) == env
    assert fake_exec.calls == []
    assert logs == ["tv environment already exists"]


def test_ensure_uv_venv_incomplete_dir_is_deleted_and_reinstalled(fake_exec, stub_paths, tmp_path, logs):
    venv = tmp_path / "envs" / "tv"
    (venv / "lib").mkdir(parents=True)
    (venv / "lib" / "half-installed").touch()
    assert ensure_uv_venv("tv", packages=["a"], log=logs.append) == venv
    assert not (venv / "lib" / "half-installed").exists()
    fake_exec.assert_called("uv venv")
    fake_exec.assert_called("uv pip install")
    assert (venv / ".meridian-install-complete").exists()
    assert any("incomplete" in line for line in logs)


def test_ensure_uv_venv_creates_with_uv_and_installs(fake_exec, stub_paths, tmp_path, logs):
    venv = tmp_path / "envs" / "tv"
    out = ensure_uv_venv("tv", python_version="3.10", packages=["a", "b"], log=logs.append,
                         env_vars={"FOO": "bar"})
    assert out == venv
    create = fake_exec.assert_called("uv venv")
    assert create.cmd == ["uv", "venv", str(venv), "--python", "3.10"]
    install = fake_exec.assert_called("uv pip install")
    assert install.cmd[-2:] == ["a", "b"]
    assert install.cmd[install.cmd.index("--python") + 1] == str(venv / "bin" / "python")
    assert install.env["FOO"] == "bar"
    assert logs[-1] == "tv environment created and configured"


def test_ensure_uv_venv_uv_missing_falls_back_to_venv_pip(monkeypatch, fake_exec, stub_paths,
                                                          tmp_path, logs):
    real_run = subprocess.run  # the fake_exec recorder

    def run(args, *a, **k):
        if args[0] == "uv":
            fake_exec._record(args)
            raise FileNotFoundError("uv")
        return real_run(args, *a, **k)

    monkeypatch.setattr(subprocess, "run", run)
    venv = tmp_path / "envs" / "tv"
    ensure_uv_venv("tv", packages=["pkg"], log=logs.append)
    fake_exec.assert_called(f"{sys.executable} -m venv {venv}")
    fake_exec.assert_called("pip install --upgrade pip")
    pkg = [c for c in fake_exec.calls if c.line.endswith("pip install pkg")]
    assert pkg and pkg[0].cmd[0] == str(venv / "bin" / "pip")
    fake_exec.assert_not_called("uv pip")
    assert "uv not available, falling back to standard venv" in logs


def test_ensure_uv_venv_uv_failure_falls_back(fake_exec, stub_paths, tmp_path, logs):
    fake_exec.script("uv venv", returncode=1)
    ensure_uv_venv("tv", log=logs.append)
    fake_exec.assert_called("-m venv")


def test_ensure_uv_venv_no_packages_skips_install(fake_exec, stub_paths):
    ensure_uv_venv("tv")
    fake_exec.assert_not_called("pip install")

