"""Shared fixtures for Meridian backend tests."""

import os
import shutil
import subprocess
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
import nibabel as nib
import pytest
from fastapi.testclient import TestClient


@pytest.fixture(autouse=True)
def isolated_app_state(tmp_path, monkeypatch):
    """Tests never read or write the user's settings/library configuration."""
    from app.paths import AppPaths
    from app.services.settings import settings_store
    from app.services.library import library_service
    from app.services import run_history
    from app.services.tool_paths import TOOL_PATHS
    import app.core as core

    resources = tmp_path / "resources"
    resources.mkdir()
    library = tmp_path / "library"
    library.mkdir()
    paths = AppPaths(resources, tmp_path / "state", library)
    monkeypatch.setattr(settings_store, "path", paths.settings_file)
    monkeypatch.setattr(settings_store, "legacy_path", None)
    monkeypatch.setattr(library_service, "paths", paths)
    monkeypatch.setattr(library_service, "active_root", library)
    monkeypatch.setattr(core, "LOG_DIR", paths.logs / "runs")
    monkeypatch.setattr(run_history, "history_file", lambda: paths.state / "runs.jsonl")
    # frozen dataclass: swap the AppPaths by hand and restore afterwards
    original_app_paths = TOOL_PATHS.app_paths
    object.__setattr__(TOOL_PATHS, "app_paths", paths)
    yield paths
    object.__setattr__(TOOL_PATHS, "app_paths", original_app_paths)


@pytest.fixture(autouse=True)
def clean_run_state():
    """Clear module-level run registries (cancel flags, procs) around every test."""
    import app.core as core

    def _clear():
        for reg in (core.RUN_CANCEL, core.RUN_MODULE_SKIP, core.ACTIVE_PROCS, core.DOCKER_CONTAINERS):
            reg.clear()

    _clear()
    yield
    _clear()


@pytest.fixture
def data_root(tmp_path, monkeypatch):
    """Isolated DATA_ROOT with two pre-created subject dirs."""
    monkeypatch.setattr("app.core.DATA_ROOT", tmp_path)
    for sid in ("subj-001", "subj-002"):
        (tmp_path / sid / f"sub-{sid}").mkdir(parents=True)
    return tmp_path


@pytest.fixture
def legacy_matrix_files(monkeypatch):
    """Longitudinal connectivity reads on-demand matrices; serve legacy
    ``processed/connectivity/<atlas>/<method>/matrix.csv`` fixtures through the same seam."""
    from fastapi import HTTPException
    from app.routes import longitudinal as lg

    def fake_compute(sp, atlas, method, **kw):
        p = sp.processed / "connectivity" / atlas / method / "matrix.csv"
        if not p.exists():
            raise HTTPException(status_code=404, detail="no matrix")
        return p

    def fake_atlases(sp):
        base = sp.processed / "connectivity"
        if not base.is_dir():
            return []
        return sorted(d.name for d in base.iterdir() if d.is_dir() and (d / "count" / "matrix.csv").exists())

    monkeypatch.setattr(lg, "_compute_tck_matrix", fake_compute)
    monkeypatch.setattr(lg, "discover_atlas_ids", fake_atlases)


@pytest.fixture
def client(data_root):
    from app.main import app
    return TestClient(app, base_url="http://127.0.0.1")


# ---------------------------------------------------------------------------
# Synthetic data builders
# ---------------------------------------------------------------------------

def make_segmentation(subject_dir, label_ids, voxel_counts, zooms=(1.0, 1.0, 1.0)):
    """Write a minimal NIfTI segmentation to subject_dir/processed/segmentations/."""
    seg_dir = subject_dir / "processed" / "segmentations"
    seg_dir.mkdir(parents=True, exist_ok=True)
    total = sum(voxel_counts)
    side = int(np.ceil(total ** (1 / 3))) + 1
    data = np.zeros((side, side, side), dtype=np.int32)
    idx = 0
    for lid, count in zip(label_ids, voxel_counts):
        for _ in range(count):
            z = idx // (side * side)
            y = (idx % (side * side)) // side
            x = idx % side
            if z < side:
                data[x, y, z] = lid
            idx += 1
    affine = np.diag([*zooms, 1.0])
    img = nib.Nifti1Image(data, affine)
    nib.save(img, str(seg_dir / "synthseg_parc.nii.gz"))


def make_patient(client, patient_id, timepoints):
    """POST /api/patients with given timepoints, assert success."""
    r = client.post("/api/patients", json={
        "patient_id": patient_id,
        "timepoints": timepoints,
    })
    assert r.status_code == 200, f"Failed to create patient: {r.text}"
    return r.json()


# ---------------------------------------------------------------------------
# fake_exec: intercepts every external process spawn
# ---------------------------------------------------------------------------

@dataclass
class Call:
    cmd: list
    cwd: "str | None" = None
    env: "dict | None" = None

    @property
    def line(self) -> str:
        return " ".join(self.cmd)


def _touch(path: Path) -> None:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.name.endswith((".nii", ".nii.gz")):
        nib.save(nib.Nifti1Image(np.zeros((2, 2, 2), dtype=np.float32), np.eye(4)), str(path))
    else:
        path.touch()


@dataclass
class _Script:
    match: str
    returncode: int = 0
    stdout: str = ""
    creates: list = field(default_factory=list)


class FakeExec:
    """Records subprocess calls; scripts return codes, stdout and created files."""

    def __init__(self):
        self.calls: list = []
        self.strict = False
        self.which_missing: set = {"nvidia-smi"}
        self._scripts: list = []

    # -- configuration ------------------------------------------------------
    def script(self, match, *, returncode=0, stdout="", creates=()):
        self._scripts.append(_Script(match, returncode, stdout, list(creates)))

    def set_gpu(self, on: bool) -> None:
        if on:
            self.which_missing.discard("nvidia-smi")
            self.script("info --format", stdout='{"nvidia":{"path":"nvidia-container-runtime"},"runc":{}}')
        else:
            self.which_missing.add("nvidia-smi")

    # -- inspection -----------------------------------------------------------
    def find(self, substr):
        return [c for c in self.calls if substr in c.line]

    def assert_called(self, substr):
        found = self.find(substr)
        if not found:
            lines = [c.line for c in self.calls]
            raise AssertionError(f"no call matching {substr!r}; calls: {lines}")
        return found[0]

    def assert_not_called(self, substr):
        found = self.find(substr)
        if found:
            raise AssertionError(f"unexpected call(s) matching {substr!r}: {[c.line for c in found]}")

    # -- internals ------------------------------------------------------------
    def _record(self, args, cwd=None, env=None):
        if isinstance(args, (str, bytes, os.PathLike)):
            args = [args]
        call = Call([str(a) for a in args], str(cwd) if cwd is not None else None, env)
        self.calls.append(call)
        script = None
        for sc in reversed(self._scripts):
            if sc.match in call.line:
                script = sc
                break
        if script is None:
            if self.strict:
                raise AssertionError(f"unscripted command in strict mode: {call.line}")
            script = _Script("")
        for path in script.creates:
            _touch(path)
        return call, script


class _FakePopen:
    def __init__(self, fake, args, **kwargs):
        import io
        self.args = args
        call, script = fake._record(args, kwargs.get("cwd"), kwargs.get("env"))
        self.returncode = None
        self._final = script.returncode
        self._out = script.stdout
        self.pid = 4242 + len(fake.calls)
        self.stdout = io.StringIO(script.stdout)
        self.stderr = None
        self.stdin = None

    def wait(self, timeout=None):
        self.returncode = self._final
        return self.returncode

    def poll(self):
        return self.returncode

    def communicate(self, input=None, timeout=None):
        out = self.stdout.read()
        self.wait()
        return out, ""

    def terminate(self):
        self.returncode = -15

    def kill(self):
        self.returncode = -9

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.wait()
        return False


@pytest.fixture
def fake_exec(monkeypatch):
    fake = FakeExec()

    def popen(args, *a, **kw):
        return _FakePopen(fake, args, **kw)

    def run(args, *a, check=False, capture_output=False, text=None, **kw):
        _, sc = fake._record(args, kw.get("cwd"), kw.get("env"))
        if check and sc.returncode != 0:
            raise subprocess.CalledProcessError(sc.returncode, args, sc.stdout, "")
        out = sc.stdout if (capture_output or kw.get("stdout") is not None) else None
        return subprocess.CompletedProcess(args, sc.returncode, out, "" if capture_output else None)

    def call(args, *a, **kw):
        return fake._record(args, kw.get("cwd"), kw.get("env"))[1].returncode

    def check_call(args, *a, **kw):
        sc = fake._record(args, kw.get("cwd"), kw.get("env"))[1]
        if sc.returncode != 0:
            raise subprocess.CalledProcessError(sc.returncode, args)
        return 0

    def check_output(args, *a, **kw):
        sc = fake._record(args, kw.get("cwd"), kw.get("env"))[1]
        if sc.returncode != 0:
            raise subprocess.CalledProcessError(sc.returncode, args, sc.stdout)
        return sc.stdout

    def os_system(cmd):
        raise AssertionError(f"os.system must not be used in modules: {cmd!r}")

    def which(name, *a, **kw):
        return None if name in fake.which_missing else f"/usr/bin/{name}"

    monkeypatch.setattr(subprocess, "Popen", popen)
    monkeypatch.setattr(subprocess, "run", run)
    monkeypatch.setattr(subprocess, "call", call)
    monkeypatch.setattr(subprocess, "check_call", check_call)
    monkeypatch.setattr(subprocess, "check_output", check_output)
    monkeypatch.setattr(os, "system", os_system)
    monkeypatch.setattr(shutil, "which", which)
    # Hermetic: never discover a real Docker Desktop install when `docker` is "missing" from PATH
    from app.services import dependency_install as _di
    monkeypatch.setattr(_di, "resolve_installed_binary", lambda key: None)
    monkeypatch.setattr(os, "killpg", lambda *a, **k: None)
    monkeypatch.setattr(os, "getpgid", lambda pid: pid)
    return fake


# ---------------------------------------------------------------------------
# fake_subject: synthetic BIDS subject on disk
# ---------------------------------------------------------------------------

@dataclass
class FakeSubject:
    """Synthetic subject ``subj-001`` under ``data_root``.

    Pre-created: sub-subj-001/anat/sub-subj-001_T1w.nii.gz, dwi/ (4x4x4x7 nii.gz +
    .bval/.bvec/.json) and processed/{preprocessing,tracts,connectivity,
    segmentations,transformations}/.

    Rel paths (via ``add_nifti``) satisfying SubjectPaths discovery globs:
      structural_preproc: any ``**/sub-subj-001*-preproc_T1w.nii.gz``,
        e.g. ``processed/preprocessing/sub-subj-001_desc-preproc_T1w.nii.gz``
      preproc_dwi: any ``**/sub-subj-001*-preproc_dwi.nii.gz``,
        e.g. ``processed/preprocessing/sub-subj-001_desc-preproc_dwi.nii.gz``
      fod_file: ``**/*ss3t_param-fod_label-WM_dwimap*.gz`` or ``**/*wmFODmtnormed_ss3tcsd*.gz``,
        e.g. ``processed/reconstruction/sub-subj-001_model-ss3t_param-fod_label-WM_dwimap.nii.gz``
    """

    id: str
    root: Path
    paths: object

    def add_nifti(self, rel, shape=(4, 4, 4), data=None) -> Path:
        path = self.root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        arr = np.zeros(shape, dtype=np.float32) if data is None else np.asarray(data)
        nib.save(nib.Nifti1Image(arr, np.eye(4)), str(path))
        return path

    def add_tck(self, rel, n_streamlines: int = 2) -> Path:
        path = self.root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        pts = []
        for i in range(n_streamlines):
            pts += [[float(i), 0.0, 0.0], [float(i), 1.0, 0.0], [float(i), 2.0, 0.0]]
            pts.append([np.nan] * 3)  # streamline delimiter
        pts.append([np.inf] * 3)  # EOF marker
        body = np.asarray(pts, dtype="<f4").tobytes()

        def header(offset):
            return (
                "mrtrix tracks\n"
                "datatype: Float32LE\n"
                f"count: {n_streamlines}\n"
                f"file: . {offset}\n"
                "END\n"
            ).encode()

        offset = len(header(0))
        offset = len(header(offset))  # digit count may change; recompute once
        path.write_bytes(header(offset) + body)
        return path


@pytest.fixture
def fake_subject(data_root):
    from app.core import SubjectPaths

    sid = "subj-001"
    root = data_root / sid
    subj = FakeSubject(sid, root, SubjectPaths(sid))
    subj.add_nifti(f"sub-{sid}/anat/sub-{sid}_T1w.nii.gz")
    dwi = subj.add_nifti(f"sub-{sid}/dwi/sub-{sid}_dwi.nii.gz", shape=(4, 4, 4, 7))
    stem = dwi.name[: -len(".nii.gz")]
    (dwi.parent / f"{stem}.bval").write_text("0 1000 1000 1000 1000 1000 1000\n")
    (dwi.parent / f"{stem}.bvec").write_text(
        "\n".join(" ".join(["0"] + ["1"] * 6) for _ in range(3)) + "\n"
    )
    (dwi.parent / f"{stem}.json").write_text("{}")
    for d in ("preprocessing", "tracts", "connectivity", "segmentations", "transformations"):
        (root / "processed" / d).mkdir(parents=True, exist_ok=True)
    return subj
