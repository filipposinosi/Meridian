from dataclasses import replace
import json

import pytest

from app.services.library import LibraryService
from app.services.persistence import StateFileError


def test_library_switch_waits_for_restart_and_preserves_data(isolated_app_state):
    paths = isolated_app_state
    service = LibraryService(paths)
    original = service.active_root
    (original / "keep.txt").write_text("subject data")
    target = original.parent / "New library 受试者"
    target.mkdir()
    (target / ".meridian").mkdir()
    (target / ".meridian/patients.json").write_text("existing metadata")
    status = service.stage(str(target))
    assert status["restart_required"] is True
    assert service.active_root == original
    assert LibraryService(paths).active_root == target
    assert (original / "keep.txt").read_text() == "subject data"
    assert (target / ".meridian/patients.json").read_text() == "existing metadata"
    assert set(p.name for p in target.iterdir()) == {".meridian"}


def test_reselect_active_library_cancels_pending_switch(isolated_app_state):
    service = LibraryService(isolated_app_state)
    target = service.active_root.parent / "other"
    target.mkdir()
    service.stage(str(target))
    status = service.stage(str(service.active_root))
    assert status["restart_required"] is False
    assert LibraryService(isolated_app_state).active_root == service.active_root


def test_restarted_library_is_used_by_subject_paths_and_patient_metadata(
    isolated_app_state, monkeypatch, client
):
    from app.core import SubjectPaths

    paths = isolated_app_state
    service = LibraryService(paths)
    original = service.active_root
    (original / "keep.txt").write_text("original data")
    target = original.parent / "restarted-library"
    target.mkdir()
    (target / "keep.txt").write_text("target data")
    service.stage(str(target))

    restarted = LibraryService(paths)
    monkeypatch.setattr("app.core.DATA_ROOT", restarted.active_root)
    subject_id = "new-subject"
    (target / subject_id / f"sub-{subject_id}").mkdir(parents=True)

    assert SubjectPaths(subject_id).main_folder == target / subject_id
    response = client.post(
        "/api/patients",
        json={
            "patient_id": "patient-new-library",
            "timepoints": [{"subject_id": subject_id, "date": "2026-01-01", "label": "baseline"}],
        },
    )
    assert response.status_code == 200
    assert json.loads(
        (target / ".meridian" / "patients" / "patient-new-library.json").read_text()
    )["patient_id"] == "patient-new-library"
    assert (target / "keep.txt").read_text() == "target data"
    assert (original / "keep.txt").read_text() == "original data"
    assert not (original / ".meridian" / "patients").exists()


def test_missing_selected_drive_never_falls_back_or_gets_recreated(isolated_app_state):
    service = LibraryService(isolated_app_state)
    target = service.active_root.parent / "drive"
    target.mkdir()
    service.stage(str(target))
    target.rmdir()
    restarted = LibraryService(isolated_app_state)
    assert restarted.active_root == target
    assert restarted.status()["available"] is False
    assert not target.exists()


@pytest.mark.parametrize("value", ["", "relative/folder", "/"])
def test_invalid_paths_are_rejected(isolated_app_state, value):
    service = LibraryService(isolated_app_state)
    with pytest.raises(ValueError):
        service.stage(value)
    assert not isolated_app_state.library_file.exists()


def test_application_state_and_symlink_into_application_are_rejected(isolated_app_state):
    paths = isolated_app_state
    service = LibraryService(paths)
    paths.state.mkdir()
    link = paths.resources.parent / "linked resources"
    link.symlink_to(paths.resources, target_is_directory=True)
    for target in (paths.resources, paths.state, paths.state / "subjects", link, paths.resources.parent / "missing"):
        with pytest.raises(ValueError):
            service.stage(str(target))
    assert not paths.library_file.exists()


def test_read_only_folder_is_rejected_without_staging(isolated_app_state, monkeypatch):
    service = LibraryService(isolated_app_state)
    def fail(*args, **kwargs):
        raise PermissionError("read-only")
    monkeypatch.setattr("app.services.library.tempfile.TemporaryFile", fail)
    with pytest.raises(ValueError, match="read and write"):
        service.stage(str(service.active_root))
    assert not isolated_app_state.library_file.exists()


def test_failed_library_write_preserves_previous_selected_library(isolated_app_state, monkeypatch):
    paths = isolated_app_state
    service = LibraryService(paths)
    first = service.active_root.parent / "first-library"
    second = service.active_root.parent / "second-library"
    first.mkdir()
    second.mkdir()
    service.stage(str(first))
    before = paths.library_file.read_bytes()

    def fail_replace(*args):
        raise OSError("disk error")

    monkeypatch.setattr("app.services.persistence.os.replace", fail_replace)
    with pytest.raises(StateFileError, match="Cannot save"):
        service.stage(str(second))

    assert paths.library_file.read_bytes() == before
    assert LibraryService(paths).active_root == first


def test_environment_library_override_cannot_be_silently_ignored(isolated_app_state):
    paths = replace(isolated_app_state, library_override=isolated_app_state.default_library)
    service = LibraryService(paths)
    assert service.status()["environment_override"] is True
    with pytest.raises(ValueError, match="MERIDIAN_DATA_ROOT"):
        service.stage(str(service.active_root))


def test_library_api_stages_selection_without_changing_subject_paths(client, data_root, isolated_app_state):
    from app.core import SubjectPaths
    original = SubjectPaths("subj-001").main_folder
    target = isolated_app_state.default_library.parent / "selected"
    target.mkdir()
    response = client.put("/api/library", json={"path": str(target)})
    assert response.status_code == 200
    assert response.json()["next_path"] == str(target)
    assert response.json()["restart_required"] is True
    assert SubjectPaths("subj-001").main_folder == original
    assert client.get("/api/library").json()["restart_required"] is True
    assert client.put("/api/library", json={"path": "relative"}).status_code == 422


def test_unavailable_active_library_prevents_creation(client, data_root, monkeypatch, tmp_path):
    missing = tmp_path / "disconnected drive"
    monkeypatch.setattr("app.core.DATA_ROOT", missing)
    assert client.get("/api/subjects").status_code == 503
    assert client.get("/api/patients").status_code == 503
    assert not missing.exists()
    assert client.get("/api/library").status_code == 200


def test_packaged_first_launch_creates_default_library(isolated_app_state, tmp_path):
    default = tmp_path / "home" / "Documents" / "Meridian"
    paths = replace(isolated_app_state, default_library=default, library_override=None, packaged=True)
    assert not default.exists()
    service = LibraryService(paths)
    assert default.is_dir() and service.status()["available"] is True


def test_unpackaged_does_not_create_default_library(isolated_app_state, tmp_path):
    default = tmp_path / "nowhere"
    paths = replace(isolated_app_state, default_library=default, library_override=None, packaged=False)
    LibraryService(paths)
    assert not default.exists()
