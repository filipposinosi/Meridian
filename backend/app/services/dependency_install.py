"""Managed optional-dependency installation.

Every mutable checkout and environment is created below the application state
root.  Source-tree tools remain readable through ``TOOL_PATHS`` but are never
updated by this installer.
"""
from __future__ import annotations

import hashlib
import http.cookiejar
import os
import platform
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
import zipfile
from pathlib import Path
from typing import Any, Sequence, cast

from .tool_paths import TOOL_PATHS


DEP_INSTALL_LOCK = threading.Lock()
DEP_INSTALL_STATUS: dict[str, dict[str, Any]] = {}

# A stalled git/pip/docker call must not hold the install thread and env lock forever.
COMMAND_TIMEOUT_S = 4 * 3600

_ENV_LOCKS_GUARD = threading.Lock()
_ENV_LOCKS: dict[str, threading.Lock] = {}


def _env_lock(name: str) -> threading.Lock:
    # ponytail: in-process per-env lock; needs a file lock if installs ever span processes
    with _ENV_LOCKS_GUARD:
        return _ENV_LOCKS.setdefault(name, threading.Lock())


def _status_error(dep_key: str, message: str) -> None:
    with DEP_INSTALL_LOCK:
        status = DEP_INSTALL_STATUS.setdefault(dep_key, {"logs": []})
        status.update(status="error", error_msg=message)
        status.setdefault("logs", []).append(message)


def _progress(dep_key: str, progress: int, message: str | None = None) -> None:
    with DEP_INSTALL_LOCK:
        status = DEP_INSTALL_STATUS.setdefault(dep_key, {"logs": []})
        status["progress"] = progress
        if message:
            status.setdefault("logs", []).append(message)


def _stream_command(
    dep_key: str,
    argv: Sequence[str | os.PathLike[str]],
    *,
    max_progress: int = 80,
    env: dict[str, str] | None = None,
    timeout: float | None = COMMAND_TIMEOUT_S,
) -> int:
    command = [os.fspath(part) for part in argv]
    with DEP_INSTALL_LOCK:
        DEP_INSTALL_STATUS[dep_key]["logs"].append(f"Executing: {shlex.join(command)}")
    process = subprocess.Popen(
        command,
        shell=False,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        bufsize=1,
        env=env or os.environ.copy(),
    )

    def read_output(pipe, prefix: str) -> None:
        if pipe is None:
            return
        for raw_line in pipe:
            line = raw_line.strip()
            if line:
                with DEP_INSTALL_LOCK:
                    current = DEP_INSTALL_STATUS[dep_key]["progress"]
                _progress(dep_key, min(max_progress, current + 2), f"{prefix}{line}")

    readers = [
        threading.Thread(target=read_output, args=(process.stdout, "")),
        threading.Thread(target=read_output, args=(process.stderr, "[STDERR] ")),
    ]
    for reader in readers:
        reader.start()
    timed_out = False
    try:
        process.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        timed_out = True
        process.kill()
        process.wait()
    for reader in readers:
        reader.join()
    with DEP_INSTALL_LOCK:
        if timed_out:
            DEP_INSTALL_STATUS[dep_key]["logs"].append(f"Command timed out after {int(timeout or 0)} s and was killed")
        DEP_INSTALL_STATUS[dep_key]["logs"].append(
            f"Command completed with exit code: {process.returncode}"
        )
    return process.returncode if not timed_out else (process.returncode or 124)


def uv_binary() -> str | None:
    """``uv`` shipped in the backend venv wins over whatever happens to be on PATH."""
    bundled = Path(sys.executable).parent / ("uv.exe" if os.name == "nt" else "uv")
    if bundled.is_file() and os.access(bundled, os.X_OK):
        return str(bundled)
    return shutil.which("uv")


def git_problem() -> str | None:
    """Actionable message when a usable ``git`` is missing (else None)."""
    git = shutil.which("git")
    hint = ("git is required for this install. On macOS run `xcode-select --install`; "
            "on Linux install it with your package manager (e.g. `sudo apt install git`).")
    if not git:
        return hint
    if platform.system() == "Darwin":
        try:
            probe = subprocess.run([git, "--version"], capture_output=True, text=True, timeout=10)
        except (OSError, subprocess.SubprocessError):
            return hint
        if probe.returncode != 0:  # /usr/bin/git shim without the Command Line Tools
            return hint
    return None


def _install_spec(command: str) -> list[str]:
    """Parse a constant pip install specification without shell evaluation."""
    parts = shlex.split(command)
    for prefix in (["uv", "pip", "install"], ["pip", "install"]):
        if parts[: len(prefix)] == prefix:
            return parts[len(prefix) :]
    raise ValueError(f"Unsupported pip install command: {command}")


def _matching_interpreter(version: str | None) -> str | None:
    """Find a real host interpreter; never return a frozen app executable."""
    candidates: list[str] = []
    if version:
        candidates.extend([f"python{version}", f"python{version[0]}"])
    candidates.append("python3")
    if not getattr(sys, "frozen", False):
        candidates.insert(0, sys.executable)
    seen: set[str] = set()
    for candidate in candidates:
        resolved = candidate if os.path.isabs(candidate) else shutil.which(candidate)
        if not resolved or resolved in seen:
            continue
        seen.add(resolved)
        if getattr(sys, "frozen", False) and Path(resolved).resolve() == Path(sys.executable).resolve():
            continue
        try:
            result = subprocess.run(
                [resolved, "-c", "import sys; print(f'{sys.version_info.major}.{sys.version_info.minor}')"],
                shell=False, capture_output=True, text=True, timeout=5,
            )
        except Exception:
            continue
        if result.returncode == 0 and (not version or result.stdout.strip() == version):
            return resolved
    return None


def _host_machine() -> str:
    """Real CPU architecture; ``platform.machine()`` reports x86_64 for a Rosetta process on Apple Silicon."""
    machine = platform.machine()
    if platform.system() == "Darwin" and machine != "arm64":
        try:
            out = subprocess.run(["sysctl", "-n", "hw.optional.arm64"], capture_output=True, text=True, timeout=5)
            if out.returncode == 0 and out.stdout.strip() == "1":
                return "arm64"
        except (OSError, subprocess.SubprocessError):
            pass
    return machine


def uv_python_request(version: str | None, system: str | None = None, machine: str | None = None) -> str | None:
    """Pin uv to the host architecture on Apple Silicon.

    ``uv venv --python 3.11`` happily picks an already-installed x86_64 CPython
    (running under Rosetta, 10-50x slower scientific imports) over a native one.
    """
    if version and (system or platform.system()) == "Darwin" and (machine or _host_machine()) == "arm64":
        return f"cpython-{version}-macos-aarch64-none"
    return version


def _ensure_environment(dep_key: str, name: str, version: str | None, uv: str | None) -> Path | None:
    destination = TOOL_PATHS.environment_destination(name)
    python = destination / "bin" / "python"
    try:
        if TOOL_PATHS.reset_incomplete_environment(name):  # half-installed: start from scratch
            _progress(dep_key, 12, f"Removed incomplete environment at {destination}")
    except ValueError as exc:
        _status_error(dep_key, str(exc))
        return None
    TOOL_PATHS.begin_environment_install(name)  # callers end it (finally); sentinel stays until marked complete
    if python.exists():
        return destination
    destination.parent.mkdir(parents=True, exist_ok=True)
    if uv:
        argv = [uv, "venv"]
        if version:
            argv += ["--python", uv_python_request(version) or version]
        argv.append(str(destination))
    else:
        interpreter = _matching_interpreter(version)
        if interpreter is None:
            detail = f"Python {version}" if version else "a real Python interpreter"
            _status_error(dep_key, f"uv is unavailable and {detail} could not be resolved for venv creation")
            return None
        argv = [interpreter, "-m", "venv", str(destination)]
    _progress(dep_key, 15, f"Creating managed environment at {destination}")
    venv_env = os.environ.copy()
    if uv:  # uv provisions a managed CPython 3.10/3.11 on demand; an inherited "never" would break that
        venv_env["UV_PYTHON_DOWNLOADS"] = "automatic"
    if _stream_command(dep_key, argv, max_progress=20, env=venv_env) != 0 or not python.exists():
        _status_error(dep_key, f"Failed to create managed environment at {destination}")
        return None
    TOOL_PATHS.begin_environment_install(name)  # venv directory exists now: write the sentinel
    return destination


def _pip_install(dep_key: str, environment: Path, specs: list[str], uv: str | None, *, env=None, progress=80) -> int:
    python = environment / "bin" / "python"
    # An extracted offline bundle (<state>/offline/wheels) supplies wheels for
    # machines without internet; it is only an extra source, never --no-index.
    wheels = TOOL_PATHS.app_paths.state / "offline" / "wheels"
    links = ["--find-links", str(wheels)] if wheels.is_dir() else []
    argv = [uv, "pip", "install", "--python", str(python), *links, *specs] if uv else [str(python), "-m", "pip", "install", *links, *specs]
    if uv and platform.system() == "Linux":
        # PyPI's Linux torch wheel targets the newest CUDA and refuses older drivers
        # ("NVIDIA driver on your system is too old"); let uv pick the wheel matching the
        # installed driver (CPU wheel when there is no GPU). Env var: older uv ignores it.
        env = dict(os.environ if env is None else env)
        env.setdefault("UV_TORCH_BACKEND", "auto")
    return _stream_command(dep_key, argv, max_progress=progress, env=env)


def _install_pip(dep_key: str, dep: dict[str, Any]) -> bool:
    uv = uv_binary()
    with _env_lock(dep_key):
        try:
            environment = _ensure_environment(dep_key, dep_key, dep.get("python_version"), uv)
            if environment is None:
                return False
            specs = _install_spec(dep["install_command"])
            install_env = os.environ.copy()
            install_env.update({str(k): str(v) for k, v in (dep.get("install_env") or {}).items()})
            _progress(dep_key, 20, f"Installing {dep['name']} into {environment}")
            rc = _pip_install(dep_key, environment, specs, uv, env=install_env)
        finally:
            TOOL_PATHS.end_environment_install(dep_key)
    if rc:
        _status_error(dep_key, f"Installation failed with exit code {rc}")
        return False
    TOOL_PATHS.mark_environment_complete(dep_key)
    return True


SYNTHSEG_REQUIRED_MODELS = ("synthseg_2.0.h5", "synthseg_parc_2.0.h5")

# Benjamin Billot's replacement archive, SynthSeg issue #114, comment 3542056924.
SYNTHSEG_MODELS_URL = "https://mitprod-my.sharepoint.com/:u:/g/personal/bbillot_mit_edu/Ebqxo6YgUmBJkOML0m8NSXgBrhaHG7iqClFXRXPinS6FGw?e=DzKf1p&download=1"
SYNTHSEG_MODELS_SHA256 = "9368746076acb3132b176f7e0ea7d2894d8df6cc28dd3d7a89415b9b4f5ddebd"
SYNTHSEG_MODELS = (*SYNTHSEG_REQUIRED_MODELS, "synthseg_robust_2.0.h5", "synthseg_qc_2.0.h5")


def _download_synthseg_models(dep_key: str, models: Path) -> None:
    with tempfile.TemporaryDirectory(dir=models) as tmp:
        archive = Path(tmp) / "SynthSeg_models.zip"
        _download(dep_key, SYNTHSEG_MODELS_URL, archive, start=95, end=99)
        digest = hashlib.sha256()
        with archive.open("rb") as stream:
            for block in iter(lambda: stream.read(1024 * 1024), b""):
                digest.update(block)
        if digest.hexdigest() != SYNTHSEG_MODELS_SHA256:
            raise ValueError("MIT SynthSeg archive checksum mismatch")
        with zipfile.ZipFile(archive) as bundle:
            for name in SYNTHSEG_MODELS:
                if (models / name).is_file():
                    continue
                with bundle.open(f"SynthSeg_models/{name}") as src, (Path(tmp) / name).open("wb") as dst:
                    shutil.copyfileobj(src, dst)
        for name in SYNTHSEG_MODELS:
            staged = Path(tmp) / name
            if staged.exists():
                staged.replace(models / name)


def _install_synthseg_models(dep_key: str, target: Path) -> bool:
    """Prefer local weights, falling back to the official MIT archive."""
    sources = [TOOL_PATHS.installed_tool("synthseg_models")]
    recon_all = resolve_installed_binary("freesurfer")
    if recon_all:
        sources.append(Path(recon_all).resolve().parent.parent / "models")
    model_target = target / "models"
    model_target.mkdir(parents=True, exist_ok=True)
    for source in filter(None, sources):
        for model in source.glob("synthseg_*.h5"):
            destination = model_target / model.name
            if not destination.exists():
                shutil.copy2(model, destination)
    missing = [name for name in SYNTHSEG_REQUIRED_MODELS if not (model_target / name).is_file()]
    if missing:
        try:
            _download_synthseg_models(dep_key, model_target)
        except (OSError, ValueError, zipfile.BadZipFile, KeyError) as exc:
            _status_error(
                dep_key,
                f"SynthSeg model weights missing: {', '.join(missing)}. MIT download failed ({exc}). "
                "Unzip the archive linked at https://github.com/BBillot/SynthSeg/issues/114#issuecomment-3542056924 "
                f"and copy the .h5 files into {TOOL_PATHS.tool_destination('synthseg_models')}, then reinstall SynthSeg.",
            )
            return False
    return True


def _pin_checkout(dep_key: str, checkout: Path, git_ref: str) -> bool:
    _progress(dep_key, 25, f"Pinning {checkout} to {git_ref}")
    for argv in (
        ["git", "-C", str(checkout), "fetch", "--depth", "1", "origin", git_ref],
        ["git", "-C", str(checkout), "checkout", "--detach", git_ref],
    ):
        if _stream_command(dep_key, argv, max_progress=70):
            _status_error(dep_key, f"Failed to pin checkout to {git_ref}")
            return False
    return True


def _install_git(dep_key: str, dep: dict[str, Any]) -> bool:
    git_url = dep["git_url"]
    problem = git_problem()
    if problem:
        _status_error(dep_key, problem)
        return False
    repo_name = git_url.rstrip("/").split("/")[-1].removesuffix(".git")
    target = TOOL_PATHS.tool_destination(repo_name)
    target.parent.mkdir(parents=True, exist_ok=True)
    git_ref = dep.get("git_ref")
    if target.is_dir() and not any(target.iterdir()):  # empty leftover: retry the clone instead of skipping it
        target.rmdir()
    if target.exists() and not git_ref:
        _progress(dep_key, 20, f"Updating managed checkout {target}")
        rc = _stream_command(dep_key, ["git", "-C", str(target), "pull", "--ff-only"], max_progress=70)
        if rc:
            _progress(dep_key, 30, "git pull failed; continuing with the existing managed checkout")
    elif not target.exists():
        # Clone beside the target and rename atomically: a failed clone never leaves a half-checkout
        # that later passes the "already installed" probes.
        staging = target.with_name(f"{target.name}.partial")
        shutil.rmtree(staging, ignore_errors=True)
        _progress(dep_key, 10, f"Cloning {git_url} into {target}")
        if _stream_command(dep_key, ["git", "clone", "--depth", "1", git_url, str(staging)], max_progress=70):
            shutil.rmtree(staging, ignore_errors=True)
            _status_error(dep_key, "git clone failed")
            return False
        if git_ref and not _pin_checkout(dep_key, staging, git_ref):
            shutil.rmtree(staging, ignore_errors=True)
            return False
        os.replace(staging, target)
    elif git_ref and not _pin_checkout(dep_key, target, git_ref):
        return False

    patches = TOOL_PATHS.app_paths.resources / "backend" / "app" / "patches"
    patch_map = {"synthsr": ("synthsr_predict_command_line.py", "scripts/predict_command_line.py")}
    if dep_key in patch_map:
        source_name, relative_target = patch_map[dep_key]
        source = patches / source_name
        if source.exists():
            destination = target / relative_target
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(source, destination)

    env_name = "ml" if dep_key in {"synthseg", "synthsr"} else dep_key
    uv = uv_binary()
    with _env_lock(env_name):
        try:
            environment = _ensure_environment(dep_key, env_name, dep.get("python_version"), uv)
            if environment is None:
                return False
            packages = list(dep.get("pip_packages") or [])
            if packages:
                _progress(dep_key, 40, f"Installing {', '.join(packages)} into {environment}")
                if _pip_install(dep_key, environment, packages, uv, progress=80):
                    _status_error(dep_key, "Failed to install Python packages")
                    return False
            extras = {"synthsr": patches / "synthsr_requirements.txt", "synthseg": patches / "synthseg_requirements.txt"}
            extra = extras.get(dep_key)
            # Upstream SynthSR/SynthSeg requirements pin TF 2.0-era wheels (absl-py 0.9.0) that do not
            # build on Python 3.11; the patched requirements below replace them.
            upstream = () if extra and extra.exists() else (target / "requirements.txt", target / "requirements-dev.txt")
            for requirements in upstream:
                if requirements.exists() and _pip_install(dep_key, environment, ["-r", str(requirements)], uv, progress=85):
                    if requirements.name == "requirements.txt":
                        _status_error(dep_key, "Failed to install required upstream requirements")
                        return False
                    _progress(dep_key, 85, f"[WARN] {requirements.name} installation failed; continuing")
            if extra and extra.exists():
                # ponytail: TF pinned to the keras==2.12.0 in the patched requirements; SynthSR/SynthSeg use the Keras 2 API.
                # The requirements files must not list bare `tensorflow`: it has no macOS arm64 wheel before 2.13.
                tensorflow = "tensorflow-macos==2.12.0" if platform.system().lower() == "darwin" else "tensorflow==2.12.0"
                if _pip_install(dep_key, environment, ["-r", str(extra), tensorflow], uv, progress=95):
                    _status_error(dep_key, "Failed to install ML requirements")
                    return False
            TOOL_PATHS.mark_environment_complete(env_name)
        finally:
            TOOL_PATHS.end_environment_install(env_name)

    if dep_key == "synthseg" and not _install_synthseg_models(dep_key, target):
        return False
    if dep.get("docker_image"):
        docker = docker_cli()
        if not docker:
            _status_error(dep_key, "Docker is required. Install Docker first (Settings > Dependencies).")
            return False
        _progress(dep_key, 90, f"Pulling the {dep['docker_image']} image ({dep.get('size_estimate', '')})")
        if _stream_command(dep_key, [docker, "pull", dep["docker_image"]], max_progress=95):
            _status_error(dep_key, f"Failed to pull the {dep['docker_image']} image. Start Docker, then retry.")
            return False
    if dep.get("config_key"):
        TOOL_PATHS.save_tool_config({dep["config_key"]: str(target)})
    return True


# ---------------------------------------------------------------------------
# One-click installers (Docker, FreeSurfer) -- macOS and Linux only
# ---------------------------------------------------------------------------
DOCKER_MAC_URLS = {
    "arm64": "https://desktop.docker.com/mac/main/arm64/Docker.dmg",
    "amd64": "https://desktop.docker.com/mac/main/amd64/Docker.dmg",
}
DOCKER_TEAM_ID = "9BNGXNYG3Q"
DOCKER_GPG_URL = "https://download.docker.com/linux/ubuntu/gpg"
DOCKER_GPG_FINGERPRINT = "9DC858229FC7DD38854AE2D88D81803C0EBFCD88"
DOCKER_UBUNTU_CODENAMES = {"jammy", "noble", "oracular", "plucky", "questing"}
DOCKER_APT_ARCHES = {"amd64", "arm64", "armhf", "s390x", "ppc64el"}
DOCKER_LINUX_MANUAL = "Install manually: https://docs.docker.com/engine/install/"
FREESURFER_BASE_URL = "https://surfer.nmr.mgh.harvard.edu/pub/dist/freesurfer/8.2.0/"
FREESURFER_VERSION = "8.2.0"


class UnsupportedPlatform(Exception):
    """Raised when no official installer exists for this OS/architecture."""


def docker_dmg_url(machine: str) -> str:
    machine = machine.lower()
    if machine in ("arm64", "aarch64"):
        return DOCKER_MAC_URLS["arm64"]
    if machine in ("x86_64", "amd64"):
        return DOCKER_MAC_URLS["amd64"]
    raise UnsupportedPlatform(f"Unsupported macOS architecture: {machine}")


def linux_is_debian_like(os_release: str) -> bool:
    """Parse /etc/os-release text; True for Debian/Ubuntu and derivatives."""
    ids: set[str] = set()
    for line in os_release.splitlines():
        key, _, value = line.partition("=")
        if key in ("ID", "ID_LIKE"):
            ids.update(value.strip().strip('"').lower().split())
    return bool(ids & {"debian", "ubuntu"})


def freesurfer_asset(system: str, machine: str, debian_like: bool = False, ubuntu_version: str | None = None) -> str:
    """Return the official 8.2.0 file name for this platform.

    8.2.0 release ships arm64 and x86_64 macOS packages; Linux x86_64 Ubuntu only.
    """
    system, machine = system.lower(), machine.lower()
    if system == "darwin":
        if machine not in ("arm64", "aarch64", "x86_64", "amd64"):
            raise UnsupportedPlatform(f"Unsupported macOS architecture: {machine}")
        # arm64 on Apple Silicon, x86_64 on Intel
        if machine in ("arm64", "aarch64"):
            return f"freesurfer-macOS-darwin_arm64-{FREESURFER_VERSION}.pkg"
        return f"freesurfer-macOS-darwin_x86_64-{FREESURFER_VERSION}.pkg"
    if system == "linux":
        if machine not in ("x86_64", "amd64"):
            raise UnsupportedPlatform(f"FreeSurfer {FREESURFER_VERSION} has no official Linux build for {machine}")
        if not debian_like:
            raise UnsupportedPlatform(f"FreeSurfer {FREESURFER_VERSION} on Linux requires Ubuntu; other distributions are not officially supported")
        # Ubuntu 24+ uses ubuntu24 deb, Ubuntu 22/23 uses ubuntu22 deb
        if ubuntu_version:
            major = int(ubuntu_version.split(".")[0])
            if major >= 24:
                return f"freesurfer_ubuntu24-{FREESURFER_VERSION}_amd64.deb"
            elif major >= 22:
                return f"freesurfer_ubuntu22-{FREESURFER_VERSION}_amd64.deb"
            else:
                raise UnsupportedPlatform(f"FreeSurfer {FREESURFER_VERSION} requires Ubuntu 22.04 or newer; you have {ubuntu_version}")
        # Fallback if version not detected: assume ubuntu22
        return f"freesurfer_ubuntu22-{FREESURFER_VERSION}_amd64.deb"
    raise UnsupportedPlatform("One-click install is only supported on macOS and Linux")


def applescript_admin_argv(shell_command: str) -> list[str]:
    """Build an osascript argv running a fixed shell command as administrator."""
    escaped = shell_command.replace("\\", "\\\\").replace('"', '\\"')
    return ["osascript", "-e", f'do shell script "{escaped}" with administrator privileges']


def resolve_installed_binary(dep_key: str) -> Path | None:
    """Locate docker / recon-all when they are installed but not on PATH."""
    if dep_key == "docker":
        for candidate in (
            Path("/Applications/Docker.app/Contents/Resources/bin/docker"),
            Path("/usr/local/bin/docker"),
        ):
            if candidate.exists():
                return candidate
        return None
    if dep_key == "freesurfer":
        homes: list[Path] = []
        if os.environ.get("FREESURFER_HOME"):
            homes.append(Path(os.environ["FREESURFER_HOME"]))
        try:
            configured = TOOL_PATHS.read_tool_config().get("freesurfer_home")
        except Exception:
            configured = None
        if configured:
            homes.append(Path(str(configured)))
        homes.append(TOOL_PATHS.tool_destination("freesurfer"))
        # Look for installed FreeSurfer in standard locations
        try:
            for app_home in sorted(Path("/Applications/freesurfer").glob("*"), reverse=True):
                if app_home.is_dir():
                    homes.append(app_home)
        except OSError:
            pass
        try:
            for usr_home in sorted(Path("/usr/local/freesurfer").glob("*"), reverse=True):
                if usr_home.is_dir():
                    homes.append(usr_home)
        except OSError:
            pass
        for home in homes:
            candidate = home / "bin" / "recon-all"
            if candidate.exists():
                return candidate
    return None


def _log(dep_key: str, message: str) -> None:
    with DEP_INSTALL_LOCK:
        DEP_INSTALL_STATUS[dep_key]["logs"].append(message)


def _download(dep_key: str, url: str, destination: Path, *, start: int = 0, end: int = 70) -> None:
    """Stream ``url`` (https only) to ``destination``; progress maps to [start, end]."""
    if not url.startswith("https://"):
        raise ValueError("Only https downloads are allowed")
    _progress(dep_key, start, f"Downloading {url}")
    request = urllib.request.Request(url, headers={"User-Agent": "Meridian"})
    received = 0
    last_pct = -1
    # SharePoint sets an access cookie before redirecting to the ZIP. Keep it local to this request.
    if url == SYNTHSEG_MODELS_URL:
        opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
        response = opener.open(request, timeout=60)
    else:
        response = urllib.request.urlopen(request, timeout=60)
    with response, open(destination, "wb") as out:
        total = int(response.headers.get("Content-Length") or 0)
        while True:
            chunk = response.read(1024 * 1024)
            if not chunk:
                break
            out.write(chunk)
            received += len(chunk)
            if total:
                pct = int(received * 100 / total)
                if pct != last_pct:
                    last_pct = pct
                    _progress(
                        dep_key,
                        start + (end - start) * pct // 100,
                        f"Downloaded {received / 1e6:.0f} / {total / 1e6:.0f} MB ({pct}%)" if pct % 5 == 0 else None,
                    )
    if total and received != total:
        raise IOError(f"Incomplete download: {received} of {total} bytes")
    if received == 0:
        raise IOError("Download produced an empty file")
    with open(destination, "rb") as fh:
        head = fh.read(512).lstrip().lower()
    if head.startswith((b"<!doctype", b"<html", b"<?xml")):
        raise IOError("Download returned a web page instead of a file")
    _progress(dep_key, end, f"Download complete ({received / 1e6:.0f} MB)")


def _run_admin(dep_key: str, shell_command: str, *, max_progress: int) -> int:
    return _stream_command(dep_key, applescript_admin_argv(shell_command), max_progress=max_progress)


def parse_team_identifier(codesign_output: str) -> str | None:
    """Extract ``TeamIdentifier=`` from ``codesign -dv --verbose=4`` output."""
    match = re.search(r"^TeamIdentifier=(\S+)\s*$", codesign_output, re.MULTILINE)
    return match.group(1) if match else None


def verify_docker_app(dep_key: str, app: Path) -> str | None:
    """Verify signature and Team ID of a mounted Docker.app; return an error or None."""
    try:
        verify = subprocess.run(["codesign", "--verify", "--deep", "--strict", str(app)],
                                capture_output=True, text=True, timeout=300)
        if verify.returncode != 0:
            return f"Docker.app code signature is invalid: {verify.stderr.strip()[:300]}"
        info = subprocess.run(["codesign", "-dv", "--verbose=4", str(app)],
                              capture_output=True, text=True, timeout=60)
    except (OSError, subprocess.TimeoutExpired) as exc:
        return f"Could not verify Docker.app signature: {exc}"
    team = parse_team_identifier(info.stderr + info.stdout)
    if team != DOCKER_TEAM_ID:
        return f"Docker.app is not signed by Docker Inc. (Team ID {team!r}, expected {DOCKER_TEAM_ID}); aborting."
    _progress(dep_key, 68, f"Verified Docker.app signature (Team ID {team})")
    # spctl is advisory: Gatekeeper assessment of a mounted read-only image is not reliable everywhere.
    try:
        gk = subprocess.run(["spctl", "--assess", "--type", "execute", str(app)],
                            capture_output=True, text=True, timeout=120)
        _progress(dep_key, 69, "Gatekeeper assessment passed" if gk.returncode == 0
                  else f"Gatekeeper assessment inconclusive: {gk.stderr.strip()[:200]}")
    except (OSError, subprocess.TimeoutExpired):
        pass
    return None


DOCKER_APP = Path("/Applications/Docker.app")
DOCKER_APP_BIN = DOCKER_APP / "Contents" / "Resources" / "bin"
DOCKER_DAEMON_TIMEOUT = 180.0
DOCKER_DAEMON_POLL = 3.0
DOCKER_DECLINED = "Administrator permission was declined, so Docker was not installed. Press Retry and approve the password prompt."
DOCKER_LICENCE = ("Docker Desktop is open but waiting for you: accept its licence agreement and first-run prompts "
                  "(privileged helper), then press Retry.")
DOCKER_NO_DAEMON = ("The Docker daemon did not start within 3 minutes. Open Docker Desktop, check that it reports "
                    "'running', then press Retry.")


def _set_phase(dep_key: str, phase: str | None) -> None:
    with DEP_INSTALL_LOCK:
        DEP_INSTALL_STATUS.setdefault(dep_key, {"logs": []})["phase"] = phase


def docker_cli() -> str | None:
    """The docker binary, also when Docker Desktop is installed but its CLI is not on PATH yet."""
    found = shutil.which("docker")
    if found:
        return found
    located = resolve_installed_binary("docker")
    return str(located) if located else None


def docker_exe() -> str:
    """argv[0] for launching docker: bare ``docker`` when on PATH, else the resolved fallback path."""
    if shutil.which("docker"):
        return "docker"
    return docker_cli() or "docker"


def _ensure_docker_on_path() -> None:
    if shutil.which("docker") is None and DOCKER_APP_BIN.is_dir():
        os.environ["PATH"] = f"{DOCKER_APP_BIN}{os.pathsep}{os.environ.get('PATH', '')}"


def docker_daemon_probe(binary: str | None = None) -> tuple[bool, str]:
    """``docker info`` (argv); returns (daemon reachable, stderr tail)."""
    binary = binary or docker_cli()
    if not binary:
        return False, "docker CLI not found"
    try:
        out = subprocess.run([binary, "info", "--format", "{{.ServerVersion}}"],
                             capture_output=True, text=True, timeout=15)
    except (OSError, subprocess.SubprocessError) as exc:
        return False, str(exc)
    return out.returncode == 0, (out.stderr or "").strip()[-300:]


def _wait_for_docker(dep_key: str) -> bool:
    """Poll the daemon until it answers; distinct 'waiting_daemon' phase and clear failure messages."""
    _ensure_docker_on_path()
    _set_phase(dep_key, "waiting_daemon")
    _progress(dep_key, 92, "Waiting for Docker to start")
    deadline = time.monotonic() + DOCKER_DAEMON_TIMEOUT
    err = ""
    while True:
        ok, err = docker_daemon_probe()
        if ok:
            _progress(dep_key, 98, "Docker daemon is running")
            return True
        if "permission denied" in err.lower():
            # Daemon is up; only group membership is missing (Linux). _final_hint explains the fix.
            _progress(dep_key, 98, "Docker daemon is running (your user cannot reach it yet)")
            return True
        if time.monotonic() >= deadline:
            break
        time.sleep(DOCKER_DAEMON_POLL)
    _status_error(dep_key, DOCKER_LICENCE if re.search(r"licen[cs]e|agreement|eula", err, re.I) else DOCKER_NO_DAEMON)
    return False


def _launch_docker_app(dep_key: str) -> bool:
    _progress(dep_key, 90, "Launching Docker Desktop")
    if _stream_command(dep_key, ["open", "-a", "Docker"], max_progress=92):
        _status_error(dep_key, "Docker Desktop could not be opened. Open it from Applications, then press Retry.")
        return False
    return True


def _admin_declined(dep_key: str) -> bool:
    with DEP_INSTALL_LOCK:
        tail = " ".join(DEP_INSTALL_STATUS[dep_key]["logs"][-6:])
    return bool(re.search(r"User canceled|\(-128\)", tail))


def _install_docker_mac(dep_key: str, workdir: Path) -> bool:
    if DOCKER_APP.exists():
        _progress(dep_key, 60, "Docker.app is already in /Applications; skipping the download")
        return _launch_docker_app(dep_key) and _wait_for_docker(dep_key)
    dmg = workdir / "Docker.dmg"
    mountpoint = workdir / "mnt"
    mountpoint.mkdir(exist_ok=True)
    url = docker_dmg_url(_host_machine())
    mounted = False
    for attempt in (1, 2):
        _download(dep_key, url, dmg, end=60)
        # -noverify: skip hdiutil's embedded checksum pass (it raises md5/CRC errors on a Docker.dmg that
        # Docker re-publishes in place); integrity is covered by the length check and the codesign/Team ID check.
        if not _stream_command(dep_key, ["hdiutil", "attach", "-nobrowse", "-noverify", "-noautoopen", "-readonly",
                                         "-mountpoint", mountpoint, dmg], max_progress=65):
            mounted = True
            break
        if attempt == 1:
            _progress(dep_key, 60, "Docker.dmg could not be mounted; downloading it again")
            dmg.unlink(missing_ok=True)
    if not mounted:
        _status_error(dep_key, "Failed to mount Docker.dmg")
        return False
    try:
        source = mountpoint / "Docker.app"
        if not source.exists():
            _status_error(dep_key, "Docker.app not found inside the disk image")
            return False
        problem = verify_docker_app(dep_key, source)
        if problem:
            _status_error(dep_key, problem)
            return False
        _progress(dep_key, 70, "Copying Docker.app to /Applications")
        if _stream_command(dep_key, ["ditto", source, str(DOCKER_APP)], max_progress=80):
            _progress(dep_key, 80, "Permission denied; requesting administrator privileges")
            command = f"ditto {shlex.quote(str(source))} {shlex.quote(str(DOCKER_APP))}"
            if _run_admin(dep_key, command, max_progress=88):
                _status_error(dep_key, DOCKER_DECLINED if _admin_declined(dep_key)
                              else "Failed to copy Docker.app to /Applications")
                return False
    finally:
        _stream_command(dep_key, ["hdiutil", "detach", "-force", mountpoint], max_progress=90)
    return _launch_docker_app(dep_key) and _wait_for_docker(dep_key)


def _start_docker_thread() -> None:
    """Start an installed Docker Desktop (macOS) and wait for the daemon; same status channel as installs."""
    key = "docker"
    try:
        ok = (platform.system() == "Darwin" and DOCKER_APP.exists()
              and _launch_docker_app(key) and _wait_for_docker(key))
        if not ok:
            if DEP_INSTALL_STATUS[key].get("status") != "error":
                _status_error(key, "Start Docker Desktop manually from Applications (or `sudo systemctl start docker` on Linux).")
            return
        with DEP_INSTALL_LOCK:
            DEP_INSTALL_STATUS[key].update(status="completed", progress=100, error_msg=None, phase=None)
            DEP_INSTALL_STATUS[key]["logs"].append("Docker is running")
    except Exception as exc:
        _status_error(key, f"Error: {exc}")


def _os_release_fields(os_release: str) -> dict[str, str]:
    fields: dict[str, str] = {}
    for line in os_release.splitlines():
        key, _, value = line.partition("=")
        fields[key.strip()] = value.strip().strip('"')
    return fields


def docker_ubuntu_params(os_release: str, dpkg_arch: str) -> tuple[str, str]:
    """Validate (codename, arch) for Docker's Ubuntu apt repository; raise UnsupportedPlatform."""
    fields = _os_release_fields(os_release)
    if fields.get("ID") != "ubuntu":
        raise UnsupportedPlatform("Automatic Docker install on Linux supports Ubuntu only")
    try:
        major, minor = (int(x) for x in fields.get("VERSION_ID", "").split(".")[:2])
    except ValueError:
        raise UnsupportedPlatform("Could not determine the Ubuntu version")
    if (major, minor) < (22, 4):
        raise UnsupportedPlatform("Automatic Docker install requires Ubuntu 22.04 or newer")
    codename = fields.get("VERSION_CODENAME", "")
    if codename not in DOCKER_UBUNTU_CODENAMES:
        raise UnsupportedPlatform(f"Unsupported Ubuntu release: {codename or 'unknown'}")
    arch = dpkg_arch.strip()
    if arch not in DOCKER_APT_ARCHES:
        raise UnsupportedPlatform(f"Unsupported architecture: {arch or 'unknown'}")
    return codename, arch


def docker_ubuntu_install_script(codename: str, arch: str) -> str:
    """Fixed privileged script; only allowlisted codename/arch are interpolated."""
    if codename not in DOCKER_UBUNTU_CODENAMES or arch not in DOCKER_APT_ARCHES:
        raise ValueError("codename/arch not allowlisted")
    return f"""#!/bin/sh
set -eu
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y ca-certificates curl gnupg
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
curl -fsSL {DOCKER_GPG_URL} -o "$tmp/docker.asc"
fpr=$(gpg --show-keys --with-colons "$tmp/docker.asc" | awk -F: '/^fpr:/ {{print $10; exit}}')
if [ "$fpr" != "{DOCKER_GPG_FINGERPRINT}" ]; then
  echo "Docker GPG key fingerprint mismatch: $fpr" >&2
  exit 1
fi
install -m 0755 -d /etc/apt/keyrings
install -m 0644 "$tmp/docker.asc" /etc/apt/keyrings/docker.asc
cat > /etc/apt/sources.list.d/docker.sources <<'DOCKER_SOURCES'
Types: deb
URIs: https://download.docker.com/linux/ubuntu
Suites: {codename}
Components: stable
Architectures: {arch}
Signed-By: /etc/apt/keyrings/docker.asc
DOCKER_SOURCES
apt-get update
apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
"""


def _install_docker_linux(dep_key: str, workdir: Path) -> bool:
    if shutil.which("pkexec") is None:
        _status_error(dep_key, "pkexec is not available. " + DOCKER_LINUX_MANUAL)
        return False
    try:
        os_release = Path("/etc/os-release").read_text()
        arch_proc = subprocess.run(["dpkg", "--print-architecture"], capture_output=True, text=True, timeout=10)
        codename, arch = docker_ubuntu_params(os_release, arch_proc.stdout)
    except UnsupportedPlatform as exc:
        _status_error(dep_key, f"{exc}. {DOCKER_LINUX_MANUAL}")
        return False
    except (OSError, subprocess.TimeoutExpired):
        _status_error(dep_key, "Could not detect the platform. " + DOCKER_LINUX_MANUAL)
        return False
    script_dir = Path(tempfile.mkdtemp(prefix="meridian-docker-"))  # mode 0700, owned by the user
    try:
        script = script_dir / "install-docker.sh"
        fd = os.open(script, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o500)
        with os.fdopen(fd, "w") as fh:
            fh.write(docker_ubuntu_install_script(codename, arch))
        _progress(dep_key, 10, "Installing Docker from the official apt repository (a password prompt will appear)")
        if _stream_command(dep_key, ["pkexec", "/bin/sh", script], max_progress=88):
            _status_error(dep_key, "Docker installation failed (the administrator prompt may have been declined)")
            return False
    finally:
        shutil.rmtree(script_dir, ignore_errors=True)
    return _wait_for_docker(dep_key)


def _install_freesurfer(dep_key: str, workdir: Path) -> bool:
    system = platform.system().lower()
    debian_like = False
    ubuntu_version = None
    if system == "linux":
        try:
            os_release = Path("/etc/os-release").read_text()
            debian_like = linux_is_debian_like(os_release)
            # Extract VERSION_ID for Ubuntu version detection
            for line in os_release.splitlines():
                key, _, value = line.partition("=")
                if key == "VERSION_ID":
                    ubuntu_version = value.strip().strip('"')
                    break
        except OSError:
            pass
        # Validate Linux platform
        if not debian_like:
            _status_error(dep_key, "FreeSurfer on Linux requires Ubuntu; other distributions are not supported. Install manually from https://surfer.nmr.mgh.harvard.edu/pub/dist/freesurfer/8.2.0/")
            return False
        if platform.machine().lower() not in ("x86_64", "amd64"):
            _status_error(dep_key, "FreeSurfer on Linux requires x86_64 architecture. Install manually from https://surfer.nmr.mgh.harvard.edu/pub/dist/freesurfer/8.2.0/")
            return False
    asset = freesurfer_asset(system, platform.machine(), debian_like, ubuntu_version)
    archive = workdir / asset
    _download(dep_key, FREESURFER_BASE_URL + asset, archive, end=60)
    if system == "darwin":
        _progress(dep_key, 65, "Installing package (administrator password required)")
        if _run_admin(dep_key, f"installer -pkg {shlex.quote(str(archive))} -target /", max_progress=88):
            _status_error(dep_key, "FreeSurfer package installation failed")
            return False
        # Detect installation directory via glob; pick newest version if multiple exist
        homes = sorted(Path("/Applications/freesurfer").glob("*/bin/recon-all"), reverse=True)
        if not homes:
            _status_error(dep_key, "recon-all not found under /Applications/freesurfer after installation")
            return False
        home = homes[0].parent.parent
    else:
        # Linux: install .deb package
        if shutil.which("pkexec") is None:
            _status_error(dep_key, "pkexec is not available. Install manually with: sudo apt-get install -y ./" + asset)
            return False
        _progress(dep_key, 65, "Installing package (administrator password required)")
        if _stream_command(dep_key, ["pkexec", "apt-get", "install", "-y", str(archive)], max_progress=88):
            _status_error(dep_key, "FreeSurfer package installation failed")
            return False
        # Detect installation directory via glob; pick newest version if multiple exist
        homes = sorted(Path("/usr/local/freesurfer").glob("*/bin/recon-all"), reverse=True)
        if not homes:
            _status_error(dep_key, "recon-all not found under /usr/local/freesurfer after installation")
            return False
        home = homes[0].parent.parent
    if not (home / "bin" / "recon-all").exists():
        _status_error(dep_key, f"recon-all not found under {home} after installation")
        return False
    os.environ["FREESURFER_HOME"] = str(home)
    os.environ["PATH"] = f"{home / 'bin'}{os.pathsep}{os.environ.get('PATH', '')}"
    TOOL_PATHS.save_tool_config({"freesurfer_home": str(home)})
    return True


def _install_installer(dep_key: str, dep: dict[str, Any]) -> bool:
    system = platform.system().lower()
    if system not in ("darwin", "linux"):
        _status_error(dep_key, "One-click install is not supported on this OS; follow the manual instructions.")
        return False
    # Multi-GB installers are staged under the state dir, not /tmp (often a small tmpfs).
    stage_root = TOOL_PATHS.app_paths.state / "tmp"
    stage_root.mkdir(parents=True, exist_ok=True)
    workdir = Path(tempfile.mkdtemp(prefix=f"meridian-{dep_key}-", dir=stage_root))
    try:
        if dep_key == "docker":
            ok = _install_docker_mac(dep_key, workdir) if system == "darwin" else _install_docker_linux(dep_key, workdir)
        elif dep_key == "freesurfer":
            ok = _install_freesurfer(dep_key, workdir)
        else:
            _status_error(dep_key, f"No installer for {dep_key}")
            return False
    except UnsupportedPlatform as exc:
        _status_error(dep_key, str(exc))
        return False
    except Exception as exc:
        _status_error(dep_key, f"Installation failed: {exc}")
        return False
    finally:
        shutil.rmtree(workdir, ignore_errors=True)
    return ok


def _final_hint(dep_key: str) -> str | None:
    if dep_key == "docker":
        if platform.system().lower() == "darwin":
            return "Docker Desktop is starting: accept its first-run prompts (license agreement, privileged helper) to finish setup."
        return "Add yourself to the docker group (sudo usermod -aG docker $USER) and log out/in to use Docker without sudo."
    if dep_key == "freesurfer":
        from ..core import FREESURFER_LICENSE_SETUP_HINT, resolve_freesurfer_license
        if resolve_freesurfer_license() is None:
            return FREESURFER_LICENSE_SETUP_HINT
    return None


def _install_docker_image(dep_key: str, dep: dict[str, Any]) -> bool:
    """`docker pull` (argv, streamed) for dependencies that ship as an image; Docker must already run."""
    docker = docker_cli()
    if not docker:
        _status_error(dep_key, "Docker is required. Install Docker first (Settings > Dependencies).")
        return False
    argv = shlex.split(dep["install_command"])
    if _stream_command(dep_key, [docker, *argv[1:]], max_progress=85):
        ok, detail = docker_daemon_probe(docker)
        _status_error(dep_key, f"Failed to pull the {dep['name']} image" if ok
                      else "Docker is not running. Start Docker, then retry.")
        return False
    if dep_key == "synthstrip":  # best effort: record whether the image already ships the infant model
        try:
            from .synthstrip import image_has_infant_model
            _progress(dep_key, 88, "Checking for the paediatric model")
            _log(dep_key, "Paediatric model in image" if image_has_infant_model(docker)
                 else "Paediatric model not in image; it will be downloaded on first use")
        except Exception as exc:
            _log(dep_key, f"Could not check the paediatric model: {exc}")
    return True


def required_disk_bytes(dep: dict[str, Any]) -> int:
    """Largest "<n> GB" figure in ``size_estimate`` (0 when none)."""
    figures = [float(n) for n in re.findall(r"(\d+(?:\.\d+)?)\s*GB", str(dep.get("size_estimate") or ""))]
    return int(max(figures, default=0) * 1e9)


def disk_space_problem(dep: dict[str, Any]) -> str | None:
    needed = required_disk_bytes(dep)
    if not needed:
        return None
    root = TOOL_PATHS.app_paths.state
    root.mkdir(parents=True, exist_ok=True)
    free = shutil.disk_usage(root).free
    if free < needed:
        return (f"Not enough free disk space for {dep['name']}: {free / 1e9:.1f} GB free in {root}, "
                f"about {needed / 1e9:.1f} GB needed ({dep.get('size_estimate')}).")
    return None


def _install_dependency_thread(dep_key: str) -> None:
    """Install a dependency and publish progress for the existing HTTP API."""
    from ..core import OPTIONAL_DEPENDENCIES, check_optional_dependency

    try:
        dep = cast("dict[str, Any]", OPTIONAL_DEPENDENCIES[dep_key])
        install_type = dep.get("install_type", "pip")
        if install_type != "docker_image":  # images live in Docker's own storage
            problem = disk_space_problem(dep)
            if problem:
                _status_error(dep_key, problem)
                return
        if install_type == "pip":
            success = _install_pip(dep_key, dep)
        elif install_type == "git":
            success = _install_git(dep_key, dep)
        elif install_type == "installer":
            success = _install_installer(dep_key, dep)
        elif install_type == "docker_image":
            success = _install_docker_image(dep_key, dep)
        elif install_type == "system":
            command = shlex.split(dep.get("install_command", ""))
            success = bool(command) and _stream_command(dep_key, command, max_progress=80) == 0
            if not success:
                _status_error(dep_key, f"Failed to install {dep['name']}")
        else:
            _status_error(dep_key, f"Unsupported install type: {install_type}")
            return
        if not success:
            return
        _progress(dep_key, 90, "Verifying installation...")
        result = check_optional_dependency(dep_key)
        if not result["installed"]:
            _status_error(dep_key, f"Installation completed but verification failed: {result.get('error') or 'unknown error'}")
            return
        hint = _final_hint(dep_key) if install_type == "installer" else None
        with DEP_INSTALL_LOCK:
            status = DEP_INSTALL_STATUS[dep_key]
            status.update(status="completed", progress=100, error_msg=None, phase=None)
            status["logs"].append(f"{dep['name']} installed successfully ({result.get('version') or 'installed'})")
            if hint:
                status["logs"].append(hint)

    except Exception as exc:
        _status_error(dep_key, f"Error: {exc}")


__all__ = ["DEP_INSTALL_LOCK", "DEP_INSTALL_STATUS", "_install_dependency_thread"]
