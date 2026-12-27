import importlib.util
import json
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "check_coverage_floor.py"
spec = importlib.util.spec_from_file_location("check_coverage_floor", SCRIPT)
cf = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cf)


def _pytest_report(tmp_path, pct):
    p = tmp_path / "coverage.json"
    p.write_text(json.dumps({"totals": {"percent_covered": pct}}))
    return p


def _vitest_report(tmp_path, pct):
    p = tmp_path / "coverage-summary.json"
    p.write_text(json.dumps({"total": {"lines": {"pct": pct}}}))
    return p


def _floor(tmp_path, text):
    p = tmp_path / ".coverage-floor"
    p.write_text(text)
    return p


def test_reads_pytest_cov_format(tmp_path):
    assert cf.read_total(_pytest_report(tmp_path, 41.237)) == pytest.approx(41.237)


def test_reads_vitest_summary_format(tmp_path):
    assert cf.read_total(_vitest_report(tmp_path, 12.5)) == pytest.approx(12.5)


def test_below_floor_fails(tmp_path, capsys):
    rc = cf.main([str(_pytest_report(tmp_path, 40.0)), str(_floor(tmp_path, "41.2"))])
    assert rc == 1
    assert "40.0% < floor 41.2%" in capsys.readouterr().out


def test_equal_floor_passes(tmp_path):
    assert cf.main([str(_pytest_report(tmp_path, 41.2)), str(_floor(tmp_path, "41.2"))]) == 0


def test_above_floor_suggests_raise(tmp_path, capsys):
    rc = cf.main([str(_vitest_report(tmp_path, 50.0)), str(_floor(tmp_path, "41.2"))])
    assert rc == 0
    assert "raise floor to 50.0" in capsys.readouterr().out


def test_floor_with_whitespace(tmp_path):
    assert cf.main([str(_pytest_report(tmp_path, 41.2)), str(_floor(tmp_path, " 41.2\n"))]) == 0


def test_missing_report_fails(tmp_path, capsys):
    rc = cf.main([str(tmp_path / "nope.json"), str(_floor(tmp_path, "10"))])
    assert rc == 2
    assert "report not found" in capsys.readouterr().out


def test_garbage_floor_fails(tmp_path, capsys):
    rc = cf.main([str(_pytest_report(tmp_path, 50.0)), str(_floor(tmp_path, "abc"))])
    assert rc == 2
    assert "invalid floor" in capsys.readouterr().out


def test_unknown_format_fails(tmp_path, capsys):
    p = tmp_path / "x.json"
    p.write_text("{}")
    assert cf.main([str(p), str(_floor(tmp_path, "10"))]) == 2
    assert "unknown coverage report format" in capsys.readouterr().out


def test_writes_step_summary(tmp_path, monkeypatch):
    summary = tmp_path / "summary.md"
    monkeypatch.setenv("GITHUB_STEP_SUMMARY", str(summary))
    cf.main([str(_pytest_report(tmp_path, 42.0)), str(_floor(tmp_path, "41.2"))])
    assert "42.0% (floor 41.2%)" in summary.read_text()


def test_step_summary_label_uses_dir_name(tmp_path, monkeypatch):
    summary = tmp_path / "summary.md"
    monkeypatch.setenv("GITHUB_STEP_SUMMARY", str(summary))

    # Create backend subdirectory with floor file
    backend_dir = tmp_path / "backend"
    backend_dir.mkdir()

    # Create coverage report in tmp_path
    report = _pytest_report(tmp_path, 42.0)

    # Create floor file in backend subdirectory
    floor = backend_dir / ".coverage-floor"
    floor.write_text("41.2")

    # Change to backend directory and call with relative path
    monkeypatch.chdir(backend_dir)
    rc = cf.main([str(report), ".coverage-floor"])

    assert rc == 0
    assert "Coverage backend:" in summary.read_text()
