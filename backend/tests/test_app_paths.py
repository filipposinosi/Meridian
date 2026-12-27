from pathlib import Path

import pytest

from app.paths import resolve_app_paths


@pytest.mark.parametrize("platform,expected", [
    ("darwin", "Library/Application Support/Meridian"),
    ("linux", ".local/share/meridian"),
])
def test_platform_state_is_outside_installation(tmp_path, platform, expected):
    resources = tmp_path / "installed" / "resources"
    paths = resolve_app_paths({}, home=tmp_path, platform=platform, resources=resources, packaged=True)
    assert paths.state == tmp_path / expected
    assert paths.default_library == tmp_path / "Documents" / "Meridian"
    assert not paths.state.exists()  # Resolution is read-only.
    assert not paths.default_library.exists()


def test_source_checkout_preserves_legacy_library(tmp_path):
    paths = resolve_app_paths({}, home=tmp_path, resources=tmp_path / "repo", packaged=False)
    assert paths.default_library == tmp_path


def test_development_state_is_separate_and_cannot_activate_in_packaged_app(tmp_path):
    kwargs = {"home": tmp_path, "platform": "darwin", "resources": tmp_path / "repo"}
    dev = resolve_app_paths({"MERIDIAN_DEV": "1"}, packaged=False, **kwargs)
    release = resolve_app_paths({"MERIDIAN_DEV": "1"}, packaged=True, **kwargs)
    assert dev.state.name == "Meridian-dev"
    assert release.state.name == "Meridian"


def test_environment_overrides_and_relative_xdg_fallback(tmp_path):
    state = tmp_path / "State with spaces"
    library = tmp_path / "受试者"
    paths = resolve_app_paths({"MERIDIAN_STATE_ROOT": str(state), "MERIDIAN_DATA_ROOT": str(library)}, home=tmp_path)
    assert paths.state == state
    assert paths.library_override == library
    fallback = resolve_app_paths({"XDG_DATA_HOME": "relative"}, home=tmp_path, platform="linux")
    assert fallback.state == tmp_path / ".local/share/meridian"
    absolute = resolve_app_paths({"XDG_DATA_HOME": str(tmp_path / "xdg")}, home=tmp_path, platform="linux")
    assert absolute.state == tmp_path / "xdg/meridian"


@pytest.mark.parametrize("key", ["MERIDIAN_STATE_ROOT", "MERIDIAN_DATA_ROOT", "MERIDIAN_RESOURCE_ROOT"])
def test_relative_overrides_are_rejected(key):
    with pytest.raises(ValueError, match="absolute"):
        resolve_app_paths({key: "relative/path"}, home=Path("/tmp"))


def test_electron_packaged_flag_does_not_use_checkout_parent(tmp_path):
    paths = resolve_app_paths({"MERIDIAN_PACKAGED": "1", "MERIDIAN_DEV": "1"}, home=tmp_path, platform="darwin", resources=tmp_path / "app/resources")
    assert paths.default_library == tmp_path / "Documents/Meridian"
    assert paths.state.name == "Meridian"
