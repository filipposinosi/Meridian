import json

import pytest

from app.modules import params as P
from app.modules.params import ParamSpec, resolve_params, validate_module_params


@pytest.fixture
def specs(monkeypatch):
    monkeypatch.setattr(P, "_REGISTRY", dict(P._REGISTRY))
    P.register_params("autotracking", [
        ParamSpec("ratio", "number", 0.5, min=0.0, max=1.0, step=0.1, unit="x", label="Ratio", help="h"),
        ParamSpec("count", "integer", 10, min=1, max=100, framework="TractSeg", tier="advanced"),
        ParamSpec("mode", "select", "a", options=["a", "b"], option_labels={"a": "Alpha"}, framework="BundleSeg",
                  visible_when={"field": "ratio", "in": [0.5]}),
        ParamSpec("tags", "multiselect", ["x"], options=["x", "y", "z"]),
        ParamSpec("flag", "boolean", True),
        ParamSpec("seed", "integer", None, nullable=True, tier="expert"),
    ])


def test_merge_order(specs):
    r = resolve_params("autotracking", {"choice": "BundleSeg", "params": {"ratio": 0.9}}, {"ratio": 0.2, "flag": False})
    assert r.values["ratio"] == 0.9 and r.values["flag"] is False
    r = resolve_params("autotracking", {"choice": "BundleSeg"}, {"ratio": 0.2})
    assert r.values["ratio"] == 0.2
    assert resolve_params("autotracking", {"choice": "BundleSeg"}).values["ratio"] == 0.5


def test_framework_filtering(specs):
    assert "count" not in resolve_params("autotracking", {"choice": "BundleSeg"}).values
    assert "mode" not in resolve_params("autotracking", {"choice": "TractSeg"}).values
    assert "count" in resolve_params("autotracking", {"choice": "TractSeg"}).values
    assert "mode" in resolve_params("autotracking", {"choice": "BundleSeg"}).values


def test_clamping_and_types(specs):
    o = {"choice": "TractSeg", "params": {"ratio": 5, "count": 1000.0}}
    v = resolve_params("autotracking", o).values
    assert v["ratio"] == 1.0 and v["count"] == 100 and isinstance(v["count"], int)
    v = resolve_params("autotracking", {"choice": "TractSeg", "params": {"count": 7.5, "ratio": True}}).values
    assert v["count"] == 8 and v["ratio"] == 0.5  # integer rounds half-even; bool is not a number
    assert resolve_params("autotracking", {"choice": "TractSeg", "params": {"count": 2.5}}).values["count"] == 2
    assert resolve_params("autotracking", {"params": {"ratio": 0.25}}).values["ratio"] == 0.25
    def h(x):
        return resolve_params("autotracking", {"choice": "TractSeg", "params": {"count": x}}).hash
    assert h(5) == h(5.0)


def test_select_whitelist(specs, caplog):
    v = resolve_params("autotracking", {"choice": "BundleSeg", "params": {"mode": "evil"}}).values
    assert v["mode"] == "a"
    assert "not in options" in caplog.text


def test_multiselect(specs):
    v = resolve_params("autotracking", {"params": {"tags": ["z", "q", "x", "z"]}}).values
    assert v["tags"] == ["x", "z"]  # canonical: spec options order


def test_unknown_dropped(specs, caplog):
    r = resolve_params("autotracking", {"params": {"nope": 1}})
    assert "nope" not in r.values and "unknown key" in caplog.text


def test_nullable(specs):
    assert resolve_params("autotracking", {"params": {"seed": None}}).values["seed"] is None
    assert resolve_params("autotracking", {"params": {"ratio": None}}).values["ratio"] == 0.5
    assert resolve_params("autotracking", {"params": {"seed": 3}}).non_defaults == {"seed": 3}


def test_hash(specs):
    a = resolve_params("autotracking", {"choice": "BundleSeg", "params": {"ratio": 0.7}})
    b = resolve_params("autotracking", {"choice": "BundleSeg", "params": {"ratio": 0.7}})
    c = resolve_params("autotracking", {"choice": "BundleSeg", "params": {"ratio": 0.8}})
    assert a.hash == b.hash and len(a.hash) == 12 and a.hash != c.hash
    assert a.non_defaults == {"ratio": 0.7}


def test_validate(specs):
    validate_module_params("autotracking", {"ratio": 99, "mode": "b", "tags": ["y"], "seed": None})
    for bad in ({"ratio": "1"}, {"ratio": True}, {"flag": "yes"}, {"mode": "zzz"}, {"tags": "x"}, {"ratio": None}):
        with pytest.raises(ValueError):
            validate_module_params("autotracking", bad)
    with pytest.raises(ValueError):
        validate_module_params("autotracking", [1])


def test_sidecar_history(specs, tmp_path):
    r1 = resolve_params("autotracking", {"params": {"ratio": 0.7}})
    r2 = resolve_params("autotracking", {"params": {"ratio": 0.8}})
    path = P.write_params_sidecar(tmp_path / "o", "autotracking", r1, "scilpy", "img:1")
    assert P.read_params_hash(tmp_path / "o") == r1.hash
    d = json.loads(path.read_text())
    assert d["history"] == [] and d["tool"] == "scilpy" and d["image"] == "img:1" and d["written_at"]
    P.write_params_sidecar(tmp_path / "o", "autotracking", r1, "scilpy", "img:1")
    assert json.loads(path.read_text())["history"] == []
    P.write_params_sidecar(tmp_path / "o", "autotracking", r2, "scilpy", "img:1")
    d = json.loads(path.read_text())
    assert len(d["history"]) == 1 and d["history"][0]["hash"] == r1.hash and "history" not in d["history"][0]
    assert d["hash"] == r2.hash
    assert P.read_params_hash(tmp_path / "nothing") is None


def test_corrupt_sidecar_counts_as_incomplete_absent_stays_none(specs, tmp_path):
    from app.modules.params.resolve import INCOMPLETE
    out = tmp_path / "o"
    out.mkdir()
    assert P.read_params_hash(out) is None  # genuinely absent: legacy behaviour unchanged
    (out / "params.json").write_text('{"hash": "abc", "stat')  # truncated mid-write
    assert P.read_params_hash(out) == INCOMPLETE
    (out / "params.json").write_text("[1, 2]")
    assert P.read_params_hash(out) == INCOMPLETE
    (out / "params.json").write_text("")
    assert P.read_params_hash(out) == INCOMPLETE


def test_sidecar_written_atomically(specs, tmp_path, monkeypatch):
    from app.modules.params.resolve import INCOMPLETE
    import os as _os
    r1 = resolve_params("autotracking", {"params": {"ratio": 0.7}})
    out = tmp_path / "o"
    replaced = []
    real = _os.replace
    monkeypatch.setattr(_os, "replace", lambda a, b: (replaced.append((str(a), str(b))), real(a, b))[1])
    P.write_params_sidecar(out, "autotracking", r1, "scilpy", "img:1")
    P.mark_params_incomplete(out)
    assert [b for _, b in replaced] == [str(out / "params.json")] * 2
    assert all(a.endswith("params.json.tmp") for a, _ in replaced)
    assert not list(out.glob("*.tmp"))
    assert P.read_params_hash(out) == INCOMPLETE


def test_module_options_emission(specs):
    from app.core import get_module_options
    base = get_module_options("autotracking")
    assert base["inputs"][0]["name"] == "bundles"
    by_id = {i["name"]: i for i in base["inputs"] if i.get("kind") == "param"}
    ratio = by_id["ratio"]
    assert ratio == {
        "name": "ratio", "kind": "param", "type": "number", "default": 0.5, "tier": "basic", "label": "Ratio",
        "labelKey": "options.params.autotracking.ratio.label", "help": "h",
        "helpKey": "options.params.autotracking.ratio.help", "min": 0.0, "max": 1.0, "step": 0.1, "unit": "x",
    }
    assert by_id["count"]["visibleWhen"] == {"field": "choice", "equals": "TractSeg"}
    assert by_id["mode"]["visibleWhen"] == {"all": [{"field": "choice", "equals": "BundleSeg"},
                                                    {"field": "ratio", "in": [0.5]}]}
    assert by_id["mode"]["options"] == [{"value": "a", "label": "Alpha"}, {"value": "b", "label": "b"}]
    assert by_id["seed"]["nullable"] is True
    assert "visibleWhen" not in ratio
    assert base["choices"] and base["default"] == "BundleSeg"


def test_run_422_bad_type(specs, client):
    body = {"selection": {"subject_id": "subj-001", "modules": ["autotracking"],
                          "module_options": {"autotracking": {"choice": "BundleSeg", "params": {"ratio": "high"}}}}}
    r = client.post("/api/run", json=body)
    assert r.status_code == 422 and "ratio" in r.json()["detail"]
    r = client.post("/api/pipelines", json={"name": "p", "modules": ["autotracking"],
                                            "module_settings": {"autotracking": {"params": {"flag": 1}}}})
    assert r.status_code == 422


def test_validate_nan_and_multiselect_items(specs):
    for bad in ({"ratio": float("nan")}, {"ratio": float("inf")}, {"tags": ["x", "q"]}):
        with pytest.raises(ValueError):
            validate_module_params("autotracking", bad)


def test_validate_options_framework_specific(specs):
    from app.modules.params import validate_module_options
    validate_module_options({"autotracking": {"choice": "BundleSeg", "params": {"mode": "b"}}, "x": {}})
    with pytest.raises(ValueError):
        validate_module_options({"autotracking": {"choice": "BundleSeg", "params": {"mode": "zzz"}}})


def test_put_pipeline_and_multi_run_422(specs, client):
    bad = {"autotracking": {"choice": "BundleSeg", "params": {"mode": "zzz"}}}
    r = client.post("/api/pipelines", json={"name": "p", "modules": ["autotracking"]})
    pid = r.json()["pipeline"]["id"]
    r = client.put(f"/api/pipelines/{pid}", json={"name": "p", "modules": ["autotracking"], "module_settings": bad})
    assert r.status_code == 422
    r = client.post("/api/multi-run", json={"subject_ids": ["subj-001"], "modules": ["autotracking"], "module_options": bad})
    assert r.status_code == 422


def test_hidden_params_excluded_from_hash_and_diff():
    from app.modules.params import resolve_params as rp
    a = rp("preprocessing", {"params": {"hmc_model": "tortoise"}})
    b = rp("preprocessing", {"params": {"hmc_model": "tortoise", "eddy_mporder": 8, "eddy_repol": False}})
    assert a.hash == b.hash and "eddy_mporder" not in b.non_defaults
    c = rp("preprocessing", {"params": {"hmc_model": "eddy", "eddy_mporder": 8}})
    d = rp("preprocessing", {"params": {"hmc_model": "eddy"}})
    assert c.hash != d.hash and c.non_defaults == {"hmc_model": "eddy", "eddy_mporder": 8}


def test_visible_when_in_and_all_use_choice(specs):
    P.register_params("autotracking", [
        ParamSpec("x", "integer", 1, min=0, max=9, visible_when={"all": [
            {"field": "choice", "in": ["A", "B"]}, {"field": "y", "equals": True}]}),
        ParamSpec("y", "boolean", False),
    ])
    def h(ch, p):
        return resolve_params("autotracking", {"choice": ch, "params": p}).hash
    assert h("A", {"x": 5, "y": True}) != h("A", {"y": True})
    assert h("A", {"x": 5}) == h("A", {})          # y false -> hidden
    assert h("C", {"x": 5, "y": True}) == h("C", {"y": True})  # choice not in list


def test_settings_modules_write_validation(client, tmp_path, monkeypatch):
    from app.services import settings as settings_mod
    from app.modules.params import get_param_specs, load_module_defaults
    store = settings_mod.SettingsStore(tmp_path / "s.json")
    monkeypatch.setattr(settings_mod, "settings_store", store)
    import app.routes.settings as route
    monkeypatch.setattr(route, "settings_store", store)

    specs = get_param_specs("lesionInpainting")
    num = next(s for s in specs if s.type in ("number", "integer"))
    other = num.default + 1 if num.max is None or num.default + 1 <= num.max else num.default - 1

    bad = client.put("/api/settings", json={"category": "modules", "key": "lesionInpainting", "value": {num.name: "x"}})
    assert bad.status_code == 422
    assert client.put("/api/settings", json={"category": "modules", "key": "nopeModule", "value": {"a": 1}}).status_code == 422
    assert client.put("/api/settings", json={"category": "modules", "key": "lesionDistanceThresholdMm", "value": 12}).status_code == 200

    ok = client.put("/api/settings", json={"category": "modules", "key": "lesionInpainting",
                                       "value": {num.name: other, "bogus": 1}})
    assert ok.status_code == 200
    assert store.load()["modules"]["lesionInpainting"] == {num.name: other}
    assert load_module_defaults("lesionInpainting") == {num.name: other}

    # value equal to the factory default is dropped
    client.put("/api/settings", json={"category": "modules", "key": "lesionInpainting", "value": {num.name: num.default}})
    assert store.load()["modules"]["lesionInpainting"] == {}

    batch = client.put("/api/settings/batch", json={"modules": {"lesionInpainting": {num.name: "x"}}})
    assert batch.status_code == 422


# ---- hash stability (JSON vs Python numerics, option order, inactive-framework noise) ----

def _js(v):
    """Mimic JS JSON.stringify: integral floats are sent as ints."""
    if isinstance(v, float) and v.is_integer():
        return int(v)
    if isinstance(v, list):
        return [_js(x) for x in v]
    return v


def _ui_cases():
    from app import core
    from app.modules.params import _REGISTRY
    for module in sorted(_REGISTRY):
        schema = core.get_module_options(module)
        choices = [c["value"] for c in schema.get("choices", [])] or [None]
        for choice in choices:
            yield module, choice, schema


@pytest.mark.parametrize("module,choice,schema", list(_ui_cases()), ids=lambda x: x if isinstance(x, str) else None)
def test_ui_default_payload_hashes_like_empty(module, choice, schema):
    payload = {i["name"]: _js(i.get("default")) for i in schema.get("inputs", []) if i.get("kind") == "param"}
    sent = json.loads(json.dumps({"choice": choice, "params": payload}))
    base = resolve_params(module, {"choice": choice})
    got = resolve_params(module, sent)
    assert got.hash == base.hash
    assert got.non_defaults == {} == base.non_defaults
    assert got.values == base.values


def test_numeric_types_canonical(specs):
    r = resolve_params("autotracking", {"params": {"ratio": 1}})
    assert type(r.values["ratio"]) is float
    r = resolve_params("autotracking", {"choice": "TractSeg", "params": {"count": 20.0}})
    assert type(r.values["count"]) is int
    assert resolve_params("autotracking", {"params": {"ratio": 1}}).hash == \
        resolve_params("autotracking", {"params": {"ratio": 1.0}}).hash


def test_multiselect_order_does_not_change_hash(specs):
    a = resolve_params("autotracking", {"params": {"tags": ["z", "x"]}})
    b = resolve_params("autotracking", {"params": {"tags": ["x", "z"]}})
    assert a.hash == b.hash and a.values["tags"] == ["x", "z"]


def test_default_atlas_order_matches_options():
    from app.modules.params import get_param_specs
    import app.modules.params.reconstruction  # noqa: F401
    s = next(x for x in get_param_specs("reconstruction") if x.name == "atlases")
    assert s.default == [o for o in s.options if o in s.default]


def test_inactive_framework_param_is_debug_not_warning(specs, caplog):
    import logging
    with caplog.at_level(logging.DEBUG):
        resolve_params("autotracking", {"choice": "BundleSeg", "params": {"count": 5, "bogus": 1}})
    recs = {r.getMessage(): r.levelno for r in caplog.records}
    assert any("autotracking.count" in m and lv == logging.DEBUG for m, lv in recs.items())
    assert any("autotracking.bogus" in m and lv == logging.WARNING for m, lv in recs.items())


@pytest.mark.parametrize("module", ["preprocessing", "reconstruction", "autotracking",
                                    "segmentBrainStructures", "lesionSegmentation", "lesionInpainting"])
def test_numeric_defaults_align_with_step(module):
    # HTML number inputs flag value invalid unless (value - min) is a multiple of step.
    for s in P.get_param_specs(module):
        if s.type in ("number", "integer") and s.step and s.default is not None:
            k = (s.default - (s.min or 0)) / s.step
            assert abs(k - round(k)) < 1e-9, f"{module}.{s.name}"


def test_autotracking_specs_only_for_bundleseg_and_tractseg():
    from app.modules.params import get_param_specs
    frameworks = {s.framework for s in get_param_specs("autotracking")}
    assert frameworks == {"BundleSeg", "TractSeg"}
    assert "device" not in {s.name for s in get_param_specs("autotracking")}


def test_default_framework_is_stored_but_never_reaches_the_params(tmp_path, monkeypatch):
    from app.modules.params import load_module_defaults, sanitize_module_defaults
    from app.services import settings as S
    choice = "mrtrix_singleshell_ss3t_noACT"
    saved = sanitize_module_defaults("reconstruction", {"choice": choice})
    assert saved == {"choice": choice}
    # Equal to the factory choice: still an explicit pick, so it is kept.
    act = {"choice": "mrtrix_singleshell_ss3t_ACT-hsvs"}
    assert sanitize_module_defaults("reconstruction", act) == act
    with pytest.raises(ValueError, match="unknown framework"):
        sanitize_module_defaults("reconstruction", {"choice": "nope"})
    store = S.SettingsStore(tmp_path / "settings.json")
    store.update({"modules": {"reconstruction": saved}})
    monkeypatch.setattr(S, "settings_store", store)
    assert store.load()["modules"]["reconstruction"] == saved
    assert load_module_defaults("reconstruction") == {}


def test_removed_framework_params_in_stored_defaults_are_ignored():
    from app.modules.params import sanitize_module_defaults
    stale = {"max_streamlines": 1000, "tracts": ["af_left"], "device": "mps", "seed": 7}
    assert sanitize_module_defaults("autotracking", stale) == {"seed": 7}
    # saved defaults written before removal must not crash resolution either
    r = resolve_params("autotracking", {"choice": "TractCloud", "params": {"max_streamlines": 5}}, stale)
    assert "max_streamlines" not in r.values and "device" not in r.values


def test_validate_module_options_rejects_removed_frameworks():
    from app.modules.params import validate_module_options
    for choice in ("TractCloud", "FODSeg", "fodseg"):
        with pytest.raises(ValueError, match="no longer available"):
            validate_module_options({"autotracking": {"choice": choice, "params": {"device": "cpu"}}})
    validate_module_options({"autotracking": {"choice": "BundleSeg", "params": {"seed": 1}}})
