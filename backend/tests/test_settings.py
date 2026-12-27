from concurrent.futures import ThreadPoolExecutor
import json

import pytest

from app.services.persistence import StateFileError
from app.services.settings import SettingsStore


def test_legacy_settings_are_preserved_and_copied_only_on_save(tmp_path):
    legacy = tmp_path / "legacy.json"
    legacy.write_text(json.dumps({"general": {"language": "it"}, "user_preferences": {"saved_pipelines": [{"id": "legacy", "name": "Existing", "modules": []}]}, "custom": {"keep": True}}))
    original = legacy.read_bytes()
    target = tmp_path / "state/settings.json"
    store = SettingsStore(target, legacy)
    assert store.load()["general"]["language"] == "it"
    assert not target.exists()
    store.update({"general": {"theme": "dark"}})
    assert legacy.read_bytes() == original
    saved = SettingsStore(target).load()
    assert saved["general"]["language"] == "it"
    assert saved["user_preferences"]["saved_pipelines"][0]["id"] == "legacy"
    assert saved["custom"]["keep"] is True
    assert json.loads(target.read_text())["schema_version"] == 1
    assert "schema_version" not in saved


def test_migrated_settings_remain_authoritative_over_later_legacy_edits(tmp_path):
    legacy = tmp_path / "legacy.json"
    target = tmp_path / "state/settings.json"
    legacy.write_text(json.dumps({"general": {"language": "it", "theme": "light"}}))
    store = SettingsStore(target, legacy)

    assert store.load()["general"]["language"] == "it"
    store.update({"general": {"language": "en"}})
    legacy.write_text(json.dumps({"general": {"language": "zh", "theme": "dark"}, "modules": {"legacy": {"enabled": True}}}))

    current = SettingsStore(target, legacy).load()
    assert current["general"] == {"language": "en", "theme": "light", "startLayout": "hero", "registrationCoarsestLevel": 4, "registrationFinestLevel": 1, "freesurfer_license_path": None, "setupWizardCompleted": False, "researchDisclaimer": None}
    assert current["modules"] == {}


def test_failed_atomic_write_keeps_previous_settings(tmp_path, monkeypatch):
    target = tmp_path / "settings.json"
    store = SettingsStore(target)
    store.update({"general": {"language": "it"}})
    before = target.read_bytes()

    def fail_replace(*args):
        raise OSError("disk error")

    monkeypatch.setattr("app.services.persistence.os.replace", fail_replace)
    with pytest.raises(StateFileError, match="Cannot save"):
        store.update({"general": {"language": "en"}})
    assert target.read_bytes() == before
    assert not list(tmp_path.glob(".settings.json.*"))


@pytest.mark.parametrize("payload", ['{broken', '[]', '{"schema_version": 99}', '{"general": null}'])
def test_corrupt_or_future_settings_are_not_overwritten(tmp_path, payload):
    target = tmp_path / "settings.json"
    target.write_text(payload)
    with pytest.raises(StateFileError):
        SettingsStore(target).update({"general": {"theme": "dark"}})
    assert target.read_text() == payload


def test_legacy_registration_method_is_dropped_on_load(tmp_path):
    path = tmp_path / "settings.json"
    path.write_text(json.dumps({"general": {"theme": "dark", "registrationMethod": "ants"}}))
    store = SettingsStore(path)
    assert "registrationMethod" not in store.load()["general"]
    assert store.load()["general"]["theme"] == "dark"
    store.update({"general": {"theme": "light"}})
    assert "registrationMethod" not in json.loads(path.read_text())["general"]


def test_concurrent_updates_do_not_lose_other_fields(tmp_path):
    store = SettingsStore(tmp_path / "settings.json")
    with ThreadPoolExecutor(max_workers=8) as workers:
        list(workers.map(lambda index: store.update({"modules": {f"module-{index}": index}}), range(30)))
    assert store.load()["modules"] == {f"module-{index}": index for index in range(30)}


def test_settings_routes_keep_response_contract_and_share_registration_setting(client):
    response = client.put("/api/settings", json={"category": "general", "key": "registrationCoarsestLevel", "value": 8})
    assert response.json() == {"status": "ok", "category": "general", "key": "registrationCoarsestLevel", "value": 8}
    assert client.get("/api/settings/general").json()["registrationCoarsestLevel"] == 8
    assert client.put("/api/settings", json={"category": "general", "key": "registrationMethod", "value": "ants"}).status_code == 422
    assert client.get("/api/settings/absent").status_code == 404
    assert client.put("/api/settings/batch", json={"general": {"theme": "dark"}, "modules": {"filterTractograms": {"key": True}}}).status_code == 200
    assert client.get("/api/settings").json()["general"]["theme"] == "dark"


def test_invalid_batch_does_not_partially_write(client):
    before = client.get("/api/settings").json()
    response = client.put("/api/settings/batch", json={"general": {"theme": "dark"}, "modules": None})
    assert response.status_code == 422
    assert client.get("/api/settings").json() == before


def test_pipeline_crud_and_default_contract(client):
    assert client.get("/api/pipelines").json() == []
    payload = {"name": "Surgical", "modules": ["preprocessing"], "module_settings": {"preprocessing": {"test": True}}}
    response = client.post("/api/pipelines", json=payload)
    assert response.status_code == 200
    pipeline = response.json()["pipeline"]
    pipeline_id = pipeline["id"]
    assert pipeline["name"] == "Surgical"
    assert "created_at" in pipeline
    assert client.put(f"/api/pipelines/{pipeline_id}/set-default").json() == {"status": "ok", "default_pipeline_id": pipeline_id}
    payload["name"] = "Updated"
    assert client.put(f"/api/pipelines/{pipeline_id}", json=payload).json()["pipeline"]["name"] == "Updated"
    assert len(client.get("/api/pipelines").json()) == 1
    assert client.delete(f"/api/pipelines/{pipeline_id}").json() == {"status": "ok"}
    assert client.get("/api/settings/user_preferences").json()["default_pipeline_id"] is None
    assert client.delete(f"/api/pipelines/{pipeline_id}").status_code == 404
    assert client.put(f"/api/pipelines/{pipeline_id}/set-default").status_code == 404


def test_write_failure_is_an_api_error_not_success(client, monkeypatch):
    def fail(*args):
        raise StateFileError("Could not save")
    monkeypatch.setattr("app.services.settings.write_json_atomic", fail)
    response = client.put("/api/settings", json={"category": "general", "key": "theme", "value": "dark"})
    assert response.status_code == 500
    assert response.json()["code"] == "state_file_error"


def test_freesurfer_license_status_defaults_to_unset(client):
    status = client.get("/api/settings/freesurfer-license").json()
    assert status == {"path": None, "configured": False, "exists": False}


def test_freesurfer_license_status_reflects_user_path(client, tmp_path):
    license_file = tmp_path / "license.txt"
    license_file.write_text("dummy license")
    response = client.put(
        "/api/settings",
        json={"category": "general", "key": "freesurfer_license_path", "value": str(license_file)},
    )
    assert response.status_code == 200
    assert client.get("/api/settings/freesurfer-license").json() == {
        "path": str(license_file),
        "configured": True,
        "exists": True,
    }
    license_file.unlink()
    assert client.get("/api/settings/freesurfer-license").json()["exists"] is False


def test_freesurfer_license_resolver_prefers_user_path(client, tmp_path, monkeypatch):
    import app.core as core

    license_file = tmp_path / "license.txt"
    license_file.write_text("dummy license")
    client.put(
        "/api/settings",
        json={"category": "general", "key": "freesurfer_license_path", "value": str(license_file)},
    )
    assert core.resolve_freesurfer_license() == license_file
    # Without a configured (or fallback) license, modules fail with a
    # Settings-pointing error instead of mounting a missing file.
    monkeypatch.setattr(core, "CONFIG_DIR", tmp_path / "empty-config")
    client.put("/api/settings", json={"category": "general", "key": "freesurfer_license_path", "value": None})
    assert core.resolve_freesurfer_license() is None
    with pytest.raises(RuntimeError, match="Settings"):
        core.require_freesurfer_license()


def test_registration_levels_default_roundtrip_and_clamping(tmp_path):
    store = SettingsStore(tmp_path / "settings.json", None)
    assert store.registration_levels() == (4, 2, 1)
    store.update({"general": {"registrationCoarsestLevel": 8, "registrationFinestLevel": 2}})
    assert store.registration_levels() == (8, 4, 2)
    store.update({"general": {"registrationCoarsestLevel": 2, "registrationFinestLevel": 2}})
    assert store.registration_levels() == (2,)
    # an inverted pair written at once is rejected; the stored pair is unchanged
    with pytest.raises(ValueError):
        store.update({"general": {"registrationCoarsestLevel": 1, "registrationFinestLevel": 4}})
    assert store.registration_levels() == (2,)
    # writing one bound past the other drags the other along (the UI saves them separately)
    store.update({"general": {"registrationFinestLevel": 8}})
    assert store.load()["general"]["registrationCoarsestLevel"] == 8
    store.update({"general": {"registrationCoarsestLevel": 1}})
    assert store.load()["general"]["registrationFinestLevel"] == 1
    # an inverted pair already on disk (hand-edited) still falls back to defaults
    with store.transaction() as s:
        s["general"].update(registrationCoarsestLevel=1, registrationFinestLevel=4)
    assert store.registration_levels() == (4, 2, 1)
    # invalid individual values fall back to their own default
    store.update({"general": {"registrationCoarsestLevel": 3, "registrationFinestLevel": 2}})
    assert store.registration_levels() == (4, 2)
    store.update({"general": {"registrationCoarsestLevel": "8", "registrationFinestLevel": "x"}})
    assert store.registration_levels() == (8, 4, 2, 1)
    store.update({"general": {"registrationCoarsestLevel": True, "registrationFinestLevel": None}})
    assert store.registration_levels() == (4, 2, 1)


def test_registration_levels_roundtrip_through_settings_route(client):
    for key, value in (("registrationCoarsestLevel", 8), ("registrationFinestLevel", 2)):
        assert client.put("/api/settings", json={"category": "general", "key": key, "value": value}).status_code == 200
    assert client.get("/api/settings/general").json()["registrationCoarsestLevel"] == 8
    from app.services.settings import settings_store
    assert settings_store.registration_levels() == (8, 4, 2)


def test_setup_wizard_flag_defaults_false_and_persists(client):
    assert client.get("/api/settings").json()["general"]["setupWizardCompleted"] is False
    res = client.put("/api/settings", json={"category": "general", "key": "setupWizardCompleted", "value": True})
    assert res.status_code == 200
    assert client.get("/api/settings").json()["general"]["setupWizardCompleted"] is True


@pytest.mark.parametrize("payload", [
    {"category": "general", "key": "freesurfer_license_path", "value": 123},
    {"category": "general", "key": "language", "value": "xx"},
    {"category": "general", "key": "unknown", "value": 1},
    {"category": "general", "key": "registrationFinestLevel", "value": 3},
    {"category": "user_preferences", "key": "saved_pipelines", "value": "x"},
    {"category": "user_preferences", "key": "auto_save", "value": True},
    {"category": "bogus", "key": "a", "value": 1},
    {"category": "modules", "key": "lesionDistanceThresholdMm", "value": 0},
    {"category": "modules", "key": "filterTractograms", "value": 3},
])
def test_invalid_settings_writes_are_rejected(client, payload):
    assert client.put("/api/settings", json=payload).status_code == 422
    assert client.get("/api/settings").json().get("bogus") is None


def test_valid_general_write_and_language_defaults_to_null(client):
    assert client.get("/api/settings").json()["general"]["language"] is None
    r = client.put("/api/settings", json={"category": "general", "key": "language", "value": "it"})
    assert r.status_code == 200
    assert client.get("/api/settings").json()["general"]["language"] == "it"


def test_numeric_module_defaults_are_clamped(client):
    r = client.put("/api/settings", json={"category": "modules", "key": "lesionInpainting", "value": {"dilate": 50}})
    assert r.status_code == 200
    assert r.json()["value"] == {"dilate": 10}
    assert client.get("/api/settings").json()["modules"]["lesionInpainting"] == {"dilate": 10}


def test_state_file_is_read_as_utf8(tmp_path, monkeypatch):
    import locale
    from app.services.persistence import read_json_object, write_json_atomic
    path = tmp_path / "s.json"
    write_json_atomic(path, {"name": "Résection ✓"})
    monkeypatch.setattr(locale, "getpreferredencoding", lambda *a, **k: "ascii")
    assert read_json_object(path) == {"name": "Résection ✓"}


def test_research_disclaimer_acknowledgement_is_recorded(client):
    assert client.get("/api/settings").json()["general"]["researchDisclaimer"] is None
    record = {"version": 1, "acceptedAt": "2026-12-15T10:00:00Z", "appVersion": "0.1.0"}
    r = client.put("/api/settings", json={"category": "general", "key": "researchDisclaimer", "value": record})
    assert r.status_code == 200
    assert client.get("/api/settings").json()["general"]["researchDisclaimer"] == record
    for bad in ({"version": 1}, {"version": True, "acceptedAt": "x"}, {"version": 1, "acceptedAt": "x", "extra": 1}, "yes"):
        assert client.put("/api/settings", json={"category": "general", "key": "researchDisclaimer", "value": bad}).status_code == 422
