from __future__ import annotations

import io
import threading
import time
from types import SimpleNamespace

import pytest

from app.paths import AppPaths
from app import core
from app.services import dependency_install as installer
from app.services.tool_paths import ToolPaths


@pytest.fixture(autouse=True)
def isolated_install_status():
    with installer.DEP_INSTALL_LOCK:
        installer.DEP_INSTALL_STATUS.clear()
    yield
    with installer.DEP_INSTALL_LOCK:
        installer.DEP_INSTALL_STATUS.clear()


def test_stream_command_preserves_paths_with_spaces_and_apostrophes(monkeypatch, tmp_path):
    captured = {}

    class Process:
        stdout = io.StringIO("")
        stderr = io.StringIO("")
        returncode = 0

        def wait(self, timeout=None):
            return 0

    def fake_popen(argv, **kwargs):
        captured["argv"] = argv
        captured["kwargs"] = kwargs
        return Process()

    monkeypatch.setattr(installer.subprocess, "Popen", fake_popen)
    installer.DEP_INSTALL_STATUS["tool"] = {"progress": 0, "logs": []}
    awkward = tmp_path / "Patient's tools" / "environment"

    assert installer._stream_command("tool", ["uv", "venv", str(awkward)]) == 0
    assert captured["argv"] == ["uv", "venv", str(awkward)]
    assert captured["kwargs"]["shell"] is False


def test_pip_install_targets_managed_environment_and_parses_specs(monkeypatch, tmp_path):
    resources = tmp_path / "source checkout"
    state = tmp_path / "managed state"
    legacy = resources / ".virtualenvs" / "tractseg"
    legacy.mkdir(parents=True)
    marker = legacy / "keep.txt"
    marker.write_text("legacy")
    paths = ToolPaths(AppPaths(resources, state, tmp_path / "data", packaged=False))
    monkeypatch.setattr(installer, "TOOL_PATHS", paths)
    monkeypatch.setattr(installer, "uv_binary", lambda: "/opt/bin/uv")
    commands = []

    def fake_stream(dep_key, argv, **kwargs):
        command = [str(part) for part in argv]
        commands.append(command)
        if command[1] == "venv":
            python = paths.environment_destination("tractseg") / "bin" / "python"
            python.parent.mkdir(parents=True)
            python.touch()
        return 0

    monkeypatch.setattr(installer, "_stream_command", fake_stream)
    dep = {
        "name": "TractSeg",
        "python_version": "3.10",
        "install_command": "uv pip install TractSeg torch 'numpy<2'",
    }

    assert installer._install_pip("tractseg", dep)
    destination = paths.environment_destination("tractseg")
    assert commands[0][-1] == str(destination)
    assert commands[1] == [
        "/opt/bin/uv", "pip", "install", "--python",
        str(destination / "bin" / "python"), "TractSeg", "torch", "numpy<2",
    ]
    assert marker.read_text() == "legacy"


def test_frozen_backend_reports_missing_uv_and_real_interpreter(monkeypatch, tmp_path):
    paths = ToolPaths(AppPaths(tmp_path / "resources", tmp_path / "state", tmp_path / "data", packaged=True))
    monkeypatch.setattr(installer, "TOOL_PATHS", paths)
    monkeypatch.setattr(installer.shutil, "which", lambda _name: None)
    monkeypatch.setattr(installer.sys, "frozen", True, raising=False)
    monkeypatch.setattr(installer.sys, "executable", "/Applications/Meridian/Meridian")
    installer.DEP_INSTALL_STATUS["tractseg"] = {
        "status": "installing", "progress": 0, "error_msg": None, "logs": [],
    }

    assert installer._ensure_environment("tractseg", "tractseg", "3.10", None) is None
    status = installer.DEP_INSTALL_STATUS["tractseg"]
    assert status["status"] == "error"
    assert "uv is unavailable" in status["error_msg"]
    assert not paths.environment_destination("tractseg").exists()


def test_dependency_check_reuses_legacy_env_without_requiring_pip(monkeypatch, tmp_path):
    resources = tmp_path / "source"
    python = resources / ".virtualenvs" / "tractseg" / "bin" / "python"
    python.parent.mkdir(parents=True)
    python.touch()
    paths = ToolPaths(AppPaths(resources, tmp_path / "state", tmp_path / "data", packaged=False))
    captured = {}

    def fake_run(argv, **kwargs):
        captured["argv"] = argv
        return SimpleNamespace(returncode=0, stdout="Version: 2.7.0\n", stderr="")

    monkeypatch.setattr(core, "TOOL_PATHS", paths)
    monkeypatch.setattr(installer, "uv_binary", lambda: None)
    monkeypatch.setattr(core.subprocess, "run", fake_run)

    result = core.check_optional_dependency("tractseg")
    assert result == {"installed": True, "version": "2.7.0", "error": None}
    assert captured["argv"][0] == str(python)
    assert captured["argv"][1] == "-c"
    assert "pip" not in captured["argv"]


def test_shared_environment_installs_are_serialized(monkeypatch, tmp_path):
    """synthseg and synthsr share the "ml" environment; concurrent installs must not
    run _pip_install against it at the same time (they would corrupt the venv)."""
    resources = tmp_path / "resources"
    paths = ToolPaths(AppPaths(resources, tmp_path / "state", tmp_path / "data", packaged=False))
    monkeypatch.setattr(installer, "TOOL_PATHS", paths)
    monkeypatch.setattr(installer.shutil, "which", lambda _name: None)
    monkeypatch.setattr(installer, "_stream_command", lambda dep_key, argv, **kwargs: 0)
    monkeypatch.setattr(installer, "_install_synthseg_models", lambda dep_key, target: True)
    monkeypatch.setattr(installer, "git_problem", lambda: None)
    monkeypatch.setattr(
        installer,
        "_ensure_environment",
        lambda dep_key, name, version, uv: paths.environment_destination(name),
    )

    # Pre-create managed checkouts with a requirements.txt so _install_git reaches
    # _pip_install for both dep_keys, both of which map to the shared "ml" env.
    for repo_name in ("synthseg", "synthsr"):
        target = paths.tool_destination(repo_name)
        target.mkdir(parents=True, exist_ok=True)
        (target / "requirements.txt").write_text("numpy\n")

    guard = threading.Lock()
    active: dict[str, bool] = {}
    overlap_count = 0

    def fake_pip_install(dep_key, environment, specs, uv, **kwargs):
        nonlocal overlap_count
        env_name = str(environment)
        with guard:
            if active.get(env_name):
                overlap_count += 1
            active[env_name] = True
        time.sleep(0.05)
        with guard:
            active[env_name] = False
        return 0

    monkeypatch.setattr(installer, "_pip_install", fake_pip_install)

    deps = {
        "synthseg": {"name": "SynthSeg", "git_url": "https://example.com/repo/synthseg.git"},
        "synthsr": {"name": "SynthSR", "git_url": "https://example.com/repo/synthsr.git"},
    }
    results: dict[str, bool] = {}

    def run(dep_key: str) -> None:
        results[dep_key] = installer._install_git(dep_key, deps[dep_key])

    threads = [threading.Thread(target=run, args=(key,)) for key in deps]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    assert overlap_count == 0
    assert results == {"synthseg": True, "synthsr": True}


def test_docker_dmg_url_by_arch():
    assert installer.docker_dmg_url("arm64").endswith("/arm64/Docker.dmg")
    assert installer.docker_dmg_url("x86_64").endswith("/amd64/Docker.dmg")
    with pytest.raises(installer.UnsupportedPlatform):
        installer.docker_dmg_url("ppc")


def test_freesurfer_asset_selection():
    # macOS arm64 should select arm64 pkg
    assert "darwin_arm64-8.2.0.pkg" in installer.freesurfer_asset("darwin", "arm64")
    # macOS x86_64 should select x86_64 pkg
    assert "darwin_x86_64-8.2.0.pkg" in installer.freesurfer_asset("darwin", "x86_64")
    # Ubuntu 22.04 should select ubuntu22 deb
    assert "ubuntu22" in installer.freesurfer_asset("linux", "x86_64", True, "22.04")
    # Ubuntu 24.04 should select ubuntu24 deb
    assert "ubuntu24" in installer.freesurfer_asset("linux", "x86_64", True, "24.04")
    # Ubuntu 20.04 is unsupported
    with pytest.raises(installer.UnsupportedPlatform):
        installer.freesurfer_asset("linux", "x86_64", True, "20.04")
    # Non-Ubuntu/Debian should error
    with pytest.raises(installer.UnsupportedPlatform):
        installer.freesurfer_asset("linux", "x86_64", False)
    # aarch64 not supported on Linux
    with pytest.raises(installer.UnsupportedPlatform):
        installer.freesurfer_asset("linux", "aarch64")
    # Windows not supported
    with pytest.raises(installer.UnsupportedPlatform):
        installer.freesurfer_asset("windows", "x86_64")


def test_linux_distro_detection():
    assert installer.linux_is_debian_like('ID=linuxmint\nID_LIKE="ubuntu debian"')
    assert not installer.linux_is_debian_like('ID="rocky"\nID_LIKE="rhel centos fedora"')


def test_applescript_argv_escapes_quotes():
    argv = installer.applescript_admin_argv('installer -pkg \'/tmp/a "b".pkg\' -target /')
    assert argv[0] == "osascript"
    assert '\\"b\\"' in argv[2] and argv[2].endswith("with administrator privileges")


def test_installer_deps_registry():
    for key in ("docker", "freesurfer"):
        assert core.OPTIONAL_DEPENDENCIES[key]["install_type"] == "installer"
    assert all(d.get("size_estimate") for d in core.OPTIONAL_DEPENDENCIES.values())


def test_parse_team_identifier():
    out = "Identifier=com.docker.docker\nTeamIdentifier=9BNGXNYG3Q\nSealed Resources=none\n"
    assert installer.parse_team_identifier(out) == installer.DOCKER_TEAM_ID
    assert installer.parse_team_identifier("Identifier=x\n") is None


def test_docker_ubuntu_params_validation():
    ok = 'ID=ubuntu\nVERSION_ID="24.04"\nVERSION_CODENAME=noble\n'
    assert installer.docker_ubuntu_params(ok, "amd64\n") == ("noble", "amd64")
    for bad in ['ID=debian\nVERSION_ID="12"\nVERSION_CODENAME=bookworm\n',
                'ID=ubuntu\nVERSION_ID="20.04"\nVERSION_CODENAME=focal\n',
                'ID=ubuntu\nVERSION_ID="24.04"\nVERSION_CODENAME=noble; rm -rf /\n',
                'ID=linuxmint\nVERSION_ID="22"\nVERSION_CODENAME=wilma\n']:
        with pytest.raises(installer.UnsupportedPlatform):
            installer.docker_ubuntu_params(bad, "amd64")
    with pytest.raises(installer.UnsupportedPlatform):
        installer.docker_ubuntu_params(ok, "amd64; id")


def test_docker_ubuntu_install_script_content():
    script = installer.docker_ubuntu_install_script("jammy", "arm64")
    assert installer.DOCKER_GPG_FINGERPRINT in script
    assert "Suites: jammy" in script and "Architectures: arm64" in script
    assert "Signed-By: /etc/apt/keyrings/docker.asc" in script
    assert "docker-compose-plugin" in script and "get.docker.com" not in script
    assert script.index("fingerprint mismatch") < script.index("install -m 0644")
    with pytest.raises(ValueError):
        installer.docker_ubuntu_install_script("noble; id", "amd64")


def test_uv_python_request_pins_native_arch_on_apple_silicon():
    from app.services.dependency_install import uv_python_request

    assert uv_python_request("3.11", "Darwin", "arm64") == "cpython-3.11-macos-aarch64-none"
    assert uv_python_request("3.11", "Darwin", "x86_64") == "3.11"
    assert uv_python_request("3.11", "Linux", "aarch64") == "3.11"
    assert uv_python_request(None, "Darwin", "arm64") is None


def test_host_machine_detects_apple_silicon_under_rosetta(monkeypatch):
    from types import SimpleNamespace

    from app.services import dependency_install as di

    monkeypatch.setattr(di.platform, "system", lambda: "Darwin")
    monkeypatch.setattr(di.platform, "machine", lambda: "x86_64")
    monkeypatch.setattr(di.subprocess, "run", lambda *a, **k: SimpleNamespace(returncode=0, stdout="1\n"))
    assert di._host_machine() == "arm64"
    assert di.uv_python_request("3.11") == "cpython-3.11-macos-aarch64-none"
    monkeypatch.setattr(di.subprocess, "run", lambda *a, **k: SimpleNamespace(returncode=1, stdout=""))
    assert di._host_machine() == "x86_64"
    assert di.uv_python_request("3.11") == "3.11"
