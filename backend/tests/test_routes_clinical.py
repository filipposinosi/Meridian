"""HTTP-level tests for app/routes/clinical.py."""
import json

import pytest

SID = "subj-001"
URL = f"/api/subjects/{SID}/clinical"


def test_get_without_file_returns_empty(client, fake_subject):
    r = client.get(URL)
    assert r.status_code == 200
    assert r.json() == {"subject_id": SID, "clinical": {}}


def test_put_then_get_roundtrip_persists_json(client, fake_subject):
    body = {"indication": "glioma", "age": 54, "sex": "F", "eloquent": True,
            "surgeon": "Dr X", "surgery_date": "2026-01-02", "notes": "n"}
    r = client.put(URL, json={"clinical": body})
    assert r.status_code == 200
    assert r.json() == {"subject_id": SID, "clinical": body}
    stored = json.loads((fake_subject.root / "processed" / "clinical.json").read_text())
    assert stored == body
    assert client.get(URL).json() == {"subject_id": SID, "clinical": body}


def test_put_filters_unknown_fields(client, fake_subject):
    r = client.put(URL, json={"clinical": {"age": 40, "password": "x", "__proto__": 1}})
    assert r.json()["clinical"] == {"age": 40}
    stored = json.loads((fake_subject.root / "processed" / "clinical.json").read_text())
    assert stored == {"age": 40}


def test_put_overwrites_previous(client, fake_subject):
    client.put(URL, json={"clinical": {"age": 40, "notes": "old"}})
    client.put(URL, json={"clinical": {"sex": "M"}})
    assert client.get(URL).json()["clinical"] == {"sex": "M"}


def test_put_empty_dict_clears(client, fake_subject):
    client.put(URL, json={"clinical": {"age": 1}})
    assert client.put(URL, json={"clinical": {}}).json()["clinical"] == {}
    assert client.get(URL).json()["clinical"] == {}


def test_put_creates_processed_dir(client, data_root):
    assert not (data_root / "subj-002" / "processed").exists()
    r = client.put("/api/subjects/subj-002/clinical", json={"clinical": {"age": 3}})
    assert r.status_code == 200
    assert (data_root / "subj-002" / "processed" / "clinical.json").exists()


def test_get_corrupt_file_returns_empty(client, fake_subject):
    (fake_subject.root / "processed" / "clinical.json").write_text("{not json")
    r = client.get(URL)
    assert r.status_code == 200 and r.json()["clinical"] == {}


def test_subjects_are_isolated(client, fake_subject, data_root):
    client.put(URL, json={"clinical": {"age": 9}})
    r = client.get("/api/subjects/subj-002/clinical")
    assert r.json() == {"subject_id": "subj-002", "clinical": {}}


def test_unknown_subject_404(client, data_root):
    assert client.get("/api/subjects/ghost/clinical").status_code == 404
    r = client.put("/api/subjects/ghost/clinical", json={"clinical": {"age": 1}})
    assert r.status_code == 404
    assert not (data_root / "ghost").exists()


@pytest.mark.parametrize("body", [{}, {"clinical": "x"}, {"clinical": [1]}, {"foo": {}}])
def test_put_invalid_body_422(client, fake_subject, body):
    assert client.put(URL, json=body).status_code == 422
    assert not (fake_subject.root / "processed" / "clinical.json").exists()


def test_put_non_json_body_422(client, fake_subject):
    r = client.put(URL, content=b"nope", headers={"content-type": "application/json"})
    assert r.status_code == 422


@pytest.mark.parametrize("sid", ["%2e%2e", "..%2fsubj-002", "%2e%2e%2f%2e%2e"])
def test_traversal_subject_id_not_served(client, fake_subject, sid):
    """Subject id is a path param; dot-segments must not read/write outside DATA_ROOT."""
    r = client.put(f"/api/subjects/{sid}/clinical", json={"clinical": {"age": 1}})
    assert r.status_code in (400, 404)
    assert not (fake_subject.root.parent.parent / "processed" / "clinical.json").exists()
    assert not (fake_subject.root.parent / "processed" / "clinical.json").exists()
