# Route-shadowing detector -- complements test_route_contract.py.
#
# The contract test snapshots which routes *exist*; it has a blind spot: it
# cannot tell which route actually serves a request. FastAPI/Starlette match
# routes in registration order, first match wins. If a specific route (e.g.
# `/subjects/{subject_id}/tract-files`) ends up registered *after* a more
# generic pattern that also matches it (e.g. `/subjects/{subject_id}/{x}`),
# the generic route silently swallows every request meant for the specific
# one -- and the contract test still passes, because the specific route still
# "exists" in the app, it's just unreachable.
#
# This test is a *live* invariant, not a snapshot: for every registered
# route, it builds a concrete example path, then asks Starlette's own
# matching logic (reused, not reimplemented) which route would actually
# handle that path+method first. If it isn't the route the example came
# from, that route is shadowed.
from __future__ import annotations

import re

from starlette.convertors import Convertor, FloatConvertor, IntegerConvertor, UUIDConvertor

from tests.route_contract_gen import ROUTERS

# Known, narrowly-scoped exceptions: (shadowed_path, shadowing_path, method)
# triples that are pre-existing and considered benign. Anything not listed
# here still fails the test. Keep this empty unless a real, reviewed
# collision is found -- see the report for this task.
KNOWN_SHADOW_ALLOWLIST: set[tuple[str, str, str]] = set()


def _concrete_value(convertor: Convertor) -> str:
    """A plausible, slash-free literal for one `{param}` placeholder, picked
    from the param's own Starlette convertor so int-typed params get an int
    literal and everything else (str, UUID, path, ...) gets a str literal.
    None of these can ever contain '/', which would change match semantics.
    """
    if isinstance(convertor, IntegerConvertor):
        return "1"
    if isinstance(convertor, FloatConvertor):
        return "1.0"
    if isinstance(convertor, UUIDConvertor):
        return "00000000-0000-0000-0000-000000000000"
    # StringConvertor and PathConvertor (and anything else): "x" is valid
    # for both and is guaranteed not to contain a slash.
    return "x"


def _concrete_path(route) -> str:
    """Fill every `{param}` placeholder in route.path_format with a
    plausible literal. path_format (unlike path) has convertor annotations
    like `{x:path}` already stripped back down to `{x}`, so straight string
    substitution is safe and unambiguous.
    """
    path = route.path_format
    for name, convertor in route.param_convertors.items():
        path = path.replace("{" + name + "}", _concrete_value(convertor))
    return path


class _Entry:
    """One route, in true registration order, with its path pattern
    re-anchored to include its mount prefix."""

    __slots__ = ("index", "route", "prefix", "methods", "regex", "full_pattern")

    def __init__(self, index: int, route, prefix: str):
        self.index = index
        self.route = route
        self.prefix = prefix
        self.methods = frozenset(route.methods)
        self.full_pattern = f"{prefix}{route.path_format}"
        # route.path_regex is Starlette's own compiled matcher for
        # route.path (relative to the router, no mount prefix). It is
        # authoritative for how Starlette actually matches -- reuse it
        # instead of hand-rolling a path-template-to-regex converter.
        # Since the prefix is a plain literal (e.g. "/api"), splice it in
        # place of the leading '^' rather than reimplementing compile_path.
        pattern_text = route.path_regex.pattern
        assert pattern_text.startswith("^"), pattern_text
        self.regex = re.compile("^" + re.escape(prefix) + pattern_text[1:])


def _build_ordered_entries(routers_with_prefix) -> list[_Entry]:
    """Flatten (router, prefix) pairs into the exact order Starlette tries
    routes in at runtime.

    Reuses route_contract_gen.ROUTERS as the source of truth for "true
    registration order": that module already solved the problem that
    `app.include_router(...)` wraps each router in a lazy `_IncludedRouter`,
    so naive iteration of `app.routes` does not yield the underlying
    `APIRoute` objects in order. Walking each router's own flat `.routes`
    list, in the same (router, prefix) sequence as the `app.include_router`
    calls in app/main.py, reproduces the real order without reinventing
    that resolution.
    """
    entries = []
    for router, prefix in routers_with_prefix:
        for route in router.routes:
            entries.append(_Entry(len(entries), route, prefix))
    return entries


def _first_match_index(entries: list[_Entry], method: str, concrete_path: str) -> int | None:
    for entry in entries:
        if method in entry.methods and entry.regex.match(concrete_path):
            return entry.index
    return None


def find_shadows(routers_with_prefix):
    """Returns (shadow_failures, duplicate_failures).

    Each failure is (shadowed_entry, shadowing_entry, method, concrete_path).
    A "duplicate" failure is the special case where the shadowed and
    shadowing routes have the exact same path pattern (a route registered
    twice) rather than one merely being a more generic pattern than the
    other.
    """
    entries = _build_ordered_entries(routers_with_prefix)
    shadow_failures = []
    duplicate_failures = []

    for entry in entries:
        concrete_path = f"{entry.prefix}{_concrete_path(entry.route)}"
        for method in entry.methods:
            first = _first_match_index(entries, method, concrete_path)
            if first is None or first == entry.index:
                # No match found is unexpected (an entry should always
                # match its own generated example) but not this function's
                # concern to assert on; the caller's test will surface it
                # as a shadow-less pass either way. first == entry.index
                # means this route is reachable for this method: not shadowed.
                continue
            shadowing = entries[first]
            item = (entry, shadowing, method, concrete_path)
            if shadowing.full_pattern == entry.full_pattern:
                duplicate_failures.append(item)
            else:
                shadow_failures.append(item)

    return shadow_failures, duplicate_failures


def _format_failure(shadowed: _Entry, shadowing: _Entry, method: str, concrete_path: str) -> str:
    return (
        f"{method} {shadowed.full_pattern} (handler "
        f"{shadowed.route.endpoint.__qualname__}, registration index "
        f"{shadowed.index}) is shadowed by {method} {shadowing.full_pattern} "
        f"(handler {shadowing.route.endpoint.__qualname__}, registration "
        f"index {shadowing.index}): both match concrete path {concrete_path!r} "
        f"and the shadowing route is registered first, so the shadowed "
        f"route can never be reached at runtime."
    )


def test_no_route_shadowing():
    shadow_failures, duplicate_failures = find_shadows(ROUTERS)

    # Drop anything explicitly allowlisted as a known, reviewed, benign
    # collision (see KNOWN_SHADOW_ALLOWLIST above).
    def _allowlisted(shadowed: _Entry, shadowing: _Entry, method: str) -> bool:
        return (shadowed.full_pattern, shadowing.full_pattern, method) in KNOWN_SHADOW_ALLOWLIST

    shadow_failures = [
        f for f in shadow_failures if not _allowlisted(f[0], f[1], f[2])
    ]
    duplicate_failures = [
        f for f in duplicate_failures if not _allowlisted(f[0], f[1], f[2])
    ]

    if not shadow_failures and not duplicate_failures:
        return

    lines = ["Route shadowing detected (a route is registered but unreachable):"]
    for shadowed, shadowing, method, concrete_path in duplicate_failures:
        lines.append(
            "  [duplicate registration] "
            + _format_failure(shadowed, shadowing, method, concrete_path)
        )
    for shadowed, shadowing, method, concrete_path in shadow_failures:
        lines.append("  [shadowed] " + _format_failure(shadowed, shadowing, method, concrete_path))
    lines.append(
        "Fix by reordering route registration (more specific routes must be "
        "registered before more generic ones that overlap them), or if this "
        "is a reviewed, intentional, benign collision, add it to "
        "KNOWN_SHADOW_ALLOWLIST in backend/tests/test_route_shadowing.py "
        "with a comment explaining why."
    )
    raise AssertionError("\n".join(lines))


if __name__ == "__main__":
    # Proof that the detector works: build a throwaway app where a generic
    # route is registered *before* a specific one that it would shadow, and
    # confirm find_shadows() flags it. This does not touch backend/app/ --
    # it is a standalone scratch scenario for manual verification only.
    from fastapi import APIRouter

    demo_router = APIRouter()

    @demo_router.get("/subjects/{subject_id}/{rest}")
    def catch_all(subject_id: str, rest: str):
        return {"generic": True}

    @demo_router.get("/subjects/{subject_id}/tract-files")
    def tract_files(subject_id: str):
        return {"specific": True}

    demo_shadows, demo_dupes = find_shadows([(demo_router, "/api")])
    print(f"shadow_failures: {len(demo_shadows)}")
    for shadowed, shadowing, method, concrete_path in demo_shadows:
        print("  " + _format_failure(shadowed, shadowing, method, concrete_path))
    print(f"duplicate_failures: {len(demo_dupes)}")

    assert len(demo_shadows) == 1, "detector failed to flag the generic-before-specific demo route"
    assert demo_shadows[0][0].route.endpoint is tract_files
    assert demo_shadows[0][1].route.endpoint is catch_all
    print("OK: detector correctly flagged the specific route as shadowed by the generic one.")
