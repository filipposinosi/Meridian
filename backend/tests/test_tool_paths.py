from pathlib import Path

import pytest

from app.paths import AppPaths
from app.services.tool_paths import InvalidToolName, ToolPaths


def make_paths(tmp_path: Path, *, packaged: bool = False) -> AppPaths:
    return AppPaths(tmp_path / "resources", tmp_path / "state", tmp_path / "library", packaged=packaged)


def test_managed_tool_and_environment_take_precedence(tmp_path):
    paths = make_paths(tmp_path)
    tools = ToolPaths(paths)
    managed_tool = tools.tool_destination("SynthSeg")
    legacy_tool = paths.resources / "tools" / "SynthSeg"
    managed_environment = tools.environment_destination("ml")
    legacy_environment = paths.resources / ".virtualenvs" / "ml"
    for location in (managed_tool, legacy_tool, managed_environment, legacy_environment):
        location.mkdir(parents=True)
    (managed_environment / ".meridian-install-complete").touch()

    assert tools.installed_tool("SynthSeg") == managed_tool
    assert tools.installed_environment("ml") == managed_environment


def test_source_checkout_can_discover_legacy_locations(tmp_path):
    paths = make_paths(tmp_path)
    tools = ToolPaths(paths)
    legacy_tool = paths.resources / "tools" / "neurolit"
    legacy_environment = paths.resources / ".virtualenvs" / "tractseg"
    legacy_tool.mkdir(parents=True)
    legacy_environment.mkdir(parents=True)

    assert tools.installed_tool("neurolit") == legacy_tool
    assert tools.installed_environment("tractseg") == legacy_environment


def test_source_checkout_can_discover_legacy_tool_local_environment(tmp_path):
    paths = make_paths(tmp_path)
    tools = ToolPaths(paths)
    legacy_environment = paths.resources / "tools" / "hd-bet" / ".venv"
    legacy_environment.mkdir(parents=True)

    assert tools.installed_environment("hd-bet") == legacy_environment


def test_packaged_app_never_discovers_legacy_locations(tmp_path):
    paths = make_paths(tmp_path, packaged=True)
    tools = ToolPaths(paths)
    (paths.resources / "tools" / "neurolit").mkdir(parents=True)
    (paths.resources / ".virtualenvs" / "tractseg").mkdir(parents=True)
    (paths.resources / "tools" / "hd-bet" / ".venv").mkdir(parents=True)

    assert tools.installed_tool("neurolit") is None
    assert tools.installed_environment("tractseg") is None
    assert tools.installed_environment("hd-bet") is None


def test_destinations_are_managed_and_resolution_is_read_only(tmp_path):
    tools = ToolPaths(make_paths(tmp_path))

    assert tools.tool_destination("SynthSeg") == tmp_path / "state" / "tools" / "SynthSeg"
    assert tools.environment_destination("ml") == tmp_path / "state" / ".virtualenvs" / "ml"
    assert not (tmp_path / "state").exists()


@pytest.mark.parametrize("name", ["", ".", "..", "../escape", "nested/tool", "/absolute", "bad name"])
def test_tool_and_environment_names_reject_traversal(tmp_path, name):
    tools = ToolPaths(make_paths(tmp_path))

    with pytest.raises(InvalidToolName):
        tools.tool_destination(name)
    with pytest.raises(InvalidToolName):
        tools.environment_destination(name)


def test_source_config_is_read_without_mutating_it(tmp_path):
    paths = make_paths(tmp_path)
    tools = ToolPaths(paths)
    legacy_config = paths.resources / "config" / "config.json"
    legacy_config.parent.mkdir(parents=True)
    legacy_config.write_text('{"LIT": "/legacy/neurolit", "keep": {"value": 1}}')

    assert tools.tool_config_source() == legacy_config
    assert tools.read_tool_config()["LIT"] == "/legacy/neurolit"
    assert not tools.user_tool_config_path.exists()

    saved = tools.save_tool_config({"LIT": "/managed/neurolit", "keep": {"next": 2}})
    assert saved == {"LIT": "/managed/neurolit", "keep": {"value": 1, "next": 2}}
    assert legacy_config.read_text() == '{"LIT": "/legacy/neurolit", "keep": {"value": 1}}'
    assert tools.user_tool_config_path.exists()


def test_packaged_config_does_not_fall_back_to_resources(tmp_path):
    paths = make_paths(tmp_path, packaged=True)
    tools = ToolPaths(paths)
    legacy_config = paths.resources / "config" / "config.json"
    legacy_config.parent.mkdir(parents=True)
    legacy_config.write_text('{"LIT": "/legacy/neurolit"}')

    assert tools.tool_config_source() is None
    assert tools.read_tool_config() == {}


# ---- install completion marker -------------------------------------------------------------------

from app.services.tool_paths import ENV_COMPLETE_MARKER, ENV_IN_PROGRESS_MARKER, ENV_PROBES  # noqa: E402


def _venv(tools, name, *, marker=False):
    env = tools.environment_destination(name)
    (env / "bin").mkdir(parents=True)
    (env / "bin" / "python").touch()
    if marker:
        (env / ENV_COMPLETE_MARKER).touch()
    return env


def test_markerless_venv_with_passing_probe_is_adopted(tmp_path, monkeypatch):
    tools = ToolPaths(make_paths(tmp_path))
    env = _venv(tools, "tractseg")
    probed = []
    monkeypatch.setattr(ToolPaths, "_probe_environment", lambda self, e, n: probed.append(n) or True)
    assert tools.installed_environment("tractseg") == env
    assert (env / ENV_COMPLETE_MARKER).exists()
    assert tools.installed_environment("tractseg") == env
    assert probed == ["tractseg"]  # probed once, then the marker is trusted


def test_markerless_venv_with_failing_probe_is_not_installed_and_is_deleted(tmp_path, monkeypatch):
    tools = ToolPaths(make_paths(tmp_path))
    env = _venv(tools, "tractseg")
    monkeypatch.setattr(ToolPaths, "_probe_environment", lambda self, e, n: False)
    assert tools.installed_environment("tractseg") is None
    assert not (env / ENV_COMPLETE_MARKER).exists()
    assert tools.reset_incomplete_environment("tractseg") is True
    assert not env.exists()
    assert tools.reset_incomplete_environment("tractseg") is False


def test_marked_venv_is_kept_without_probing(tmp_path, monkeypatch):
    tools = ToolPaths(make_paths(tmp_path))
    env = _venv(tools, "scilpy", marker=True)
    monkeypatch.setattr(ToolPaths, "_probe_environment", lambda *a: pytest.fail("must not probe"))
    assert tools.reset_incomplete_environment("scilpy") is False
    assert env.exists()


def test_probe_uses_the_import_for_the_environment(tmp_path, monkeypatch):
    import subprocess

    tools = ToolPaths(make_paths(tmp_path))
    env = _venv(tools, "scilpy")
    seen = []
    monkeypatch.setattr(subprocess, "run", lambda argv, **k: seen.append(argv) or subprocess.CompletedProcess(argv, 0))
    assert tools._probe_environment(env, "scilpy") is True
    assert seen == [[str(env / "bin" / "python"), "-c", "import scilpy"]]
    (env / "bin" / "python").unlink()
    assert tools._probe_environment(env, "scilpy") is False


def test_discard_refuses_paths_outside_managed_root(tmp_path):
    tools = ToolPaths(make_paths(tmp_path))
    outside = tmp_path / "elsewhere"
    outside.mkdir()
    for bad in (outside, tools.managed_environments_root, tools.managed_environments_root / ".." / "elsewhere", tmp_path):
        with pytest.raises(ValueError):
            tools.discard_environment(bad)
    assert outside.exists()
    link = tools.managed_environments_root / "evil"
    link.parent.mkdir(parents=True)
    link.symlink_to(outside)
    with pytest.raises(ValueError):
        tools.discard_environment(link)
    assert outside.exists()


def test_interrupted_install_leaves_no_marker_and_is_not_installed(tmp_path, monkeypatch):
    import subprocess

    from app.modules import exec_utils

    tools = ToolPaths(make_paths(tmp_path))
    monkeypatch.setattr(exec_utils, "TOOL_PATHS", tools)
    monkeypatch.setattr(ToolPaths, "_probe_environment", lambda self, e, n: False)

    def run(argv, **k):
        if argv[:2] == ["uv", "venv"]:
            (tools.environment_destination("tractseg") / "bin").mkdir(parents=True)
            (tools.environment_destination("tractseg") / "bin" / "python").touch()
            return subprocess.CompletedProcess(argv, 0)
        raise subprocess.CalledProcessError(1, argv)  # pip install interrupted/failed

    monkeypatch.setattr(subprocess, "run", run)
    with pytest.raises(subprocess.CalledProcessError):
        exec_utils.ensure_uv_venv("tractseg", packages=["tractseg"])
    assert not (tools.environment_destination("tractseg") / ENV_COMPLETE_MARKER).exists()
    assert tools.installed_environment("tractseg") is None


def test_only_verified_environments_have_strict_probes():
    assert set(ENV_PROBES) == {"scilpy"}


def test_unverifiable_env_is_adopted_on_a_running_interpreter(tmp_path, monkeypatch):
    import subprocess

    tools = ToolPaths(make_paths(tmp_path))
    env = _venv(tools, "ml")
    seen = []
    monkeypatch.setattr(subprocess, "run", lambda argv, **k: seen.append(argv) or subprocess.CompletedProcess(argv, 0))
    assert tools.installed_environment("ml") == env
    assert seen == [[str(env / "bin" / "python"), "-c", "pass"]]
    assert (env / ENV_COMPLETE_MARKER).exists()


def test_failing_probe_is_cached_until_directory_changes(tmp_path, monkeypatch):
    import os

    tools = ToolPaths(make_paths(tmp_path))
    env = _venv(tools, "scilpy")
    calls = []
    monkeypatch.setattr(ToolPaths, "_probe_environment", lambda self, e, n: calls.append(n) or False)
    assert tools.installed_environment("scilpy") is None
    assert tools.installed_environment("scilpy") is None
    assert len(calls) == 1
    (env / "new-file").touch()
    os.utime(env, ns=(1, env.stat().st_mtime_ns + 10_000_000))  # guarantee a distinct mtime
    assert tools.installed_environment("scilpy") is None
    assert len(calls) == 2


def test_in_progress_venv_is_never_adopted(tmp_path, monkeypatch):
    tools = ToolPaths(make_paths(tmp_path))
    env = _venv(tools, "ml")
    monkeypatch.setattr(ToolPaths, "_probe_environment", lambda *a: pytest.fail("must not probe"))
    tools.begin_environment_install("ml")
    assert (env / ENV_IN_PROGRESS_MARKER).exists()
    assert tools.installed_environment("ml") is None
    tools.end_environment_install("ml")
    assert tools.installed_environment("ml") is None  # leftover sentinel: interrupted install
    assert tools.reset_incomplete_environment("ml") is True
    assert not env.exists()


def test_completing_install_removes_sentinel_and_marks(tmp_path):
    tools = ToolPaths(make_paths(tmp_path))
    env = _venv(tools, "ml")
    tools.begin_environment_install("ml")
    tools.mark_environment_complete("ml")
    tools.end_environment_install("ml")
    assert not (env / ENV_IN_PROGRESS_MARKER).exists()
    assert tools.installed_environment("ml") == env
