"""Standalone SynthStrip skull stripping (freesurfer/synthstrip:1.8[-gpu]) as a background job.

SynthStrip 1.8 flags used: ``-i`` ``-o`` ``-m`` ``--no-csf`` ``--model FILE`` ``-b`` ``--gpu``. The image is linux/amd64
only (``--platform linux/amd64``), ENTRYPOINT ``mri_synthstrip``, models under ``/freesurfer/models``.
"""
from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import threading
import tempfile
import time
import urllib.request
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional

from ..core import SubjectPaths
from ..modules.params import mark_params_incomplete, read_params_hash, resolve_params, write_params_sidecar
from .tool_paths import TOOL_PATHS

IMAGE = "freesurfer/synthstrip:1.8"
GPU_IMAGE = "freesurfer/synthstrip:1.8-gpu"
PLATFORM = "linux/amd64"
INFANT_MODEL = "synthstrip.infant.1.pt"
NOCSF_MODEL = "synthstrip.nocsf.1.pt"
MODELS_URL = "https://surfer.nmr.mgh.harvard.edu/docs/synthstrip/requirements/"
INFANT_URL = MODELS_URL + INFANT_MODEL
IMAGE_MODELS_DIR = "/freesurfer/models"
DEFAULT_BORDER = 1.0
JOB_TIMEOUT_S = 3600
FINISHED_JOB_TTL_S = 900.0
LOG_TAIL = 40
MAX_MODEL_BYTES = 500 * 1024 * 1024
_MODEL_LOCK = threading.Lock()  # one paediatric download at a time (shared .part file)


class SynthStripError(Exception):
    """A user-presentable failure (message is safe to show)."""


def gpu_available() -> bool:
    """Require a working NVIDIA driver and at least one GPU, not just an installed CLI."""
    smi = shutil.which("nvidia-smi")
    if not smi:
        return False
    try:
        result = subprocess.run([smi, "--query-gpu=uuid", "--format=csv,noheader"],
                                capture_output=True, text=True, timeout=10)
        return result.returncode == 0 and bool(result.stdout.strip())
    except (OSError, subprocess.SubprocessError):
        return False


def container_user(docker: str) -> tuple[int | None, int | None]:
    """Rootless container root maps to the daemon owner's unprivileged host identity."""
    uid = os.getuid() if hasattr(os, "getuid") else None
    gid = os.getgid() if hasattr(os, "getgid") else None
    result = subprocess.run([docker, "info", "--format", "{{json .SecurityOptions}}"],
                            capture_output=True, text=True, timeout=15)
    if result.returncode != 0:
        raise SynthStripError("Could not check Docker's user mapping. Check that Docker is running.")
    try:
        options = json.loads(result.stdout)
    except (ValueError, TypeError) as exc:
        raise SynthStripError("Could not read Docker's user mapping.") from exc
    if not isinstance(options, list):
        raise SynthStripError("Could not read Docker's user mapping.")
    if any("name=rootless" in str(option).split(",") for option in options):
        return 0, 0
    return uid, gid


def check_output_access(brain: Path, mask: Path) -> None:
    """Test actual host writes without truncating outputs or changing permissions."""
    try:
        with tempfile.TemporaryFile(dir=brain.parent) as probe:
            probe.write(b"meridian")
            probe.flush()
        for output in (brain, mask):
            if output.exists():
                with output.open("r+b"):
                    pass
    except OSError as exc:
        raise SynthStripError("Meridian cannot write the skull-strip outputs. "
                              "Choose a writable subject location in your library.") from exc


def check_container_access(argv: List[str], src: Path, brain: Path, mask: Path) -> None:
    """Check the bind mounts as the inference user before spending time on the model."""
    image_index = argv.index(GPU_IMAGE if GPU_IMAGE in argv else IMAGE)
    script = ("import pathlib,sys,tempfile; "
              "src,brain,mask=map(pathlib.Path,sys.argv[1:]); "
              "src.open('rb').close(); "
              "probe=tempfile.TemporaryFile(dir=brain.parent); probe.write(b'meridian'); probe.close(); "
              "[p.open('r+b').close() for p in (brain,mask) if p.exists()]")
    probe_argv = (argv[:image_index] + ["--entrypoint", "/usr/bin/env", argv[image_index],
                                      "python", "-c", script, str(src), str(brain), str(mask)])
    result = subprocess.run(probe_argv, capture_output=True, text=True, timeout=JOB_TIMEOUT_S)
    if result.returncode != 0:
        raise SynthStripError("Docker cannot access the skull-strip input or output files. "
                              "Check Docker file sharing and subject folder access. "
                              + (result.stderr or result.stdout or "").strip()[-500:])


def _bind(source: Path, readonly: bool = False) -> List[str]:
    if "," in str(source):  # the --mount value is comma-separated
        raise SynthStripError("Paths containing a comma are not supported.")
    return ["--mount", f"type=bind,source={source},target={source}" + (",readonly" if readonly else "")]


def build_argv(docker: str, src: Path, out: Path, mask: Path, *, no_csf: bool = False, paediatric: bool = False,
               border: float = DEFAULT_BORDER, model: str | None = None, model_mount: Path | None = None,
               uid: int | None = None, gid: int | None = None, name: str | None = None,
               use_gpu: bool = False) -> List[str]:
    """Exact ``docker run`` argv. ``model`` is the --model path inside the container; ``model_mount`` is a host
    directory mounted read-only at the same path (only for a model downloaded to the managed tools dir).
    The source folder is mounted read-only and the output folder (``out``'s parent) writable.
    The paediatric model is a no-CSF model, so ``--no-csf`` is omitted when it is selected."""
    argv = [docker, "run", "--rm", "--platform", PLATFORM]
    if name:
        argv += ["--name", name]
    if uid is not None and gid is not None:
        argv += ["-u", f"{uid}:{gid}"]
    if use_gpu:
        argv += ["--gpus", "all"]
    argv += _bind(src.parent, readonly=src.parent != out.parent)
    if out.parent != src.parent:
        argv += _bind(out.parent)
    if model_mount is not None:
        argv += _bind(model_mount, readonly=True)
    argv += [GPU_IMAGE if use_gpu else IMAGE, "-i", str(src), "-o", str(out), "-m", str(mask)]
    if use_gpu:
        argv.append("--gpu")
    if no_csf and not paediatric:
        argv.append("--no-csf")
    if paediatric and model:
        argv += ["--model", model]
    if float(border) != DEFAULT_BORDER:
        argv += ["-b", f"{float(border):g}"]
    return argv


def output_paths(root: Path, src: Path) -> tuple[Path, Path]:
    """Outputs live under the subject's ``processed/skullstrip`` folder, never beside the source."""
    name = src.name
    base = name[:-7] if name.lower().endswith(".nii.gz") else src.stem
    out = SubjectPaths(root.name).skullstrip
    return out / f"{base}_desc-brain.nii.gz", out / f"{base}_desc-brainmask.nii.gz"


def sidecar_dir(root: Path, src: Path) -> Path:
    """Per-source folder holding the ``params.json`` sidecar (one skullstrip folder serves many volumes)."""
    brain, _ = output_paths(root, src)
    return brain.parent / (brain.name[: -len("_desc-brain.nii.gz")] + "_desc-params")


def params_hash(no_csf: bool, paediatric: bool, border: float) -> str:
    return resolve_params("synthstrip", {"params": {"no_csf": no_csf, "paediatric": paediatric, "border": border}}).hash


def outputs_current(root: Path, src: Path, expected_hash: str | None = None) -> bool:
    """True when both outputs exist, are at least as new as the source, and (when ``expected_hash`` is given)
    were produced with the same SynthStrip parameters (sidecar hash; a missing or unfinished sidecar is stale)."""
    outs = output_paths(root, src)
    try:
        if not all(o.exists() and o.stat().st_mtime >= src.stat().st_mtime for o in outs):
            return False
    except OSError:
        return False
    return expected_hash is None or read_params_hash(sidecar_dir(root, src)) == expected_hash


# --- infant model -----------------------------------------------------------------------------------------
def _model_dir() -> Path:
    return TOOL_PATHS.tool_destination("synthstrip")


def image_has_infant_model(docker: str) -> bool:
    """Whether the pulled image already ships the infant weights (argv `ls`; cached beside the models)."""
    marker = _model_dir() / "infant_in_image"
    try:
        return marker.read_text().strip() == "1"
    except OSError:
        pass
    out = subprocess.run([docker, "run", "--rm", "--platform", PLATFORM, "--entrypoint", "ls", IMAGE, IMAGE_MODELS_DIR],
                         capture_output=True, text=True, timeout=120)
    if out.returncode != 0:
        raise SynthStripError("Could not list the SynthStrip models: " + (out.stderr or "").strip()[-200:])
    has = INFANT_MODEL in out.stdout.split()
    try:
        marker.parent.mkdir(parents=True, exist_ok=True)
        marker.write_text("1" if has else "0")
    except OSError:
        pass
    return has


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _write_atomic(path: Path, text: str) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(text)
    os.replace(tmp, path)


def ensure_host_model(name: str) -> Path:
    """Download SynthStrip weights *name* once to the managed tools dir and return the host path.

    No checksum is published, so this is trust-on-first-use: the sha256 of the first download is recorded
    (atomically, from the ``.part`` file before it is moved into place) and every later use must match it."""
    if name not in (INFANT_MODEL, NOCSF_MODEL):
        raise SynthStripError(f"Unknown SynthStrip model: {name}")
    with _MODEL_LOCK:
        directory = _model_dir()
        model, pin = directory / name, directory / (name + ".sha256")
        if not model.exists():
            directory.mkdir(parents=True, exist_ok=True)
            tmp = model.with_suffix(".part")
            try:
                request = urllib.request.Request(MODELS_URL + name, headers={"User-Agent": "Meridian"})
                with urllib.request.urlopen(request, timeout=60) as resp, open(tmp, "wb") as out:
                    if not str(resp.geturl()).startswith("https://"):
                        raise OSError("download was redirected to a non-https URL")
                    size = 0
                    while chunk := resp.read(1 << 20):
                        size += len(chunk)
                        if size > MAX_MODEL_BYTES:
                            raise OSError("download exceeds the 500 MB limit")
                        out.write(chunk)
                if size == 0:
                    raise OSError("empty download")
                _write_atomic(pin, _sha256(tmp))
                os.replace(tmp, model)
            except OSError as exc:
                tmp.unlink(missing_ok=True)
                raise SynthStripError(f"Could not download the SynthStrip model {name}: {exc}")
        elif not pin.exists():
            _write_atomic(pin, _sha256(model))
        if _sha256(model) != pin.read_text().strip():
            raise SynthStripError(f"The SynthStrip model {name} changed since it was first downloaded; delete it to fetch it again.")
        return model


def ensure_infant_model(docker: str) -> tuple[str, Path | None]:
    """Return (model path inside the container, host dir to mount or None). The image's own weights win."""
    if image_has_infant_model(docker):
        return f"{IMAGE_MODELS_DIR}/{INFANT_MODEL}", None
    model = ensure_host_model(INFANT_MODEL)
    return str(model), model.parent


# --- jobs -------------------------------------------------------------------------------------------------
_JOBS: Dict[str, Dict[str, Any]] = {}
_INFLIGHT: Dict[tuple, str] = {}  # (resolved src, options) -> running job id
_LOCK = threading.Lock()
_RUN_SLOT = threading.Semaphore(1)  # one container at a time; later jobs stay "queued"


def _prune() -> None:
    now = time.time()
    for jid in [j for j, v in _JOBS.items() if v.get("finished") and now - v["finished"] > FINISHED_JOB_TTL_S]:
        del _JOBS[jid]


def get_job(job_id: str) -> Optional[Dict[str, Any]]:
    with _LOCK:
        job = _JOBS.get(job_id)
        return dict(job, log=list(job["log"])) if job else None


def _update(job_id: str, **fields: Any) -> None:
    with _LOCK:
        _JOBS[job_id].update(fields)


def _log(job_id: str, text: str) -> None:
    lines = [ln for ln in text.splitlines() if ln.strip()]
    with _LOCK:
        _JOBS[job_id]["log"] = (_JOBS[job_id]["log"] + lines)[-LOG_TAIL:]


def start_job(subject_id: str, root: Path, src: Path, *, docker: str, no_csf: bool, paediatric: bool, border: float,
              run_inline: bool = False) -> Dict[str, Any]:
    """Register a job and run it on a thread. A duplicate request for the same source and options returns the
    job already in flight; outputs already newer than the source are reused, not rerun."""
    brain, mask = output_paths(root, src)
    expected_hash = params_hash(bool(no_csf), bool(paediatric), float(border))
    key = (str(src.resolve()), bool(no_csf), bool(paediatric), float(border))
    job_id = uuid.uuid4().hex
    rel = lambda p: p.relative_to(root).as_posix()  # noqa: E731
    outputs = {"brain": rel(brain), "mask": rel(mask)}
    job: Dict[str, Any] = {"id": job_id, "subject_id": subject_id, "status": "queued", "log": [], "outputs": None,
           "error": None, "finished": None}
    with _LOCK:  # check-and-register is atomic: no duplicate runs, no race with outputs_current
        _prune()
        existing = _INFLIGHT.get(key)
        if existing and existing in _JOBS and not _JOBS[existing]["finished"]:
            return dict(_JOBS[existing], log=list(_JOBS[existing]["log"]))
        _JOBS[job_id] = job
        if outputs_current(root, src, expected_hash):
            job.update(status="done", outputs=outputs, finished=time.time(), log=["Outputs already exist, are newer than the source and match the current parameters; reusing them."])
            return dict(job, log=list(job["log"]))
        _INFLIGHT[key] = job_id

    def work() -> None:
        name = f"meridian-synthstrip-{job_id[:12]}"
        _RUN_SLOT.acquire()
        try:
            _update(job_id, status="running")
            brain.parent.mkdir(parents=True, exist_ok=True)
            check_output_access(brain, mask)
            mark_params_incomplete(sidecar_dir(root, src))
            model = mount = None
            if paediatric:
                model, mount = ensure_infant_model(docker)
            uid, gid = container_user(docker)
            use_gpu = gpu_available()
            _log(job_id, f"Using SynthStrip {'GPU' if use_gpu else 'CPU'} image: {GPU_IMAGE if use_gpu else IMAGE}")
            argv = build_argv(docker, src, brain, mask, no_csf=no_csf, paediatric=paediatric, border=border,
                              model=model, model_mount=mount, uid=uid, gid=gid, name=name, use_gpu=use_gpu)
            check_container_access(argv, src, brain, mask)
            result = subprocess.run(argv, capture_output=True, text=True, timeout=JOB_TIMEOUT_S)
            _log(job_id, (result.stdout or "") + (result.stderr or ""))
            if result.returncode != 0 or not (brain.exists() and mask.exists()):
                raise SynthStripError(f"SynthStrip failed (exit {result.returncode})")
            resolved = resolve_params("synthstrip", {"params": {"no_csf": no_csf, "paediatric": paediatric, "border": border}})
            write_params_sidecar(sidecar_dir(root, src), "synthstrip", resolved, "synthstrip",
                                 GPU_IMAGE if use_gpu else IMAGE, inputs={"source": str(src)})
            _update(job_id, status="done", outputs=outputs, finished=time.time())
        except SynthStripError as exc:
            _update(job_id, status="error", error=str(exc), finished=time.time())
        except subprocess.TimeoutExpired:
            try:  # the docker CLI was killed; the container may not have been
                subprocess.run([docker, "rm", "-f", name], capture_output=True, text=True, timeout=30)
            except (OSError, subprocess.SubprocessError):
                pass
            _update(job_id, status="error", error="SynthStrip timed out", finished=time.time())
        except Exception as exc:  # never leave a job 'running'
            _update(job_id, status="error", error=f"SynthStrip failed: {exc}", finished=time.time())
        finally:
            _RUN_SLOT.release()
            with _LOCK:
                if _INFLIGHT.get(key) == job_id:
                    del _INFLIGHT[key]

    if run_inline:
        work()
    else:
        threading.Thread(target=work, daemon=True).start()
    return get_job(job_id) or job
