#!/usr/bin/env python3
"""Coverage ratchet: fail if total line coverage drops below the committed floor.

Usage: check_coverage_floor.py <report.json> <floor-file>
Reads pytest-cov JSON ({"totals": {"percent_covered"}}) or Vitest json-summary
({"total": {"lines": {"pct"}}}). Exit 0 ok, 1 below floor, 2 bad input.
"""
import json
import os
import sys
from pathlib import Path

RAISE_MARGIN = 0.5  # suggest raising the floor once coverage beats it by this much


def read_total(report_path: Path) -> float:
    data = json.loads(report_path.read_text())
    if "totals" in data:
        return float(data["totals"]["percent_covered"])
    if "total" in data:
        return float(data["total"]["lines"]["pct"])
    raise ValueError("unknown coverage report format")


def main(argv: list[str]) -> int:
    report, floor_file = Path(argv[0]), Path(argv[1])
    if not report.is_file():
        print(f"coverage report not found: {report} (did the tests crash?)")
        return 2
    try:
        total = read_total(report)
    except (ValueError, KeyError, json.JSONDecodeError) as exc:
        print(f"unknown coverage report format: {report} ({exc})")
        return 2
    try:
        floor = float(floor_file.read_text().strip())
    except (OSError, ValueError) as exc:
        print(f"invalid floor file {floor_file}: {exc}")
        return 2

    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a") as fh:
            fh.write(f"Coverage {floor_file.resolve().parent.name}: {total:.1f}% (floor {floor:.1f}%)\n")

    if total < floor:
        print(f"coverage {total:.1f}% < floor {floor:.1f}%")
        return 1
    print(f"coverage {total:.1f}% >= floor {floor:.1f}%")
    if total >= floor + RAISE_MARGIN:
        print(f"raise floor to {int(total * 10) / 10:.1f} in {floor_file}")
    return 0


if __name__ == "__main__":
    if len(sys.argv) != 3:
        print(__doc__)
        sys.exit(2)
    sys.exit(main(sys.argv[1:]))
