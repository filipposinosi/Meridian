"""Uninstalling a dependency removes only Meridian-managed artefacts."""
from __future__ import annotations

from types import SimpleNamespace

import pytest

from app import core
from app.paths import AppPaths
from app.services import dependency_install as di
from app.services import dependency_uninstall as du
from app.services.tool_paths import ToolPaths


@pytest.fixture(autouse=True)
def isolated(tmp_path, monkeypatch):
    paths = ToolPaths(AppPaths(tmp_path / "res", tmp_path / "state", tmp_path / "data", packaged=True))
    for module in (du, di, core):
        monkeypatch.setattr(module, "TOOL_PATHS", paths)
    with di.DEP_INSTALL_LOCK:
        di.DEP_INSTALL_STATUS.clear()
    monkeypatch.setattr(core, "RUNS", {})
    yield paths
    with di.DEP_INSTALL_LOCK:
        di.DEP_INSTALL_STATUS.clear()


def _mk(path):
    path.mkdir(parents=True)
    (path / "f.txt").write_text("x")
    return path


def test_venv_removed_and_uninstallable_flag(isolated):
    env = _mk(isolated.environment_destination("scilpy"))
    assert du.is_uninstallable("scilpy", True)
    out = du.uninstall_dependency("scilpy")
    assert not env.exists() and isolated.managed_environments_root.exists()
    assert out["removed"] == [str(env)]
    assert not du.is_uninstallable("scilpy", True)


def test_git_dep_removes_clone_env_and_config_key(isolated):
    clone = _mk(isolated.tool_destination("neurolit"))
    env = _mk(isolated.environment_destination("lit"))
    isolated.save_tool_config({"LIT": str(clone), "other": 1})
    docker_calls = []
    monkey = pytest.MonkeyPatch()
    monkey.setattr(du, "docker_cli", lambda: "/bin/docker")
    monkey.setattr(du.subprocess, "run", lambda argv, **k: docker_calls.append(argv) or SimpleNamespace(returncode=1, stderr="Error: No such image: x"))
    try:
        du.uninstall_dependency("lit")
    finally:
        monkey.undo()
    assert not clone.exists() and not env.exists()
    assert isolated.read_tool_config() == {"other": 1}
    assert docker_calls == [["/bin/docker", "image", "rm", "deepmi/lit:0.5.0"]]


def test_shared_ml_env_kept_while_other_installed(isolated):
    _mk(isolated.tool_destination("SynthSeg"))
    _mk(isolated.tool_destination("SynthSR"))
    ml = _mk(isolated.environment_destination("ml"))
    du.uninstall_dependency("synthseg")
    assert ml.exists()
    du.uninstall_dependency("synthsr")
    assert not ml.exists()


def test_docker_image_rm_argv(isolated, monkeypatch):
    calls = []
    monkeypatch.setattr(du, "docker_cli", lambda: "/bin/docker")
    monkeypatch.setattr(du.subprocess, "run", lambda argv, **k: calls.append((argv, k.get("shell"))) or SimpleNamespace(returncode=0, stderr=""))
    assert du.is_uninstallable("synthstrip", True) and not du.is_uninstallable("synthstrip", False)
    du.uninstall_dependency("synthstrip")
    assert calls == [(["/bin/docker", "image", "rm", image], False) for image in
                     ("freesurfer/synthstrip:1.8-gpu", "freesurfer/synthstrip:1.8")]


def test_docker_image_failure_reported(isolated, monkeypatch):
    monkeypatch.setattr(du, "docker_cli", lambda: "/bin/docker")
    monkeypatch.setattr(du.subprocess, "run", lambda argv, **k: SimpleNamespace(returncode=1, stderr="Error: image in use"))
    with pytest.raises(du.UninstallError, match="in use"):
        du.uninstall_dependency("synthstrip")


def test_refusals(isolated):
    with pytest.raises(KeyError):
        du.uninstall_dependency("nope")
    with pytest.raises(du.UninstallError, match="Docker Desktop"):
        du.uninstall_dependency("docker")
    with pytest.raises(du.UninstallError, match="not installed by Meridian"):
        du.uninstall_dependency("mrtrix3")  # host install, no managed venv
    _mk(isolated.environment_destination("scilpy"))
    di.DEP_INSTALL_STATUS["scilpy"] = {"status": "installing"}
    with pytest.raises(du.UninstallError, match="being installed"):
        du.uninstall_dependency("scilpy")
    di.DEP_INSTALL_STATUS.clear()
    core.RUNS["r1"] = {"status": "running"}
    with pytest.raises(du.UninstallError, match="run is active"):
        du.uninstall_dependency("scilpy")
    assert isolated.environment_destination("scilpy").exists()


def test_path_outside_roots_refused(isolated, tmp_path):
    outside = _mk(tmp_path / "elsewhere")
    with pytest.raises(du.UninstallError, match="outside"):
        du._remove_path(outside)
    with pytest.raises(du.UninstallError, match="outside"):
        du._remove_path(isolated.managed_tools_root)
    assert outside.exists()


def test_symlink_unlinked_not_followed(isolated, tmp_path):
    target = _mk(tmp_path / "real")
    isolated.managed_environments_root.mkdir(parents=True)
    link = isolated.environment_destination("scilpy")
    link.symlink_to(target, target_is_directory=True)
    du.uninstall_dependency("scilpy")
    assert not link.is_symlink() and (target / "f.txt").exists()


def test_route(isolated):
    from fastapi.testclient import TestClient
    from app.main import app
    client = TestClient(app, base_url="http://127.0.0.1", raise_server_exceptions=False)
    assert client.post("/api/dependencies/nope/uninstall").status_code == 404
    assert client.post("/api/dependencies/docker/uninstall").status_code == 400
    env = _mk(isolated.environment_destination("scilpy"))
    assert client.post("/api/dependencies/scilpy/uninstall").json()["status"] == "uninstalled"
    assert not env.exists()
