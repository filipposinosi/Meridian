"""Tests for module registration and the frontend-facing module listings."""
import importlib
from pathlib import Path


import app.modules as modules_pkg
from app.modules import MODULE_EXECUTORS
from app.modules.registry import register_module

NON_MODULE_FILES = {"exec_utils", "registry", "__init__"}


def _module_files():
    d = Path(modules_pkg.__file__).parent
    return {p.stem for p in d.glob("*.py")} - NON_MODULE_FILES


def test_every_module_file_registers_exactly_one_executor():
    files = _module_files()
    registered_from = set()
    for name, fn in MODULE_EXECUTORS.items():
        mod = fn.__module__.rsplit(".", 1)[-1]
        registered_from.add(mod)
        assert mod in files
    assert registered_from == files
    assert len(MODULE_EXECUTORS) == len(files)


def test_registry_keys_are_the_expected_names():
    assert set(MODULE_EXECUTORS) == {
        "preprocessing", "reconstruction", "autotracking", "segmentBrainStructures",
        "trackBundles", "lesionInpainting", "lesionSegmentation", "buildMasks",
    }


def test_executors_are_callable():
    assert all(callable(fn) for fn in MODULE_EXECUTORS.values())


def test_core_shares_the_registry():
    import app.core as core

    assert core.MODULE_EXECUTORS is MODULE_EXECUTORS


def test_reimport_is_idempotent():
    before = dict(MODULE_EXECUTORS)
    importlib.import_module("app.modules")
    assert MODULE_EXECUTORS == before


def test_register_module_decorator_registers_and_returns_fn():
    def fn():
        return 1

    try:
        assert register_module("__test_mod__")(fn) is fn
        assert MODULE_EXECUTORS["__test_mod__"] is fn
    finally:
        MODULE_EXECUTORS.pop("__test_mod__", None)


def test_register_module_last_registration_wins():
    def a():
        pass

    def b():
        pass

    try:
        register_module("__dup__")(a)
        register_module("__dup__")(b)
        assert MODULE_EXECUTORS["__dup__"] is b
    finally:
        MODULE_EXECUTORS.pop("__dup__", None)


# ---------------------------------------------------------------- HTTP shapes

def test_menu_endpoint_shape_and_availability(client):
    r = client.get("/api/menu")
    assert r.status_code == 200
    items = r.json()["menu"]
    assert items
    for i, item in enumerate(items, 1):
        assert item["index"] == i
        assert isinstance(item["label"], str)
        assert isinstance(item["modules"], list) and item["modules"]
        assert isinstance(item["available"], bool)
        assert set(item["available_modules"]) == set(item["modules"])
        assert item["available"] == all(item["available_modules"].values())
    menu_modules = {m for it in items for m in it["modules"]}
    assert menu_modules <= set(MODULE_EXECUTORS)
    assert all(it["available"] for it in items)


def test_unregistered_module_marked_unavailable(client, monkeypatch):
    monkeypatch.delitem(MODULE_EXECUTORS, "preprocessing")
    items = client.get("/api/menu").json()["menu"]
    pre = next(i for i in items if i["modules"] == ["preprocessing"])
    assert pre["available"] is False
    assert pre["available_modules"] == {"preprocessing": False}
