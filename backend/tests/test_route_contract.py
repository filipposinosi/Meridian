# Route-surface safety net for the routes/main.py split. If this test fails on an
# intentional route change, regenerate the snapshot with:
#   cd backend && python -m tests.route_contract_gen
import json

from tests.route_contract_gen import ROUTERS, SNAPSHOT_PATH, build_snapshot


def _index(routes):
    return {(r["path"], r["method"]): r for r in routes}


def test_measured_route_count_matches_registered_routers():
    """Guards against a router silently stopping being included in the app."""
    measured = sum(len(router.routes) for router, _prefix in ROUTERS)
    snapshot = build_snapshot()
    assert snapshot["count"] == measured
    assert len(snapshot["routes"]) == measured


def test_route_contract_matches_snapshot():
    assert SNAPSHOT_PATH.exists(), (
        f"{SNAPSHOT_PATH} is missing. Generate it with: "
        "cd backend && python -m tests.route_contract_gen"
    )

    live = build_snapshot()
    committed = json.loads(SNAPSHOT_PATH.read_text())

    live_index = _index(live["routes"])
    committed_index = _index(committed["routes"])

    live_keys = set(live_index)
    committed_keys = set(committed_index)

    added = sorted(live_keys - committed_keys)
    removed = sorted(committed_keys - live_keys)
    modified = sorted(
        key
        for key in (live_keys & committed_keys)
        if live_index[key] != committed_index[key]
    )

    if not (added or removed or modified):
        return

    lines = ["Route contract mismatch vs backend/tests/route_contract.json:"]
    if added:
        lines.append("  Added routes (in app, not in snapshot):")
        lines.extend(f"    + {method} {path}" for path, method in added)
    if removed:
        lines.append("  Removed routes (in snapshot, not in app):")
        lines.extend(f"    - {method} {path}" for path, method in removed)
    if modified:
        lines.append("  Modified routes:")
        for path, method in modified:
            lines.append(f"    ~ {method} {path}")
            lines.append(f"        before: {committed_index[(path, method)]}")
            lines.append(f"        after:  {live_index[(path, method)]}")
    lines.append(
        "If this change is intentional, regenerate with: "
        "cd backend && python -m tests.route_contract_gen"
    )
    raise AssertionError("\n".join(lines))
