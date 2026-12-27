from __future__ import annotations

from app.paths import AppPaths
from app.services import dependency_install as installer
from app.services.tool_paths import ToolPaths


def _capture(monkeypatch, tmp_path, with_wheels, uv):
    state = tmp_path / "state"
    if with_wheels:
        (state / "offline" / "wheels").mkdir(parents=True)
    monkeypatch.setattr(installer, "TOOL_PATHS", ToolPaths(AppPaths(tmp_path / "res", state, tmp_path / "data", packaged=False)))
    seen = []
    monkeypatch.setattr(installer, "_stream_command", lambda key, argv, **kw: seen.append([str(a) for a in argv]) or 0)
    assert installer._pip_install("dep", tmp_path / "env", ["foo"], uv) == 0
    return seen[0], str(state / "offline" / "wheels")


def test_pip_install_adds_find_links_when_offline_wheels_exist(monkeypatch, tmp_path):
    argv, wheels = _capture(monkeypatch, tmp_path, True, None)
    assert argv[argv.index("--find-links") + 1] == wheels
    assert "--no-index" not in argv and argv[-1] == "foo"
    argv, wheels = _capture(monkeypatch, tmp_path / "u", True, "/bin/uv")
    assert ["--find-links", wheels] == argv[argv.index("--find-links"):argv.index("--find-links") + 2]


def test_pip_install_without_offline_wheels_is_unchanged(monkeypatch, tmp_path):
    argv, _ = _capture(monkeypatch, tmp_path, False, None)
    assert "--find-links" not in argv


def test_pip_install_lets_uv_match_torch_to_driver_on_linux(monkeypatch, tmp_path):
    monkeypatch.setattr(installer, "TOOL_PATHS", ToolPaths(AppPaths(tmp_path / "res", tmp_path / "s", tmp_path / "data", packaged=False)))
    envs = []
    monkeypatch.setattr(installer, "_stream_command", lambda key, argv, **kw: envs.append(kw.get("env")) or 0)
    monkeypatch.delenv("UV_TORCH_BACKEND", raising=False)
    monkeypatch.setattr(installer.platform, "system", lambda: "Linux")
    installer._pip_install("dep", tmp_path / "env", ["torch"], "/bin/uv")
    installer._pip_install("dep", tmp_path / "env", ["torch"], "/bin/uv", env={"UV_TORCH_BACKEND": "cu126"})
    assert envs[0]["UV_TORCH_BACKEND"] == "auto" and envs[1]["UV_TORCH_BACKEND"] == "cu126"
    monkeypatch.setattr(installer.platform, "system", lambda: "Darwin")
    installer._pip_install("dep", tmp_path / "env", ["torch"], "/bin/uv")
    assert envs[2] is None
