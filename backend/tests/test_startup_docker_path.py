import os

from fastapi.testclient import TestClient

from app import main
from app.services import dependency_install as di


def test_startup_puts_docker_app_cli_on_path(monkeypatch, tmp_path):
    bin_dir = tmp_path / "Docker.app" / "bin"
    bin_dir.mkdir(parents=True)
    monkeypatch.setattr(di, "DOCKER_APP_BIN", bin_dir)
    monkeypatch.setattr(di.shutil, "which", lambda name, *a, **k: None)
    monkeypatch.setenv("PATH", "/usr/bin")
    with TestClient(main.app):
        pass
    assert os.environ["PATH"].split(os.pathsep)[0] == str(bin_dir)
