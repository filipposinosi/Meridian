"""Builds a deterministic snapshot of the FastAPI route surface by introspecting
the live app (not by parsing source text).

Regenerate the committed snapshot deliberately after an intentional route change:

    cd backend && python -m tests.route_contract_gen

Add --check to verify the committed file is up to date without overwriting it
(used by CI-style verification; the actual test file does its own comparison
and does not rely on this flag).

Router discovery is fully automatic: it resolves through the real `app`
object in `backend/app/main.py` rather than a hardcoded list of route
modules, so it always reflects whatever routers `app.main` actually
registers -- no manual edit needed here when a new domain router lands.
See `_discover_routers()` for how the `_IncludedRouter` quirk (below) is
handled.

Note on `app.routes`: FastAPI wraps each `app.include_router(...)` call in a
lazy `_IncludedRouter` object rather than flattening it into `app.routes`, so
naively iterating `app.routes` only exposes routes declared straight on the
top-level `FastAPI()` instance (e.g. a root `/` route declared with
`@app.get(...)`). `_discover_routers()` below walks `app.routes`, picks out
each `_IncludedRouter`, and pulls the underlying flat `APIRouter` (its
`.original_router`, whose own `.routes` list holds plain `APIRoute` objects)
and its real, fully-resolved mount prefix (`.include_context.prefix`)
straight from the app object -- no re-deriving prefixes by hand, and no
fixed list of modules to keep in sync.
"""
from __future__ import annotations

import argparse
import json
import types
import typing
from pathlib import Path

from fastapi.routing import _IncludedRouter

from app.main import app

SNAPSHOT_PATH = Path(__file__).parent / "route_contract.json"


def _discover_routers() -> list[tuple[object, str]]:
    """Return (router, prefix) pairs in true registration order, resolved
    from the live `app` object instead of a hardcoded module list.

    Iterates `app.routes` (which preserves the exact order `app.include_router(...)`
    calls happened in `backend/app/main.py`) and keeps only the `_IncludedRouter`
    entries -- each one wraps one `include_router(...)` call. For each, `.original_router`
    is the flat `APIRouter` that was passed in, and `.include_context.prefix` is the
    real mount prefix FastAPI resolved for it (parent router prefix + the `prefix=`
    kwarg), so this naturally picks up any future router regardless of what prefix
    it is mounted at.
    """
    return [
        (route.original_router, route.include_context.prefix)
        for route in app.routes
        if isinstance(route, _IncludedRouter)
    ]


# (router, mount prefix) pairs, in true registration order, discovered
# straight from `app.main.app`. Automatically reflects every router
# `app.main` registers -- adding, removing, or renaming a router module in
# `backend/app/main.py` needs no corresponding edit here.
ROUTERS = _discover_routers()

# bare qualname -> set of full "module.QualName" strings seen under that
# bare name. Populated by `_type_name()` as it serializes first-party types;
# checked by `_check_no_first_party_collisions()` after a snapshot is built.
# This is what makes collapsing first-party types to their bare name in
# `_type_name()` safe: if two *distinct* classes (different module) ever
# share a bare name, that is a real loss of fidelity in the snapshot and
# must be surfaced loudly instead of silently conflated.
_FIRST_PARTY_SEEN: dict[str, set[str]] = {}


def _check_no_first_party_collisions() -> None:
    """Raise if `_FIRST_PARTY_SEEN` recorded two different first-party
    classes under the same bare name during the most recent snapshot build.

    Call this right after `build_snapshot()` (both the CLI entrypoint and
    the test suite do). Kept as a separate step rather than folded into
    `_type_name()` itself so a single call site can report *all* collisions
    at once instead of failing on the first one encountered.
    """
    collisions = {
        name: sorted(fulls) for name, fulls in _FIRST_PARTY_SEEN.items() if len(fulls) > 1
    }
    if collisions:
        details = "; ".join(f"{name}: {fulls}" for name, fulls in sorted(collisions.items()))
        raise AssertionError(
            "route_contract_gen._type_name() found first-party classes in "
            "different modules sharing a bare name, which would make the "
            "contract snapshot unable to distinguish them: "
            f"{details}. Give one of them a distinct name, or extend "
            "_type_name() to qualify this specific colliding set."
        )


def _type_name(tp: object) -> str:
    """Stable, address-free string for a type annotation.

    - Builtins (`__module__ == "builtins"`) serialize as their bare name.
    - First-party application classes (`__module__` starting with `app.`)
      serialize as their bare qualname (e.g. `InstallRequest`), *not* their
      module path. The module a request/response model currently lives in
      is an implementation detail, not part of its wire contract -- moving
      it between `app/routes/*.py` files during a handler relocation must
      not change the recorded type string. This is deliberately
      location-independent: see `_check_no_first_party_collisions()` below
      for how a genuine ambiguity (two distinct first-party classes sharing
      a bare name) would be caught instead of silently swallowed.
    - Everything else non-first-party (third-party libraries, stdlib)
      serializes as `module.QualName`, since those modules are not being
      shuffled by this refactor and the extra qualification keeps e.g.
      `pathlib.Path` distinct from some unrelated `Path` class.
    - `typing.Optional[X]` and `X | None` normalize to the same string
      (`Optional[X]`) regardless of which spelling the source used or which
      Python patch version is running.
    - Other generics (e.g. `list[str]`, `dict[str, int]`) render with their
      origin name and recursively-normalized args.
    """
    if tp is None or tp is type(None):
        return "None"
    origin = typing.get_origin(tp)
    if origin is None:
        if isinstance(tp, type):
            if tp.__module__ == "builtins":
                return tp.__name__
            if tp.__module__ == "app" or tp.__module__.startswith("app."):
                full = f"{tp.__module__}.{tp.__qualname__}"
                _FIRST_PARTY_SEEN.setdefault(tp.__qualname__, set()).add(full)
                return tp.__qualname__
            return f"{tp.__module__}.{tp.__qualname__}"
        return str(tp)
    args = typing.get_args(tp)
    if origin is typing.Union or origin is types.UnionType:
        arg_strs = [_type_name(a) for a in args]
        non_none = sorted(a for a in arg_strs if a != "None")
        has_none = "None" in arg_strs
        if has_none and len(non_none) == 1:
            return f"Optional[{non_none[0]}]"
        parts = non_none + (["None"] if has_none else [])
        return f"Union[{', '.join(parts)}]"
    origin_name = getattr(origin, "__name__", str(origin))
    args_str = ", ".join(_type_name(a) for a in args)
    return f"{origin_name}[{args_str}]" if args_str else origin_name


def _params(route) -> list[dict]:
    dependant = route.dependant
    groups = (
        ("path", dependant.path_params),
        ("query", dependant.query_params),
        ("body", dependant.body_params),
        # Not used anywhere in the app today; included so that adding a
        # header/cookie param in the future shows up in the contract instead
        # of silently vanishing.
        ("header", dependant.header_params),
        ("cookie", dependant.cookie_params),
    )
    out = []
    for kind, fields in groups:
        for field in fields:
            out.append(
                {
                    "name": field.name,
                    "kind": kind,
                    "type": _type_name(field.field_info.annotation),
                }
            )
    out.sort(key=lambda p: p["name"])
    return out


def build_snapshot() -> dict:
    """Introspect all registered routers into a JSON-serializable snapshot."""
    entries = []
    for router, prefix in ROUTERS:
        for route in router.routes:
            entries.append(
                {
                    "path": f"{prefix}{route.path}",
                    "method": ",".join(sorted(route.methods)),
                    "handler": route.endpoint.__name__,
                    "params": _params(route),
                    "response_model": (
                        _type_name(route.response_model)
                        if route.response_model is not None
                        else None
                    ),
                    "status_code": route.status_code,
                }
            )
    entries.sort(key=lambda e: (e["path"], e["method"]))
    _check_no_first_party_collisions()
    return {"count": len(entries), "routes": entries}


def to_json(snapshot: dict) -> str:
    return json.dumps(snapshot, indent=2, sort_keys=True) + "\n"


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--check",
        action="store_true",
        help="Exit non-zero if route_contract.json differs from a fresh build, without writing.",
    )
    args = parser.parse_args(argv)

    snapshot = build_snapshot()
    text = to_json(snapshot)

    if args.check:
        current = SNAPSHOT_PATH.read_text() if SNAPSHOT_PATH.exists() else ""
        if current != text:
            print(
                f"{SNAPSHOT_PATH} is stale; run `python -m tests.route_contract_gen` to regenerate."
            )
            raise SystemExit(1)
        print(f"{SNAPSHOT_PATH} is up to date ({snapshot['count']} routes).")
        return

    SNAPSHOT_PATH.write_text(text)
    print(f"Wrote {SNAPSHOT_PATH} with {snapshot['count']} routes.")


if __name__ == "__main__":
    main()
