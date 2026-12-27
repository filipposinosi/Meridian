import os
import time
import subprocess
import signal
from pathlib import Path
from typing import Dict, List, Optional, Callable, Tuple, Any
from threading import Lock
import json

import platform
import shutil
import re
import shlex
import uuid


from .paths import APP_PATHS
from .services.library import library_service, require_library_root
from .services.settings import settings_store
from .services.tool_paths import TOOL_PATHS

PROJECT_ROOT = APP_PATHS.resources
DATA_ROOT = library_service.active_root
SCRIPT_DIR = PROJECT_ROOT  # code/scripts live in repo root
CONFIG_DIR = SCRIPT_DIR / "config"
RECON_DIR = SCRIPT_DIR / "recon"
LOG_DIR = APP_PATHS.logs / "runs"

FREESURFER_LICENSE_SETUP_HINT = (
    "FreeSurfer license is not configured. Open Settings → General → "
    "FreeSurfer license and select your license.txt file "
    "(see https://surfer.nmr.mgh.harvard.edu/fswiki/License). "
    "The license is never bundled with Meridian."
)


def resolve_freesurfer_license() -> Optional[Path]:
    """Return the FreeSurfer license file to use, or None when unset.

    Order: the user-supplied path from Settings first (stored under the user
    state dir, never inside the app bundle), then the legacy dev-checkout
    `config/freesurfer-license.txt` (excluded from packaged builds).
    """
    try:
        configured = (settings_store.load().get("general") or {}).get("freesurfer_license_path")
    except Exception:
        configured = None
    if configured:
        candidate = Path(configured).expanduser()
        if candidate.is_file():
            return candidate
    fallback = CONFIG_DIR / "freesurfer-license.txt"
    if fallback.is_file():
        return fallback
    return None


def require_freesurfer_license() -> Path:
    """Return the license path or fail with a Settings-pointing error."""
    resolved = resolve_freesurfer_license()
    if resolved is None:
        raise RuntimeError(FREESURFER_LICENSE_SETUP_HINT)
    return resolved
MODULE_TIMES: Dict[str, List[float]] = {}
MODULE_TIMES_LOCK = Lock()

class TimerRegistry:
    def __init__(self):
        self._starts: Dict[str, float] = {}
        self._lock = Lock()
    def start(self, label: str):
        with self._lock:
            self._starts[label] = time.time()
    def end(self, label: str) -> float:
        with self._lock:
            start = self._starts.get(label)
            if start is None:
                return 0.0
            return time.time() - start

TIMER = TimerRegistry()


def record_module_time(module_name: str, elapsed: float):
    with MODULE_TIMES_LOCK:
        if module_name not in MODULE_TIMES:
            MODULE_TIMES[module_name] = []
        MODULE_TIMES[module_name].append(round(elapsed, 2))
        if len(MODULE_TIMES[module_name]) > 100:
            MODULE_TIMES[module_name] = MODULE_TIMES[module_name][-100:]

def update_module_progress(run_id: str, module_name: str, progress: int):
    """Update checkpoint progress (0-100) for a running module."""
    with RUN_LOCK:
        data = RUNS.get(run_id)
        if not data:
            return
        for mp in data.get("module_progress", []):
            if mp.get("name") == module_name:
                mp["progress"] = max(0, min(100, int(progress)))
                break

def get_module_time_averages() -> Dict[str, float]:
    with MODULE_TIMES_LOCK:
        averages = {}
        for mod, times in MODULE_TIMES.items():
            if times:
                averages[mod] = round(sum(times) / len(times), 2)
        return averages

def detect_gpu() -> tuple[bool, list[str]]:
    """Detect NVIDIA GPU availability.
    
    Returns:
        Tuple of (has_gpu, gpu_args) where gpu_args is a list of Docker GPU arguments
    """
    if not shutil.which('nvidia-smi'):
        return False, []
    try:
        smi = subprocess.run(['nvidia-smi'], capture_output=True, timeout=15)
        if smi.returncode != 0:
            return False, []
        from .services.dependency_install import docker_cli
        docker = docker_cli()
        if not docker:
            return False, []
        info = subprocess.run([docker, 'info', '--format', '{{json .Runtimes}}'],
                              capture_output=True, text=True, timeout=15)
        if info.returncode == 0 and 'nvidia' in (info.stdout or '').lower():
            return True, ['--gpus', 'all']
    except (OSError, subprocess.SubprocessError):
        pass
    return False, []

def get_safe_thread_count() -> int:
    """Get a safe number of threads for parallel processing.
    
    Returns max(1, cpu_count - 1) to leave one core free for system operations.
    """
    return max(1, (os.cpu_count() or 2) - 1)

def generate_container_name(prefix: str, subject_id: str, ctx: Optional[Dict[str, Any]] = None) -> str:
    """Generate a deterministic Docker container name with optional run_id suffix.
    
    Args:
        prefix: Module name prefix (e.g., 'preproc', 'recon')
        subject_id: Subject identifier
        ctx: Optional execution context containing run_id
        
    Returns:
        Container name string
    """
    base_name = f"meridian_{prefix}_{subject_id}"
    if ctx and 'run_id' in ctx:
        return f"{base_name}_{ctx['run_id'][:8]}"
    return base_name

def discover_tool_path(tool_name: str) -> Optional[Path]:
    """Auto-discover tool installation path.
    
    Resolves via TOOL_PATHS: managed state/tools/<tool_name>, then legacy source locations.
    
    Args:
        tool_name: Directory name of the tool (e.g., 'SynthSeg', 'SynthSR', 'neurolit')
        
    Returns:
        Path to tool directory if found, None otherwise
    """
    return TOOL_PATHS.installed_tool(tool_name)

_SUBJECT_ID_RE = re.compile(r'^[A-Za-z0-9_][A-Za-z0-9_.\-]{0,127}$')


class InvalidSubjectId(ValueError):
    """Raised for subject ids that could escape the library root (mapped to HTTP 400)."""


def validate_subject_id(subject_id: str) -> str:
    if not isinstance(subject_id, str) or not _SUBJECT_ID_RE.fullmatch(subject_id) or '..' in subject_id:
        raise InvalidSubjectId('Invalid subject id')
    return subject_id


class SubjectPaths:
    def __init__(self, subject_id: str):
        validate_subject_id(subject_id)
        require_library_root(DATA_ROOT)
        self.subject_id = subject_id
        self.main_folder = DATA_ROOT / subject_id
        self.native_folder = self.main_folder / f"sub-{subject_id}"
        self.native_anat = self.native_folder / "anat"
        self.native_dwi = self.native_folder / "dwi"
        self.processed = self.main_folder / "processed"
        self.tracts = self.processed / "tracts"
        self.transformations = self.processed / "transformations"
        self.segmentations = self.processed / "segmentations"
        self.roi = self.segmentations / "roi"
        self.cache = self.processed / "cache"
        self.tmp = self.processed / "tmp"
        self.resection_plans = self.processed / "resection_plans"
        self.skullstrip = self.processed / "skullstrip"
        self.exports = self.processed / "exports"
        self.imported = self.processed / "imported"
        self.freesurfer = self.main_folder / "derivatives" / "freesurfer"
    # QSIPrep drops "_" from BIDS labels (mumford_pre -> sub-mumford), so match any
    # sub-* label; main_folder already scopes the subject.
    def preproc_image(self, suffix: str, *, allow_native: bool = False) -> Optional[Path]:
        # QSIPrep 26 can write multiple spaces. Template images must never
        # become the reference for ACPC tractography or native registration.
        base = self.processed / "preprocessing"
        matches = sorted(base.rglob(f"sub-*-preproc_{suffix}.nii.gz"))
        if allow_native and not matches:
            # Older libraries may store preprocessed files beside native scans.
            matches = sorted(self.native_folder.rglob(f"sub-*-preproc_{suffix}.nii.gz"))
        acpc = next((p for p in matches if "_space-ACPC_" in p.name), None)
        return acpc or next((p for p in matches if "_space-" not in p.name), None)

    @property
    def structural_preproc(self) -> Optional[Path]:
        return self.preproc_image("T1w", allow_native=True)

    @property
    def display_reference(self) -> Optional[Path]:
        """Grid the viewer displays and registers layers onto: the QSIPrep T1w, else its skull-stripped
        copy (same ACPC grid), which outlives a removed or re-run preprocessing folder."""
        ref = self.structural_preproc
        if ref and ref.exists():
            return ref
        stripped = self.processed / "preprocessing" / f"sub-{self.subject_id}_desc-preproc_T1w_skull_stripped.nii.gz"
        return stripped if stripped.is_file() else None

    @property
    def preproc_dwi(self) -> Optional[Path]:
        return self.preproc_image("dwi", allow_native=True)

    @staticmethod
    def dwi_gradient(dwi: Path) -> Optional[Path]:
        """Pair the MRtrix gradient table with the selected DWI, including legacy names."""
        grad = dwi.with_suffix("").with_suffix(".b")
        if grad.is_file():
            return grad
        legacy = grad.with_name(grad.name.replace("_desc-preproc_dwi.b", "_dwi.b"))
        return legacy if legacy.is_file() else None

    @property
    def fod_file(self) -> Optional[Path]:
        """Discover FOD (fiber orientation distribution) file using common patterns."""
        fod_patterns = ['*ss3t_param-fod_label-WM_dwimap*.gz', '*wmFODmtnormed_ss3tcsd*.gz']
        for pattern in fod_patterns:
            matches = list(self.main_folder.rglob(pattern))
            if matches:
                return matches[0]
        return None

AVAILABLE_MODULES = [
    "preprocessing",
    "lesionInpainting",
    "lesionSegmentation",
    "segmentBrainStructures",
    "reconstruction",
    "autotracking",
    "trackBundles",
]

MENU = [
    # ("All", ["preprocessing", "reconstruction", "autotracking"]),  # Removed for clarity
    ("Preprocessing", ["preprocessing"]),
    ("Reconstruction", ["reconstruction"]),
    ("Automatic tracking", ["autotracking"]),
    ("Bundle tracking", ["trackBundles"]),
    ("(Sub)cortical parcellation", ["segmentBrainStructures"]),
    ("Other", ["lesionInpainting", "lesionSegmentation"]),
]

# Completion marker dict removed – module completion now inferred from presence of expected output files.

def list_subjects() -> List[Dict]:
    require_library_root(DATA_ROOT)
    results = []
    try:
        for child in DATA_ROOT.iterdir():
            if child.is_dir() and child.name != PROJECT_ROOT.name and not child.name.startswith('.'):
                subj_id = child.name
                if not _SUBJECT_ID_RE.fullmatch(subj_id):
                    continue
                sp = SubjectPaths(subj_id)
                structural = sp.structural_preproc
                has_preprocessed = structural is not None
                mod_status = _module_statuses(sp)
                # Filesystem timestamps (epoch seconds). st_ctime is creation on macOS/Windows,
                # metadata change time on many Linux systems; we still expose it as created_at
                # and fall back to st_mtime if it appears newer than modification (rare edge).
                try:
                    st = child.stat()
                    created_at = getattr(st, 'st_ctime', None) or st.st_mtime
                    modified_at = st.st_mtime
                except Exception:
                    created_at = None
                    modified_at = None
                results.append({
                    "id": subj_id,
                    "has_preprocessed": has_preprocessed,
                    "modules": mod_status,
                    "created_at": created_at,
                    "modified_at": modified_at,
                })
    except FileNotFoundError:
        pass
    return sorted(results, key=lambda x: x['id'])

def detect_algorithm(sp: SubjectPaths, provided: Optional[str]) -> str:
    if provided:
        return provided
    if ((sp.freesurfer / f"sub-{sp.subject_id}" / "mri" / "aparc+aseg.mgz").exists()
            or (sp.freesurfer / "aparc+aseg.mgz").exists()):
        return "mrtrix_singleshell_ss3t_ACT-hsvs"
    return "mrtrix_singleshell_ss3t_noACT"

import inspect


def reconstruction_status(sp: SubjectPaths) -> Optional[str]:
    """Infer reconstruction completion and variant based on output files.
    Rules:
      - if ifod2_streamlines.tck(.gz) present under processed/mrtrix_singleshell_ss3t_noACT -> "mrtrix without ACT"
      - elif ifod2_streamlines.tck(.gz) present under processed/mrtrix_singleshell_ss3t_ACT-hsvs -> "mrtrix with ACT"
      - elif dwimap.fib.gz present under processed/dsi_studio_gqi -> "dsi studio"
      - else None (not run)
    """
    base = sp.processed
    noact = base / 'mrtrix_singleshell_ss3t_noACT'
    act = base / 'mrtrix_singleshell_ss3t_ACT-hsvs'
    dsi = base / 'dsi_studio_gqi'
    if noact.exists() and any(p.name.endswith('ifod2_streamlines.tck') or p.name.endswith('ifod2_streamlines.tck.gz')
                              for p in noact.rglob('*ifod2_streamlines.tck*')):
        return "mrtrix without ACT"
    if act.exists() and any(p.name.endswith('ifod2_streamlines.tck') or p.name.endswith('ifod2_streamlines.tck.gz')
                            for p in act.rglob('*ifod2_streamlines.tck*')):
        return "mrtrix with ACT"
    if dsi.exists() and any(p.name.endswith('dwimap.fib.gz') for p in dsi.rglob('*dwimap.fib.gz')):
        return "dsi studio"
    return None

# ----------------------------------------------------------------------------------
# Module completion / required inputs logic
# ----------------------------------------------------------------------------------

def _preprocessing_completed(sp: SubjectPaths) -> bool:
    preproc_base = sp.processed / 'preprocessing'
    if not preproc_base.exists():
        return False
    # A failed 26.x run can already contain template images or partial anatomy.
    modality = "T1w"
    sidecar = preproc_base / "params.json"
    if sidecar.exists():
        try:
            params = json.loads(sidecar.read_text())
            if params.get("status", "complete") != "complete":
                return False
            modality = params.get("values", {}).get("anat_modality", "T1w")
        except (OSError, ValueError, AttributeError):
            return False
    suffix = {"T1w": "T1w", "T2w": "T2w", "none": "dwi"}.get(modality)
    return suffix is not None and sp.preproc_image(suffix) is not None

def _reconstruction_completed(sp: SubjectPaths) -> Optional[str]:
    return reconstruction_status(sp)

def _module_statuses(sp: SubjectPaths) -> Dict[str, Dict]:
    """Check module completion status based on output files only.
    
    Subject-specific input requirements are removed since the workflow planner
    now supports multiple subjects. Hard dependencies (tool availability, config)
    are checked by system_dependency_status() instead.
    
    Modules will fail at runtime if subject-specific inputs are missing.
    """
    statuses: Dict[str, Dict] = {}

    # Preprocessing completion check
    if _preprocessing_completed(sp):
        statuses['preprocessing'] = {"status": "completed"}
    else:
        statuses['preprocessing'] = {"status": "pending"}

    # Reconstruction completion check
    rec_variant = _reconstruction_completed(sp)
    if rec_variant:
        statuses['reconstruction'] = {"status": "completed", "variant": rec_variant}
    else:
        statuses['reconstruction'] = {"status": "pending"}

    # Parcellations completion check (FreeSurfer outputs containing 'aseg')
    try:
        fs_root = sp.freesurfer / f'sub-{sp.subject_id}' / 'mri'
        aseg_files = []
        if fs_root.exists():
            for p in fs_root.iterdir():
                name = p.name.lower()
                if p.is_file() and 'aseg' in name:
                    aseg_files.append(p.name)
                    break
        if aseg_files:
            statuses['segmentBrainStructures'] = {"status": "completed"}
        else:
            statuses['segmentBrainStructures'] = {"status": "pending"}
    except Exception:
        statuses['segmentBrainStructures'] = {"status": "pending"}

    # Autotracking completion check
    # BundleSeg writes tracts/bundleseg/bundleseg/*.tck, TractSeg tracts/tractseg/TOM_trackings/*.{tck,trk}
    autotracking_outputs = list((sp.tracts / 'bundleseg').rglob('*.tck')) \
        + list((sp.tracts / 'tractseg').rglob('*.tck')) + list((sp.tracts / 'tractseg').rglob('*.trk'))
    if autotracking_outputs:
        statuses['autotracking'] = {"status": "completed"}
    else:
        statuses['autotracking'] = {"status": "pending"}

    # Track bundles completion check
    # trackBundles writes tracts/<bundle>.tck (top level); tracts/manual is kept for older layouts
    track_bundles_outputs = [p for p in sp.tracts.glob('*.tck') if not p.stem.endswith('.tmp')] \
        + list((sp.tracts / 'manual').glob('*.tck'))
    if track_bundles_outputs:
        statuses['trackBundles'] = {"status": "completed"}
    else:
        statuses['trackBundles'] = {"status": "pending"}

    # Lesion inpainting completion check
    lit_inpainted = sp.native_anat / 'LIT' / 'inpainting_volumes' / 'inpainting_result.nii.gz'
    if lit_inpainted.exists():
        statuses['lesionInpainting'] = {"status": "completed"}
    else:
        statuses['lesionInpainting'] = {"status": "pending"}

    lesion_segmentation_outputs = list((sp.segmentations / 'lesion').glob('**/*_desc-gliomoda_lesion.nii.gz')) \
        or list((sp.processed / 'lesion_segmentation').glob('**/*_desc-gliomoda_lesion.nii.gz'))
    if lesion_segmentation_outputs:
        statuses['lesionSegmentation'] = {"status": "completed"}
    else:
        statuses['lesionSegmentation'] = {"status": "pending"}

    # Filter to only include modules in AVAILABLE_MODULES
    return {k: v for k, v in statuses.items() if k in AVAILABLE_MODULES}

# Module dependencies (for auto-resolution)
MODULE_DEPENDENCIES = {
    "reconstruction": ["preprocessing"],
    "autotracking": ["reconstruction"],
    "trackBundles": ["reconstruction"],
    "lesionSegmentation": ["preprocessing"],
}

def check_module_requirements(sp: SubjectPaths, module: str) -> bool:
    """Check if a subject has the required outputs to run a module.
    
    Returns True if the subject has all required inputs for the module.
    """
    if module == "preprocessing":
        return True  # No dependencies

    if module == "reconstruction":
        return _preprocessing_completed(sp)

    if module == "autotracking":
        return _reconstruction_completed(sp) is not None

    if module == "trackBundles":
        return _reconstruction_completed(sp) is not None

    if module == "lesionSegmentation":
        return _preprocessing_completed(sp)

    # Other modules have no file-based requirements
    return True

_ACT_ALGORITHM = "mrtrix_singleshell_ss3t_ACT-hsvs"


def _brain_structures_present(sp: SubjectPaths) -> bool:
    """A full FastSurfer subject exists: aparc+aseg.mgz AND the white/pial surfaces `5ttgen hsvs` needs."""
    subj = sp.freesurfer / f"sub-{sp.subject_id}"
    return ((subj / "mri" / "aparc+aseg.mgz").exists()
            and all((subj / "surf" / f"{h}.{k}").exists() for h in ("lh", "rh") for k in ("white", "pial")))


def act_segmentation_options(sp: SubjectPaths, modules: List[str],
                             module_options: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    """Options for a segmentBrainStructures step that feeds ACT: FastSurfer WITHOUT --seg_only
    (hsvs needs the surfaces). Returns module_options unchanged when no such step is needed."""
    if "segmentBrainStructures" not in modules or "reconstruction" not in modules:
        return module_options
    ropts = (module_options or {}).get("reconstruction") or {}
    choice = (ropts.get("choice") or ropts.get("algorithm")) if isinstance(ropts, dict) else None
    if choice != _ACT_ALGORITHM or _brain_structures_present(sp):
        return module_options
    if modules.index("segmentBrainStructures") > modules.index("reconstruction"):
        return module_options
    out = dict(module_options or {})
    prior = out.get("segmentBrainStructures")
    prior = dict(prior) if isinstance(prior, dict) else {}
    inputs = dict(prior.get("inputs") or {})
    inputs["fastsurferOptions"] = []  # no skipSurface -> full recon surfaces
    inputs.pop("skipSurface", None)
    prior.update({"choice": "fastsurfer", "inputs": inputs})
    out["segmentBrainStructures"] = prior
    return out


def ensure_act_prerequisites(sp: SubjectPaths, modules: List[str],
                             module_options: Optional[Dict[str, Any]] = None) -> List[str]:
    """Insert segmentBrainStructures right before reconstruction when ACT is chosen and
    no brain-structure outputs exist. Returns a new list (idempotent)."""
    modules = list(modules)
    if "reconstruction" not in modules:
        return modules
    ropts = (module_options or {}).get("reconstruction") or {}
    choice = ropts.get("choice") or ropts.get("algorithm") if isinstance(ropts, dict) else None
    if choice != _ACT_ALGORITHM:
        return modules
    idx = modules.index("reconstruction")
    if "segmentBrainStructures" in modules[:idx] or _brain_structures_present(sp):
        return modules
    if "segmentBrainStructures" in modules[idx + 1:]:
        modules.remove("segmentBrainStructures")
    modules.insert(modules.index("reconstruction"), "segmentBrainStructures")
    return modules

def resolve_module_dependencies(sp: SubjectPaths, modules: List[str]) -> List[str]:
    """Auto-resolve missing dependencies for a subject.
    
    Returns a new module list with missing dependencies added in correct order.
    Dependencies are added with default parameters (empty options).
    """
    resolved = []
    added = set()
    statuses = _module_statuses(sp)

    def _completed(dep: str) -> bool:
        return statuses.get(dep, {}).get("status") == "completed"

    def add_module_with_deps(module: str):
        if module in added:
            return
        deps = MODULE_DEPENDENCIES.get(module, [])
        for dep in deps:
            if dep not in added and not _completed(dep):
                # Dependency has not produced its outputs yet: schedule it first (recursively)
                add_module_with_deps(dep)
        if module not in added:
            resolved.append(module)
            added.add(module)

    for module in modules:
        add_module_with_deps(module)

    return resolved

# Additional modules can be similarly stubbed

RUNS: Dict[str, Dict] = {}
RUN_LOCK = Lock()
RUN_LOGS: Dict[str, List[str]] = {}
LOG_LOCK = Lock()
RUN_CANCEL: Dict[str, bool] = {}
# Modules flagged for skip within a run; siblings keep executing (module independence)
RUN_MODULE_SKIP: Dict[str, set] = {}

# Global run queue for sequential execution
from queue import Queue
from typing import Tuple
RUN_QUEUE: Queue[Tuple[str, str, List[str], Optional[str], Optional[Dict[str, Any]]]] = Queue()
QUEUE_WORKER_STARTED = False
QUEUE_LOCK = Lock()

# Track active subprocesses per run for cancellation
from threading import RLock
ACTIVE_PROCS: Dict[str, List[subprocess.Popen]] = {}
PROCS_LOCK = RLock()
# Track docker container names per run for explicit cleanup on cancellation (failsafe if docker CLI dies before container stops)
DOCKER_CONTAINERS: Dict[str, List[str]] = {}

def register_container(run_id: str, name: str):
    with PROCS_LOCK:
        DOCKER_CONTAINERS.setdefault(run_id, []).append(name)

def register_process(run_id: str, proc: subprocess.Popen):
    """Register a subprocess with a run so it can be terminated on cancellation."""
    with PROCS_LOCK:
        ACTIVE_PROCS.setdefault(run_id, []).append(proc)

def terminate_processes(run_id: str):
    import time as _t
    # Snapshot and clear under the lock; signalling/sleeping happens outside it so other
    # threads registering processes are never blocked behind the grace period.
    with PROCS_LOCK:
        procs = list(ACTIVE_PROCS.get(run_id, []))
        ACTIVE_PROCS[run_id] = []

    def _signal(p: subprocess.Popen, sig: int, hard: bool):
        try:
            if os.name == 'posix':
                os.killpg(os.getpgid(p.pid), sig)  # type: ignore
            elif hard:
                p.kill()
            else:
                p.terminate()
        except Exception:
            pass

    for p in procs:
        if p.poll() is None:
            _signal(p, signal.SIGTERM, False)
    # second pass hard kill after short grace period
    deadline = _t.time() + 3
    while _t.time() < deadline and any((p.poll() is None) for p in procs):
        _t.sleep(0.15)
    for p in procs:
        if p.poll() is None:
            _signal(p, signal.SIGKILL, True)
    # Failsafe: explicitly stop & remove any docker containers we created for this run.
    # Even with --rm, a surviving container (e.g., if docker CLI was SIGKILLed) can linger.
    try:
        from .services.dependency_install import docker_cli
        docker_bin = docker_cli()
        if docker_bin:
            with PROCS_LOCK:
                names = list(DOCKER_CONTAINERS.get(run_id, []))
            for name in names:
                # Use docker rm -f (forces stop then remove). Ignore failures.
                try:
                    subprocess.run([docker_bin,'rm','-f', name], stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=10)
                except Exception:
                    pass
            with PROCS_LOCK:
                DOCKER_CONTAINERS[run_id] = []
    except Exception:
        pass

def shutdown_all_processes():
    """Kill every tracked child process / Docker container (called from the app lifespan on exit)."""
    with PROCS_LOCK:
        run_ids = list(set(ACTIVE_PROCS) | set(DOCKER_CONTAINERS))
    for rid in run_ids:
        RUN_CANCEL[rid] = True
        terminate_processes(rid)

def is_run_cancelled(run_id: str) -> bool:
    return RUN_CANCEL.get(run_id, False)

# Import modules only after cancellation helpers are defined to avoid circular import issues
from .modules import MODULE_EXECUTORS  # noqa: E402

# Conversion tracking (DICOM -> BIDS)
CONVERSIONS: Dict[str, Dict] = {}
CONV_LOCK = Lock()
CONV_LOGS: Dict[str, List[str]] = {}
CONV_LOG_LOCK = Lock()

def _run_log_path(run_id: str) -> Path:
    try:
        LOG_DIR.mkdir(parents=True, exist_ok=True)
    except Exception:
        pass
    # Safe filename
    safe = ''.join(c if c.isalnum() or c in ('-', '_') else '_' for c in run_id)
    return LOG_DIR / f"{safe}.log"


def append_log(run_id: str, line: str):
    # The per-run logfile is the only store; /run/{id}/logs tails it (no unbounded in-memory buffer).
    msg = f"[{time.strftime('%H:%M:%S')}] {line}"
    try:
        p = _run_log_path(run_id)
        with LOG_LOCK, open(p, 'a', encoding='utf-8') as f:
            f.write(msg + "\n")
    except Exception:
        # Do not crash if filesystem unavailable
        pass

def append_conversion_log(conv_id: str, line: str):
    ts = time.strftime('%H:%M:%S')
    msg = f"[{ts}] {line}"
    with CONV_LOG_LOCK:
        if conv_id not in CONV_LOGS:
            CONV_LOGS[conv_id] = []
        CONV_LOGS[conv_id].append(msg)
    # Mirror to RUN_LOGS so FloatingRunStatus SSE picks it up
    with LOG_LOCK:
        if conv_id not in RUN_LOGS:
            RUN_LOGS[conv_id] = []
        RUN_LOGS[conv_id].append(msg)

def _execute_run(run_id: str, subject_id: str, modules: List[str], algo: str, module_options: Optional[Dict[str, Any]]):
    """Internal function to execute a run. Called by queue worker."""
    any_module_failed = False
    failed: set[str] = set()  # failed, or blocked by a failure, in this run
    user_skipped: set[str] = set()

    try:
        sp = SubjectPaths(subject_id)
        for m in modules:
            if RUN_CANCEL.get(run_id):
                append_log(run_id, "Run cancellation requested – stopping")
                # Mark currently pending or running modules as cancelled (if not completed yet)
                with RUN_LOCK:
                    RUNS[run_id]["status"] = "cancelled"
                    RUNS[run_id]["message"] = "Cancelled"
                    for mp in RUNS[run_id].get("module_progress", []):
                        if mp["status"] in ("pending", "running"):
                            mp["status"] = "cancelled"
                return

            with RUN_LOCK:
                skipped = m in RUN_MODULE_SKIP.get(run_id, set())
            if skipped:
                append_log(run_id, f"Module {m} skipped by user")
                user_skipped.add(m)
                with RUN_LOCK:
                    for mp in RUNS[run_id].get("module_progress", []):
                        if mp["name"] == m:
                            mp["status"] = "cancelled"
                            if mp.get("started") and mp.get("elapsed") is None:
                                mp["elapsed"] = time.time() - mp["started"]
                continue

            # Never build on a prerequisite that failed in this run. One the user skipped is fine
            # as long as an older, complete result exists.
            deps = MODULE_DEPENDENCIES.get(m, [])
            blockers = [d for d in deps if d in failed]
            if not blockers and not check_module_requirements(sp, m):
                blockers = [d for d in deps if d in user_skipped]
            if blockers:
                append_log(run_id, f"Module {m} not run: {', '.join(blockers)} did not finish")
                failed.add(m)
                any_module_failed = True
                with RUN_LOCK:
                    for mp in RUNS[run_id].get("module_progress", []):
                        if mp["name"] == m:
                            mp["status"] = "skipped"
                continue

            exec_fn = MODULE_EXECUTORS.get(m)
            append_log(run_id, f"Starting module: {m}")
            if exec_fn:
                with RUN_LOCK:
                    RUNS[run_id]["message"] = f"Running {m}"
                    for mp in RUNS[run_id].get("module_progress", []):
                        if mp["name"] == m:
                            mp["status"] = "running"
                            mp["started"] = time.time()
                try:
                    params = inspect.signature(exec_fn).parameters

                    def logger(msg, mod=m):
                        return append_log(run_id, f"{mod}: {msg}")
                    # Provide per-module options if function expects them (signature: (sp, log, opts?))
                    opts = (module_options or {}).get(m)
                    # Execution context passed to modules. Include algorithm so modules
                    # (e.g., tracking variants requiring ACT flags) can adjust behaviour.
                    ctx = {"run_id": run_id, "algorithm": algo, "module": m}
                    # Provide a progress callback so modules can report checkpoint progress
                    ctx["set_progress"] = lambda p: update_module_progress(run_id, m, p)
                    if len(params) >= 4:
                        exec_fn(sp, logger, opts, ctx)
                    elif len(params) == 3:
                        exec_fn(sp, logger, opts)
                    elif len(params) == 2:
                        exec_fn(sp, logger)
                    else:
                        exec_fn(sp)
                    append_log(run_id, f"Module {m} completed successfully")
                    with RUN_LOCK:
                        for mp in RUNS[run_id].get("module_progress", []):
                            if mp["name"] == m:
                                mp["status"] = "completed"
                                mp["progress"] = 100
                                if mp.get("started") and mp.get("elapsed") is None:
                                    mp["elapsed"] = time.time() - mp["started"]
                                if mp.get("elapsed"):
                                    record_module_time(m, mp["elapsed"])
                except Exception as e:
                    with RUN_LOCK:
                        module_skipped = m in RUN_MODULE_SKIP.get(run_id, set())
                    if module_skipped:
                        # User skipped just this module; siblings are unaffected
                        append_log(run_id, f"Module {m} skipped by user")
                        user_skipped.add(m)
                        with RUN_LOCK:
                            for mp in RUNS[run_id].get("module_progress", []):
                                if mp["name"] == m:
                                    mp["status"] = "cancelled"
                                    if mp.get("started") and mp.get("elapsed") is None:
                                        mp["elapsed"] = time.time() - mp["started"]
                        continue
                    # Distinguish full-run cancellation
                    if RUN_CANCEL.get(run_id) or str(e).lower().startswith('cancelled'):
                        append_log(run_id, f"Module {m} cancelled")
                        with RUN_LOCK:
                            RUNS[run_id]["status"] = "cancelled"
                            RUNS[run_id]["message"] = "Cancelled"
                            for mp in RUNS[run_id].get("module_progress", []):
                                if mp["name"] == m:
                                    mp["status"] = "cancelled"
                                    if mp.get("started") and mp.get("elapsed") is None:
                                        mp["elapsed"] = time.time() - mp["started"]
                        return
                    append_log(run_id, f"Module {m} failed: {e}")
                    with RUN_LOCK:
                        for mp in RUNS[run_id].get("module_progress", []):
                            if mp["name"] == m:
                                mp["status"] = "error"
                                if mp.get("started") and mp.get("elapsed") is None:
                                    mp["elapsed"] = time.time() - mp["started"]
                    # Unrelated modules still run; only those that depend on this one are blocked
                    any_module_failed = True
                    failed.add(m)
                    continue
            else:
                append_log(run_id, f"No executor for module {m} (skipped)")
                with RUN_LOCK:
                    for mp in RUNS[run_id].get("module_progress", []):
                        if mp["name"] == m:
                            mp["status"] = "skipped"
                            if mp.get("started") is None:
                                mp["started"] = time.time()
                            if mp.get("elapsed") is None:
                                mp["elapsed"] = 0.0
        with RUN_LOCK:
            RUNS[run_id]["status"] = "error" if any_module_failed else "completed"
            RUNS[run_id]["message"] = "One or more modules failed" if any_module_failed else "All modules finished"
        append_log(run_id, "Run completed" + (" with errors" if any_module_failed else ""))
    except Exception as e:
        with RUN_LOCK:
            if RUNS[run_id].get("status") != "cancelled":
                RUNS[run_id]["status"] = "error"
                RUNS[run_id]["message"] = str(e)
                for mp in RUNS[run_id].get("module_progress", []):
                    if mp["status"] in ("pending", "running"):
                        mp["status"] = "error"
        append_log(run_id, f"Run error: {e}")
    finally:
        with RUN_LOCK:
            RUN_MODULE_SKIP.pop(run_id, None)
            elapsed = TIMER.end(run_id)
            RUNS[run_id]["elapsed"] = elapsed
        append_log(run_id, f"Elapsed: {elapsed:.1f}s")
        append_log(run_id, "Run execution completed, ready for next in queue")

def _queue_worker():
    """Background worker that processes runs from the queue sequentially."""
    import threading
    import traceback

    print("Queue worker started")

    while True:
        run_id = None
        # Block until a run is available. Exactly one task_done() per item taken (see finally).
        print("Queue worker waiting for next run...")
        item = RUN_QUEUE.get()
        try:
            run_id, subject_id, modules, algorithm, module_options = item
            print(f"Queue worker got run: {run_id}")

            # Check if run was cancelled while queued
            if RUN_CANCEL.get(run_id):
                append_log(run_id, "Run was cancelled while queued, skipping execution")
                try:
                    from .services.run_history import record_run
                    with RUN_LOCK:
                        RUNS[run_id]["status"] = "cancelled"
                    record_run(RUNS[run_id])
                except Exception:
                    pass
                print(f"Skipping cancelled run: {run_id}")
                continue  # the finally below marks the item done

            # Update status to running and start timer
            with RUN_LOCK:
                RUNS[run_id]["status"] = "running"
                RUNS[run_id]["message"] = "Started"
                RUNS[run_id]["started"] = time.time()
            append_log(run_id, f"Run started for subject {subject_id} (dequeued)")
            print(f"Executing run: {run_id}")

            # Execute the run
            _execute_run(run_id, subject_id, modules, RUNS[run_id]["algorithm"], module_options)

            final_status = RUNS[run_id].get('status')
            from .services.run_history import record_run
            record_run(RUNS[run_id])  # never raises
            append_log(run_id, f"Run finished with status: {final_status}")
            print(f"Run {run_id} finished with status: {final_status}")

        except Exception as e:
            # Catch any unexpected errors in the worker itself to prevent it from dying
            error_msg = f"Queue worker error: {e}\n{traceback.format_exc()}"
            print(error_msg)
            if run_id:
                append_log(run_id, f"Queue worker error: {e}")
                try:
                    with RUN_LOCK:
                        if run_id in RUNS and RUNS[run_id].get("status") in ("queued", "running", "cancelling"):
                            RUNS[run_id]["status"] = "error"
                            RUNS[run_id]["message"] = f"Queue worker error: {e}"
                except Exception:
                    pass
        finally:
            # Always mark task as done (exactly once per item) to allow queue to continue
            try:
                RUN_QUEUE.task_done()
                print(f"Task done called for {run_id}, queue can continue")
            except Exception as e:
                print(f"Error calling task_done: {e}")

    print("Queue worker stopped")

def _ensure_queue_worker():
    """Ensure the queue worker thread is started."""
    global QUEUE_WORKER_STARTED
    with QUEUE_LOCK:
        if not QUEUE_WORKER_STARTED:
            import threading
            worker_thread = threading.Thread(target=_queue_worker, daemon=True)
            worker_thread.start()
            QUEUE_WORKER_STARTED = True

def start_run(subject_id: str, modules: List[str], algorithm: Optional[str], module_options: Optional[Dict[str, Any]] = None):
    """Queue a run for execution. Returns immediately with run_id."""
    sp = SubjectPaths(subject_id)
    requested_modules = list(modules)
    modules = ensure_act_prerequisites(sp, modules, module_options)
    module_options = act_segmentation_options(sp, modules, module_options)
    algo = detect_algorithm(sp, algorithm)
    # Use uuid4 to avoid collisions and allow rapid sequential reruns
    run_id = f"{subject_id}-{uuid.uuid4().hex[:8]}"
    TIMER.start(run_id)

    # Initialize run state as queued
    with RUN_LOCK:
        RUNS[run_id] = {
            "status": "queued",
            "message": "Queued",
            "subject": subject_id,
            "modules": modules,
            "algorithm": algo,
            "module_options": module_options or {},
            "run_id": run_id,
            "log_file": str(_run_log_path(run_id)),
            "module_progress": [ {"name": m, "status": "pending", "started": None, "elapsed": None, "progress": 0} for m in modules ]
        }
        RUN_CANCEL[run_id] = False
        RUN_MODULE_SKIP[run_id] = set()

    append_log(run_id, f"Run queued for subject {subject_id}")
    append_log(run_id, f"Modules: {', '.join(modules)}")
    if modules != requested_modules:
        append_log(run_id, "Auto-added segmentBrainStructures before reconstruction (ACT needs brain-structure outputs)")

    # Ensure queue worker is running
    _ensure_queue_worker()

    # Add to queue
    RUN_QUEUE.put((run_id, subject_id, modules, algorithm, module_options))

    return run_id

def cancel_run(run_id: str) -> bool:
    with RUN_LOCK:
        if run_id not in RUNS:
            return False
        status = RUNS[run_id].get('status')
        if status not in ('queued', 'running'):
            return False
        RUN_CANCEL[run_id] = True
        if status == 'queued':
            # Nothing is executing yet: settle immediately (the worker skips it when dequeued)
            RUNS[run_id]['status'] = 'cancelled'
            RUNS[run_id]['message'] = 'Cancelled'
            for mp in RUNS[run_id].get('module_progress', []):
                if mp['status'] in ('pending', 'running'):
                    mp['status'] = 'cancelled'
        else:
            RUNS[run_id]['status'] = 'cancelling'
            RUNS[run_id]['message'] = 'Cancelling...'

    append_log(run_id, 'Cancellation flag set')
    terminate_processes(run_id)

    return True

def skip_module(run_id: str, module_name: str) -> bool:
    """Skip a single module within a run. Sibling modules keep executing (module independence)."""
    kill_active_proc = False
    with RUN_LOCK:
        if run_id not in RUNS:
            return False
        if RUNS[run_id].get('status') not in ('queued', 'running'):
            return False
        module_progress = RUNS[run_id].get('module_progress', [])
        if not any(mp['name'] == module_name for mp in module_progress):
            return False
        RUN_MODULE_SKIP.setdefault(run_id, set()).add(module_name)
        for mp in module_progress:
            if mp['name'] != module_name:
                continue
            if mp['status'] == 'pending':
                mp['status'] = 'cancelled'
            elif mp['status'] == 'running':
                kill_active_proc = True

    append_log(run_id, f"Skip requested for module: {module_name}")
    if kill_active_proc:
        terminate_processes(run_id)

    return True

def get_run_status(run_id: str) -> Dict:
    import copy
    with RUN_LOCK:
        live = RUNS.get(run_id)
        if not live:
            return {"run_id": run_id, "status": "unknown", "message": "Run not found"}
        # Snapshot under the lock: the worker keeps mutating the live dict (and its
        # module_progress list) while FastAPI serialises the response.
        data = copy.deepcopy(live)

        # Add queue position if queued
        if data.get('status') == 'queued':
            # Count how many queued runs are before this one
            position = 0
            for rid, rdata in RUNS.items():
                if rdata.get('status') == 'queued':
                    if rid == run_id:
                        break
                    position += 1
            data['queue_position'] = position + 1  # 1-indexed for display

        # live elapsed while running
        if data.get('status') == 'running' and 'started' in data:
            data['elapsed'] = time.time() - data['started']
        data['module_time_averages'] = get_module_time_averages()
        return data

# ----------------------------------------------------------------------------------
# DICOM -> BIDS conversion (extracted from original Bash main.sh logic)
# ----------------------------------------------------------------------------------

def start_dicom_conversion(subject_id: str, dicom_dir: str) -> str:
    import tempfile as _tempfile
    conv_id = f"conv-{subject_id}-{int(time.time())}-{uuid.uuid4().hex[:6]}"

    with CONV_LOCK:
        CONVERSIONS[conv_id] = {
            "status": "running",
            "subject": subject_id,
            "message": "Converting DICOM series",
            "started": time.time(),
            "temp_dir": None,
            "scans": [],
        }

    # Register in RUNS so FloatingRunStatus tracks it automatically
    with RUN_LOCK:
        RUNS[conv_id] = {
            "run_id": conv_id,
            "status": "running",
            "subject": subject_id,
            "modules": ["DICOM import"],
            "started": time.time(),
            "message": "Converting DICOM series",
            "module_progress": [
                {"name": "Convert series", "status": "running", "started": time.time(), "elapsed": None},
                {"name": "Analyze scans",  "status": "pending", "started": None,        "elapsed": None},
            ],
        }

    def _mark(phase: int, status: str):
        with RUN_LOCK:
            if conv_id not in RUNS:
                return
            mps = RUNS[conv_id].get("module_progress", [])
            if phase < len(mps):
                mps[phase]["status"] = status
                if status == "running":
                    mps[phase]["started"] = time.time()
                elif status in ("completed", "error"):
                    s = mps[phase].get("started")
                    if s:
                        mps[phase]["elapsed"] = time.time() - s

    def _log(m: str):
        append_conversion_log(conv_id, m)

    def _worker():
        try:
            _perform_all_conversion(subject_id, dicom_dir, conv_id, _log, _mark)
        except Exception as exc:
            cancelled = is_run_cancelled(conv_id)
            _log("[CANCELLED] Import cancelled" if cancelled else f"[ERROR] {exc}")
            if not cancelled:
                _mark(0, "error")
            status, message = ("cancelled", "Cancelled") if cancelled else ("error", str(exc))
            with CONV_LOCK:
                CONVERSIONS[conv_id]["status"] = status
                CONVERSIONS[conv_id]["message"] = message
                temp = CONVERSIONS[conv_id].get("temp_dir")
            with RUN_LOCK:
                if conv_id in RUNS:
                    RUNS[conv_id]["status"] = status
                    RUNS[conv_id]["message"] = message
                    if cancelled:
                        for mp in RUNS[conv_id].get("module_progress", []):
                            if mp["status"] in ("pending", "running"):
                                mp["status"] = "cancelled"
            if cancelled and temp:
                shutil.rmtree(temp, ignore_errors=True)

    import threading
    threading.Thread(target=_worker, daemon=True).start()
    return conv_id


def _infer_modality(series_desc: str) -> str:
    """Infer BIDS modality suffix from DICOM series description."""
    d = series_desc.lower()
    # Contrast T1 checked before plain T1 (gadolinium markers)
    if any(x in d for x in ["gad", "gadolinium", "+c", "c+", "postcontrast", "post_gd", "ce_t1", "t1_ce"]):
        return "T1c"
    if "_gd" in d or "gd_" in d or " gd" in d:
        return "T1c"
    if "contrast" in d and any(x in d for x in ["t1", "mp", "fl"]):
        return "T1c"
    if "post" in d and any(x in d for x in ["gd", "gad", "contrast"]):
        return "T1c"
    if any(x in d for x in ["flair", "t2_flair", "t2-flair", "flair_t2"]):
        return "FLAIR"
    if any(x in d for x in ["dwi", "dti", "diff", "diffusion", "dmri", "b1000", "b800", "ep2d_diff", "ep_b"]):
        return "dwi"
    if any(x in d for x in ["t2", "tse", "t2w", "t2_", "_t2"]):
        return "T2w"
    if any(x in d for x in ["t1", "mprage", "spgr", "bravo", "tfe", "fl3d", "vibe", "mp2rage", "tfl", "irspgr", "magnetization"]):
        return "T1w"
    return "skip"


def _generate_snapshot(nifti_path: str, size: int = 200) -> Optional[str]:
    """Extract mid-axial slice as base64 JPEG. Returns None on failure."""
    try:
        import nibabel as nib
        import numpy as np
        from PIL import Image
        import io as _io
        import base64 as _b64

        img = nib.load(nifti_path)
        data = np.asarray(img.dataobj, dtype=np.float32)

        if data.ndim == 4:
            data = data[..., 0]
        if data.ndim != 3:
            return None

        mid_z = data.shape[2] // 2
        slc = data[:, :, mid_z]

        nonzero = slc[slc > 0]
        if nonzero.size < 100:
            return None
        p1 = float(np.percentile(nonzero, 1))
        p99 = float(np.percentile(nonzero, 99.5))
        if p99 <= p1:
            p99 = p1 + 1.0

        slc = np.clip(slc, p1, p99)
        slc = ((slc - p1) / (p99 - p1) * 255).astype(np.uint8)
        slc = np.rot90(slc)

        pil_img = Image.fromarray(slc, mode="L").convert("RGB")
        pil_img.thumbnail((size, size), Image.LANCZOS)

        buf = _io.BytesIO()
        pil_img.save(buf, format="JPEG", quality=82)
        return _b64.b64encode(buf.getvalue()).decode()
    except Exception:
        return None


def _perform_all_conversion(
    subject_id: str,
    dicom_dir: str,
    conv_id: str,
    log: Callable[[str], None],
    mark: Callable[[int, str], None],
) -> None:
    """
    Phase 1 — dcm2niix all series to temp dir.
    Phase 2 — parse metadata + generate snapshots.
    Sets CONVERSIONS[conv_id]['status'] = 'review' when ready.
    """
    import tempfile as _tempfile

    sp = SubjectPaths(subject_id)

    # Skip if already converted
    existing = list(sp.main_folder.rglob(f"sub-{subject_id}_T1w.nii.gz"))
    if existing:
        log("Subject already has T1w image — skipping conversion")
        with CONV_LOCK:
            CONVERSIONS[conv_id]["status"] = "skipped"
            CONVERSIONS[conv_id]["message"] = "Subject already converted"
        with RUN_LOCK:
            if conv_id in RUNS:
                RUNS[conv_id]["status"] = "skipped"
                RUNS[conv_id]["message"] = "Subject already converted"
                for mp in RUNS[conv_id].get("module_progress", []):
                    mp["status"] = "skipped"
        return

    # Temp dir
    temp_dir = Path(_tempfile.mkdtemp(prefix=f"meridian_dcm_{subject_id}_"))
    with CONV_LOCK:
        CONVERSIONS[conv_id]["temp_dir"] = str(temp_dir)

    # --- Phase 1: dcm2niix ---
    log(f"Converting all DICOM series from {dicom_dir}")
    cmd = ["dcm2niix", "-z", "y", "-b", "y", "-f", "%d_%s", "-o", str(temp_dir), dicom_dir]
    log(f"$ {' '.join(cmd)}")
    try:
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1,
                                start_new_session=(os.name == 'posix'))
        register_process(conv_id, proc)
        assert proc.stdout is not None
        for line in proc.stdout:
            stripped = line.rstrip()
            if stripped:
                log(stripped[:500])
            if is_run_cancelled(conv_id):
                terminate_processes(conv_id)
                break
        proc.wait()
        if is_run_cancelled(conv_id):
            raise RuntimeError("Cancelled")
        if proc.returncode != 0:
            # dcm2niix exits non-zero for warnings on some series; only fail when nothing was converted
            if not any(temp_dir.glob("*.nii.gz")):
                raise RuntimeError(f"dcm2niix failed (exit {proc.returncode})")
            log(f"[WARN] dcm2niix exited {proc.returncode} but produced NIfTI files – continuing")
    except Exception:
        if not is_run_cancelled(conv_id):
            mark(0, "error")
        raise
    mark(0, "completed")
    log("Series conversion complete")

    # --- Phase 2: Analyze + snapshots ---
    mark(1, "running")
    niftis = sorted(temp_dir.glob("*.nii.gz"))
    log(f"Found {len(niftis)} NIfTI files — analyzing...")

    scans = []
    for nifti in niftis:
        json_path = nifti.with_suffix("").with_suffix(".json")
        try:
            meta: Dict = json.loads(json_path.read_text()) if json_path.exists() else {}
        except Exception:
            meta = {}

        series_desc = meta.get("SeriesDescription", nifti.stem)
        inferred = _infer_modality(series_desc)

        try:
            import nibabel as nib
            img = nib.load(str(nifti))
            shape = img.shape
            zooms = img.header.get_zooms()[:3]
            n_slices = int(shape[2]) if len(shape) >= 3 else 0
            dims_str = "×".join(str(s) for s in shape[:3])
            if len(shape) > 3:
                dims_str += f"×{shape[3]}"
            res_str = f"{float(zooms[0]):.2f}×{float(zooms[1]):.2f}×{float(zooms[2]):.2f} mm"
        except Exception as e:
            log(f"[WARN] Cannot read {nifti.name}: {e}")
            continue

        if n_slices < 4:
            log(f"Skipping {nifti.name} (too few slices: {n_slices})")
            continue

        snapshot = _generate_snapshot(str(nifti))
        if snapshot is None:
            log(f"[WARN] Preview failed for {nifti.name}")

        scan: Dict[str, Any] = {
            "src_path": str(nifti),
            "filename": nifti.name,
            "series_description": series_desc,
            "inferred_modality": inferred,
            "dimensions": dims_str,
            "resolution": res_str,
            "slice_count": n_slices,
            "snapshot": snapshot,
        }
        scans.append(scan)
        log(f"  {nifti.name}: {dims_str} @ {res_str} → {inferred}")

    mark(1, "completed")

    if is_run_cancelled(conv_id):
        raise RuntimeError("Cancelled")

    with CONV_LOCK:
        CONVERSIONS[conv_id]["scans"] = scans
        CONVERSIONS[conv_id]["status"] = "review"
        CONVERSIONS[conv_id]["message"] = f"Ready for review ({len(scans)} scans)"

    with RUN_LOCK:
        if conv_id in RUNS:
            RUNS[conv_id]["status"] = "review"
            RUNS[conv_id]["message"] = "Ready for review"

    log(f"[DONE] {len(scans)} scans ready for review.")


_CONVERSION_MODALITIES = frozenset({"T1w", "T1c", "T2w", "FLAIR", "dwi"})


def finalize_conversion(conv_id: str, assignments: Dict[str, str]) -> Dict:
    """
    Organize confirmed scans into BIDS structure.
    assignments: {src_path: 'T1w' | 'T1c' | 'T2w' | 'FLAIR' | 'dwi' | 'skip'}
    """
    with CONV_LOCK:
        data = dict(CONVERSIONS.get(conv_id, {}))
    if not data:
        raise ValueError(f"Conversion {conv_id} not found")

    subject_id: str = data["subject"]
    sp = SubjectPaths(subject_id)
    logs: List[str] = []

    def log(m: str):
        logs.append(m)
        append_conversion_log(conv_id, m)

    log(f"Finalizing import for subject {subject_id}")
    sp.main_folder.mkdir(parents=True, exist_ok=True)

    # Create standard BIDS scaffold (README, dataset_description.json, etc.)
    try:
        proc = subprocess.run(
            ["dcm2bids_scaffold", "-o", str(sp.main_folder), "--force"],
            capture_output=True, text=True
        )
        if proc.returncode == 0:
            log("BIDS scaffold created")
        else:
            log(f"[WARN] dcm2bids_scaffold exited {proc.returncode}: {proc.stderr.strip()[:200]}")
    except FileNotFoundError:
        log("[WARN] dcm2bids_scaffold not found — skipping scaffold")

    # Validate every assignment before copying anything: modality is interpolated
    # into a filename and src_path is client-supplied, so both are untrusted.
    temp_root = Path(data["temp_dir"]).resolve() if data.get("temp_dir") else None
    for src_path, modality in assignments.items():
        if modality == "skip":
            continue
        if modality not in _CONVERSION_MODALITIES:
            raise ValueError(f"Invalid modality: {modality!r}")
        if Path(src_path).exists():
            resolved = Path(src_path).resolve()
            if temp_root is None or not resolved.is_relative_to(temp_root):
                raise ValueError(f"Source is outside the conversion directory: {src_path}")

    # Several scans assigned the same modality must not overwrite each other: the first keeps the
    # canonical name (the pipeline looks for sub-<id>_<modality>), later ones get BIDS run-02, run-03...
    seen_runs: Dict[str, int] = {}

    for src_path, modality in assignments.items():
        if modality == "skip":
            continue
        src = Path(src_path)
        if not src.exists():
            log(f"[WARN] Source missing: {src_path}")
            continue

        seen_runs[modality] = seen_runs.get(modality, 0) + 1
        run_n = seen_runs[modality]
        stem = f"sub-{subject_id}" + (f"_run-{run_n:02d}" if run_n > 1 else "")

        if modality == "dwi":
            sp.native_dwi.mkdir(parents=True, exist_ok=True)
            dst = sp.native_dwi / f"{stem}_dwi.nii.gz"
            shutil.copy2(src, dst)
            log(f"Saved DWI: {dst.name}")
            for ext in [".bvec", ".bval"]:
                sidecar = src.with_suffix("").with_suffix(ext)
                if sidecar.exists():
                    shutil.copy2(sidecar, sp.native_dwi / f"{stem}_dwi{ext}")
            json_src = src.with_suffix("").with_suffix(".json")
            if json_src.exists():
                dst_json = sp.native_dwi / f"{stem}_dwi.json"
                shutil.copy2(json_src, dst_json)
                # Patch missing fields required by QSIPrep
                try:
                    jdata = json.loads(dst_json.read_text())
                    modified = False
                    if "TotalReadoutTime" not in jdata and "EstimatedTotalReadoutTime" in jdata:
                        jdata["TotalReadoutTime"] = jdata["EstimatedTotalReadoutTime"]
                        modified = True
                    if "PhaseEncodingDirection" not in jdata and "PhaseEncodingAxis" in jdata:
                        jdata["PhaseEncodingDirection"] = jdata["PhaseEncodingAxis"]
                        modified = True
                    if modified:
                        dst_json.write_text(json.dumps(jdata, indent=2))
                        log(f"Patched {dst_json.name}")
                except Exception as e:
                    log(f"[WARN] JSON patch failed: {e}")
        else:
            sp.native_anat.mkdir(parents=True, exist_ok=True)
            dst = sp.native_anat / f"{stem}_{modality}.nii.gz"
            shutil.copy2(src, dst)
            log(f"Saved {modality}: {dst.name}")
            json_src = src.with_suffix("").with_suffix(".json")
            if json_src.exists():
                shutil.copy2(json_src, sp.native_anat / f"{stem}_{modality}.json")

    # Cleanup temp dir
    temp_dir = data.get("temp_dir")
    if temp_dir and Path(temp_dir).exists():
        shutil.rmtree(temp_dir, ignore_errors=True)
        log("Temp files cleaned up")

    with CONV_LOCK:
        CONVERSIONS[conv_id]["status"] = "ok"
        CONVERSIONS[conv_id]["message"] = "Import complete"

    with RUN_LOCK:
        if conv_id in RUNS:
            RUNS[conv_id]["status"] = "completed"
            RUNS[conv_id]["message"] = "Import complete"
            for mp in RUNS[conv_id].get("module_progress", []):
                if mp["status"] in ("running", "pending"):
                    mp["status"] = "completed"

    log("[DONE] Import complete.")
    return {"status": "ok", "subject_id": subject_id, "logs": logs}

def _param_schema_inputs(module: str) -> List[Dict[str, Any]]:
    """Schema inputs (kind='param') for the module's registered ParamSpecs."""
    from .modules.params import get_param_specs
    out: List[Dict[str, Any]] = []
    for sp in get_param_specs(module):
        vw = sp.visible_when
        if sp.framework:
            fw = {"field": "choice", "equals": sp.framework}
            vw = fw if not vw else {"all": [fw, vw]}
        labels = sp.option_labels or {}
        item = {
            "name": sp.name, "kind": "param", "type": sp.type, "default": sp.default, "tier": sp.tier,
            "label": sp.label, "labelKey": f"options.params.{module}.{sp.name}.label",
            "help": sp.help, "helpKey": f"options.params.{module}.{sp.name}.help",
            "min": sp.min, "max": sp.max, "step": sp.step, "unit": sp.unit,
            "options": [{"value": o, "label": labels.get(o, str(o))} for o in sp.options] if sp.options else None,
            "visibleWhen": vw, "group": sp.group, "nullable": sp.nullable or None,
        }
        out.append({k: v for k, v in item.items() if v is not None})
    return out

def get_module_options(module: str, subject_id: Optional[str] = None) -> Dict:
    """Return structured options for a module using in-code definitions.

    Replaces legacy bash option file parsing. Supports static choice definitions
    plus dynamic resource discovery (e.g., ROI bundle list, TractSeg common bundles).

    Option schema returned:
      {
        module: str,
        hasOptions: bool,
        choices: [ { value, label, meta } ],  # for single-select algorithms/frameworks
        default: <value>,
        inputs: [ { name, type, label, [default], [visibleWhen] ... } ]
      }

    visibleWhen (optional) is a small expression the frontend can evaluate, e.g.,
      { field: 'choice', equals: 'TractSeg' } to conditionally show inputs.
    """
    result: Dict[str, Any] = {"module": module, "hasOptions": False}

    # Helper to add algorithm/framework choices
    def set_choices(choices: List[Dict[str, Any]], default_idx: int = 0, multi_select: bool = False, default_values: List[str] = None):
        if not choices:
            return
        result['choices'] = choices
        if multi_select:
            result['multiSelect'] = True
            result['defaults'] = default_values or []
        else:
            result['default'] = choices[min(default_idx, len(choices)-1)]['value']
        result['hasOptions'] = True

    inputs: List[Dict[str, Any]] = []

    # Reconstruction algorithms
    if module == 'reconstruction':
        set_choices([
            {"value": "dsi_studio_gqi", "label": "DSI Studio GQI", "meta": "Deterministic"},
            {"value": "mrtrix_singleshell_ss3t_noACT", "label": "Mrtrix3 SS (no ACT)", "meta": "Probabilistic"},
            {"value": "mrtrix_singleshell_ss3t_ACT-hsvs", "label": "Mrtrix3 SS (with ACT)", "meta": "Probabilistic (recommended)"},
        ], default_idx=2)

    # Autotracking frameworks + optional bundles multi-select for TractSeg
    elif module == 'autotracking':
        set_choices([
            {"value": "BundleSeg", "label": "BundleSeg", "meta": "K-D tree clustering"},
            {"value": "TractSeg", "label": "TractSeg", "meta": "CNN segmentation + tracking"},
        ], default_idx=0)
        # Full TractSeg bundle definitions list (values only, no descriptions)
        tractseg_bundles = [
            'AF_left','AF_right','ATR_left','ATR_right','CA','CC_1','CC_2','CC_3','CC_4','CC_5','CC_6','CC_7',
            'CG_left','CG_right','CST_left','CST_right','MLF_left','MLF_right','FPT_left','FPT_right','FX_left','FX_right',
            'ICP_left','ICP_right','IFO_left','IFO_right','ILF_left','ILF_right','MCP','OR_left','OR_right','POPT_left',
            'POPT_right','SCP_left','SCP_right','SLF_I_left','SLF_I_right','SLF_II_left','SLF_II_right','SLF_III_left',
            'SLF_III_right','STR_left','STR_right','UF_left','UF_right','CC','T_PREF_left','T_PREF_right','T_PREM_left',
            'T_PREM_right','T_PREC_left','T_PREC_right','T_POSTC_left','T_POSTC_right','T_PAR_left','T_PAR_right',
            'T_OCC_left','T_OCC_right','ST_FO_left','ST_FO_right','ST_PREF_left','ST_PREF_right','ST_PREM_left',
            'ST_PREM_right','ST_PREC_left','ST_PREC_right','ST_POSTC_left','ST_POSTC_right','ST_PAR_left','ST_PAR_right',
            'ST_OCC_left','ST_OCC_right'
        ]
        inputs.append({
            "name": "bundles", "type": "select", "label": "Bundles (TractSeg)",
            "options": [{"value": b, "label": b} for b in tractseg_bundles],
            "multiple": True,
            "default": [],
            "visibleWhen": {"field": "choice", "equals": "TractSeg"}
        })

    # Brain structure segmentation (FreeSurfer) workflows
    elif module == 'segmentBrainStructures':
        set_choices([
            {"value": "synthseg", "label": "SynthSeg", "meta": "Fast CNN segmentation"},
            {"value": "fastsurfer", "label": "FastSurfer", "meta": "Deep learning accelerated"},
        ], default_idx=0)

        # FastSurfer options (shown only when fastsurfer is selected)
        inputs.append({
            "name": "fastsurferOptions",
            "type": "choices",
            "label": "FastSurfer Options",
            "choices": [
                {"value": "skipSurface", "label": "Skip surface reconstruction", "meta": "Segmentation only"}
            ],
            "multiSelect": True,
            "default": ["skipSurface"],
            "visibleWhen": {"field": "choice", "equals": "fastsurfer"}
        })

        # SynthSeg options (shown only when synthseg is selected)
        inputs.append({
            "name": "synthsegOptions",
            "type": "choices",
            "label": "SynthSeg Options",
            "choices": [
                {"value": "useSynthSR", "label": "Use SynthSR pre-processing", "meta": "Resolution enhancement"}
            ],
            "multiSelect": True,
            "default": [],
            "visibleWhen": {"field": "choice", "equals": "synthseg"}
        })

    elif module == 'lesionSegmentation':
        # No options needed - auto-discovers modalities from preprocessed folder
        pass

    # Track specific bundles (ROI based) – dynamic ROI folder discovery
    elif module == 'trackBundles':
        # Automatic bundle tracking: discovers ROI folders and tracks missing bundles
        # No manual selection needed - module automatically tracks all bundles with ROIs that don't have TCK files yet
        result['hasOptions'] = False

    inputs.extend(_param_schema_inputs(module))

    if inputs:
        result['inputs'] = inputs
        result['hasOptions'] = True
    return result

def get_conversion_status(conv_id: str) -> Dict:
    """Return status for an asynchronous DICOM->BIDS conversion job."""
    with CONV_LOCK:
        data = CONVERSIONS.get(conv_id)
        if not data:
            return {"status": "unknown", "message": "Conversion not found"}
        if data.get('status') == 'running' and 'started' in data:
            data['elapsed'] = time.time() - data['started']
        return data

def get_available_modules() -> Dict:
    """Return available modules formatted for multi-subject selector.
    
    Returns modules grouped by category with icons and metadata for UI display.
    Similar to set_choices format but for modules instead of options.
    """
    # Group modules by category using the MENU structure
    categories = {
        "Basic": ["preprocessing", "reconstruction"],
        "Tracts": ["autotracking", "trackBundles"],
        "Segmentation": ["segmentBrainStructures"],
        "Other": ["lesionInpainting", "lesionSegmentation"]
    }

    # Module display info with icons and descriptions
    module_info = {
        "preprocessing": {"icon": "solar:refresh-bold-duotone", "label": "Preprocessing", "description": "Motion correction, distortion correction"},
        "reconstruction": {"icon": "solar:pulse-bold-duotone", "label": "Reconstruction", "description": "Fiber orientation distributions"},
        "autotracking": {"icon": "solar:magnifer-bold-duotone", "label": "Auto tracking", "description": "Automated tract segmentation"},
        "trackBundles": {"icon": "solar:target-bold-duotone", "label": "Bundle tracking", "description": "Automatic ROI-based tracking"},
        "segmentBrainStructures": {"icon": "solar:widget-bold-duotone", "label": "Brain structures", "description": "Cortical/subcortical parcellation"},
        "lesionInpainting": {"icon": "solar:palette-bold-duotone", "label": "Lesion inpainting", "description": "Lesion inpainting from the healthy side"},
        "lesionSegmentation": {"icon": "solar:scanner-bold-duotone", "label": "Lesion segmentation", "description": "GlioMODA glioma lesion segmentation"},
    }

    # Filter by available modules (those with executors)
    from .modules import MODULE_EXECUTORS

    result = []
    for category, module_list in categories.items():
        available_modules = []
        for module in module_list:
            if module in MODULE_EXECUTORS and module in module_info:
                info = module_info[module]
                available_modules.append({
                    "value": module,
                    "label": info["label"],
                    "icon": info["icon"],
                    "description": info["description"]
                })

        if available_modules:
            result.append({
                "category": category,
                "modules": available_modules
            })

    return {"categories": result}

def get_module_options_multi_subject(module: str) -> Dict:
    """Return module options filtered for multi-subject mode.
    
    For multi-subject mode:
    - convertTractograms: Remove tract selection (assume all tracts)
    - trackBundles: Remove bundle selection (assume all bundles)
    - filterTractograms: Remove tract selection (assume all tracts)
    - Other modules: Return normal options
    """
    # Get the normal options first
    normal_options = get_module_options(module, None)

    if not normal_options.get('hasOptions'):
        return normal_options

    # For these modules, remove file/tract selection inputs in multi-subject mode
    modules_with_tract_filtering = ["trackBundles"]

    if module in modules_with_tract_filtering:
        # Remove inputs that are related to tract/bundle/file selection
        filtered_inputs = []
        if normal_options.get('inputs'):
            for inp in normal_options['inputs']:
                input_name = inp.get('name', '').lower()
                # Skip inputs related to file/tract selection
                if input_name in ['tracts', 'bundles', 'files']:
                    continue
                filtered_inputs.append(inp)

        # Create filtered options
        filtered_options = normal_options.copy()
        filtered_options['inputs'] = filtered_inputs
        return filtered_options

    return normal_options

def start_multi_subject_run(subject_ids: List[str], modules: List[str], algorithm: Optional[str] = None, module_options: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """Start runs for multiple subjects with the same module configuration.
    
    Auto-resolves missing dependencies per subject based on available outputs.
    
    Returns dict with:
        run_ids: list of run IDs for tracking individual subject progress
        auto_added_modules: dict mapping subject_id to list of auto-added module names
    """
    run_ids = []
    auto_added_modules = {}

    for subject_id in subject_ids:
        try:
            sp = SubjectPaths(subject_id)
            # Resolve dependencies for this specific subject
            resolved_modules = ensure_act_prerequisites(
                sp, resolve_module_dependencies(sp, modules), module_options)

            # Track which modules were auto-added
            original_set = set(modules)
            resolved_set = set(resolved_modules)
            auto_added = list(resolved_set - original_set)
            if auto_added:
                auto_added_modules[subject_id] = auto_added
                print(f"Auto-resolved dependencies for {subject_id}: {', '.join(auto_added)}")

            run_id = start_run(subject_id, resolved_modules, algorithm, module_options or {})
            run_ids.append(run_id)
        except Exception as e:
            # Log error but continue with other subjects
            print(f"Failed to start run for subject {subject_id}: {e}")
            continue

    return {
        "run_ids": run_ids,
        "auto_added_modules": auto_added_modules
    }


# ----------------------------------------------------------------------------------
# System dependency checks for module availability (no installation here)
# ----------------------------------------------------------------------------------
def system_dependency_status() -> Dict[str, Any]:
    """Compute system/tooling dependencies and which modules are locked.

    Rules:
      - docker required for: preprocessing (QSIPrep), reconstruction (QSirecon),
        lesionInpainting (deepmi/LIT), segmentBrainStructures fastsurfer option
      - SynthSeg option requires synthseg_root path (config.json) to exist
      - SynthSR (optional for SynthSeg) requires synthsr_root if enabled; we only report its presence
      - recon-all-clinical option requires FREESURFER_HOME with SetUpFreeSurfer.sh present
      - LIT working directory (config.json key "LIT") is required by lesionInpainting
      - autotracking/BundleSeg requires scilpy (checked via check_optional_dependency)
      - autotracking/TractSeg requires tractseg (checked via check_optional_dependency)

    Returns a dict suitable for frontend consumption with locked modules and reasons.
    """
    import shutil as _sh
    from .services.dependency_install import docker_cli as _docker_cli
    tools = {
        "docker": bool(_docker_cli()),
        "nvidia_smi": bool(_sh.which('nvidia-smi')),
        "mrtrix3": bool(_sh.which('mrconvert')),
        "ants": bool(_sh.which('antsRegistration')),
        "slicer": bool(_sh.which('Slicer') or _sh.which('3DSlicer')),
    }
    # Tool configuration lives in writable application state, with the bundled
    # source config retained as a read-only fallback during source development.
    cfg = TOOL_PATHS.read_tool_config()
    synthseg_root = None
    synthsr_root = None
    lit_root = None
    try:
        synthseg_root = cfg.get('synthseg_root')
        synthsr_root = cfg.get('synthsr_root')
        lit_root = cfg.get('LIT')
    except Exception:
        pass
    def _exists(p: Optional[str]) -> bool:
        try:
            return bool(p) and (Path(str(p)).exists())
        except Exception:
            return False
    fs_home = os.environ.get('FREESURFER_HOME')
    fs_setup_exists = False
    if fs_home:
        try:
            fs_setup_exists = (Path(fs_home) / 'SetUpFreeSurfer.sh').exists()
        except Exception:
            fs_setup_exists = False
    tools.update({
        "synthseg_configured": _exists(synthseg_root),
        "synthsr_configured": _exists(synthsr_root),
        "lit_configured": _exists(lit_root),
        "freesurfer_home": bool(fs_home),
        "freesurfer_setup": fs_setup_exists,
    })

    # Per-module locks
    modules: Dict[str, Dict[str, Any]] = {}

    # Preprocessing requires docker (QSIPrep)
    if not tools['docker']:
        modules['preprocessing'] = {
            "locked": True,
            "reason": "Docker is required for preprocessing (QSIPrep)"
        }

    # Reconstruction requires docker (QSirecon)
    if not tools['docker']:
        modules['reconstruction'] = {
            "locked": True,
            "reason": "Docker is required for reconstruction (QSirecon)"
        }

    # Lesion inpainting requires docker and LIT working directory
    if not tools['docker'] or not tools['lit_configured']:
        reasons = []
        if not tools['docker']:
            reasons.append('Docker is required for lesion inpainting (deepmi/LIT)')
        if not tools['lit_configured']:
            reasons.append('LIT working directory not configured (config.json "LIT")')
        modules['lesionInpainting'] = {
            "locked": True,
            "reason": '; '.join(reasons)
        }

    # Segment brain structures: compute option-level locks and module-level lock if all options blocked
    optionLocks: Dict[str, Optional[str]] = {}
    # fastsurfer via docker
    if not tools['docker']:
        optionLocks['fastsurfer'] = 'Docker required for FastSurfer'
    else:
        optionLocks['fastsurfer'] = None
    # synthseg via local install path
    if not tools['synthseg_configured']:
        optionLocks['synthseg'] = 'SynthSeg path not configured in config.json'
    else:
        optionLocks['synthseg'] = None

    if all(reason for reason in optionLocks.values()):
        modules['segmentBrainStructures'] = {
            "locked": True,
            "reason": 'All segmentation options unavailable: ' + '; '.join([f"{k}: {v}" for k,v in optionLocks.items() if v]),
            "optionLocks": optionLocks
        }
    else:
        modules['segmentBrainStructures'] = {
            "locked": False,
            "optionLocks": optionLocks
        }

    # Autotracking: per-framework option locks using unified check_optional_dependency()
    scilpy_ok = check_optional_dependency("scilpy")["installed"]
    tractseg_ok = check_optional_dependency("tractseg")["installed"]
    gliomoda_ok = check_optional_dependency("gliomoda")["installed"]
    tools['scilpy'] = scilpy_ok
    tools['tractseg'] = tractseg_ok
    tools['gliomoda'] = gliomoda_ok

    auto_option_locks: Dict[str, Optional[str]] = {}
    auto_option_locks['BundleSeg'] = None if scilpy_ok else 'Scilpy not installed (pip install scilpy)'
    auto_option_locks['TractSeg'] = None if tractseg_ok else 'TractSeg not installed (pip install TractSeg)'

    if all(reason for reason in auto_option_locks.values()):
        modules['autotracking'] = {
            "locked": True,
            "reason": 'All autotracking frameworks unavailable: ' + '; '.join([f"{k}: {v}" for k, v in auto_option_locks.items() if v]),
            "optionLocks": auto_option_locks
        }
    else:
        modules['autotracking'] = {
            "locked": False,
            "optionLocks": auto_option_locks
        }

    if not gliomoda_ok:
        modules['lesionSegmentation'] = {
            "locked": True,
            "reason": 'GlioMODA not installed (install optional dependency gliomoda)'
        }

    # Track bundles requires MRtrix3
    if not tools['mrtrix3']:
        modules['trackBundles'] = {
            "locked": True,
            "reason": 'MRtrix3 not installed (required for tractography)'
        }

    # Return structured result
    return {
        "tools": tools,
        "modules": modules
    }

# ----------------------------------------------------------------------------------
# Optional dependencies for installation
# ----------------------------------------------------------------------------------
OPTIONAL_DEPENDENCIES = {
    "docker": {
        "size_estimate": "~1.5 GB download, ~4 GB installed",
        "name": "Docker",
        "description": "Container runtime for QSIPrep, QSirecon, and LIT",
        "check_command": "docker --version",
        "installable": True,
        "install_type": "installer",
        "installer": "docker",
        "install_instructions": {
            "macos": "Download Docker Desktop from https://docs.docker.com/desktop/setup/install/mac-install/\n1. Download Docker.dmg\n2. Double-click Docker.dmg and drag Docker to Applications\n3. Double-click Docker.app to start\n4. Accept the subscription agreement",
            "linux": "Install Docker Engine from https://docs.docker.com/engine/install/\nFollow the instructions for your distribution (Ubuntu, Debian, CentOS, etc.)",
            "windows": "Install Docker Desktop from https://docs.docker.com/desktop/setup/install/windows/\n1. Download Docker Desktop Installer.exe\n2. Run the installer and follow the prompts\n3. Start Docker Desktop from the Start menu",
            "url": "https://docs.docker.com/get-docker/"
        }
    },
    "freesurfer": {
        "size_estimate": "~4 GB download, ~12 GB installed",
        "name": "FreeSurfer",
        "description": "Brain segmentation and cortical reconstruction",
        "check_command": "recon-all --version",
        "installable": True,
        "install_type": "installer",
        "installer": "freesurfer",
        "install_instructions": {
            "macos": "Download from https://surfer.nmr.mgh.harvard.edu/pub/dist/freesurfer/8.2.0/\n1. Download the macOS installer package (arm64 for Apple Silicon, x86_64 for Intel)\n2. Install the package (requires administrator password and license)\n3. FREESURFER_HOME will be detected automatically\n4. Source the FreeSurfer setup script",
            "linux": "Download from https://surfer.nmr.mgh.harvard.edu/pub/dist/freesurfer/8.2.0/\nUbuntu only (22.04 or newer, x86_64):\n1. Download the Ubuntu .deb package\n2. Install with: sudo apt-get install -y ./freesurfer_ubuntu*.deb\n3. FREESURFER_HOME will be detected automatically\n4. Source the FreeSurfer setup script",
            "windows": "FreeSurfer requires Linux or macOS. Use WSL2 on Windows:\n1. Install WSL2 from Microsoft Store\n2. Install an X-server (e.g., VcXsrv)\n3. Install FreeSurfer in WSL2 Ubuntu",
            "url": "https://surfer.nmr.mgh.harvard.edu/fswiki/DownloadAndInstall"
        }
    },
    "synthstrip": {
        "size_estimate": "~1.5 GB Docker image",
        "name": "SynthStrip",
        "description": "Skull stripping for any brain MRI",
        "check_command": "docker image inspect freesurfer/synthstrip:1.8",
        "fixed_version": "1.8",
        "requires": ["docker"],
        "installable": True,
        "install_type": "docker_image",
        "install_command": "docker pull --platform linux/amd64 freesurfer/synthstrip:1.8",
        "uninstall_images": ["freesurfer/synthstrip:1.8-gpu"],
        "install_instructions": {
            "url": "https://surfer.nmr.mgh.harvard.edu/docs/synthstrip/",
            "macos": "Requires Docker.\ndocker pull --platform linux/amd64 freesurfer/synthstrip:1.8",
            "linux": "Requires Docker.\ndocker pull --platform linux/amd64 freesurfer/synthstrip:1.8"
        }
    },
    "mrtrix3": {
        "size_estimate": "~150 MB",
        "name": "MRtrix3",
        "description": "Diffusion MRI tractography toolkit",
        "check_command": "mrconvert --version",
        "installable": False,  # pip's `mrtrix3` is only the Python scripts; mrconvert & co. are host binaries
        "install_instructions": {
            "macos": "Download the application package from https://www.mrtrix.org/download/macos-application\nOr install via Anaconda: conda install -c conda-forge mrtrix3\nMake sure mrconvert is on your PATH, then reopen Meridian.",
            "linux": "Download from https://www.mrtrix.org/download/linux-anaconda\nOr install via Anaconda: conda install -c conda-forge mrtrix3\nMake sure mrconvert is on your PATH, then reopen Meridian.",
            "windows": "Install via MSYS2: https://www.mrtrix.org/download/windows-msys2\nOr use WSL2 and follow Linux instructions",
            "url": "https://www.mrtrix.org/download/"
        }
    },
    "ants": {
        "size_estimate": "~500 MB",
        "name": "ANTs",
        "description": "Advanced Normalization Tools for image registration",
        "check_command": "antsRegistration --version",
        "installable": False,  # antspy is a Python wrapper; Meridian needs the antsRegistration host binaries
        "install_instructions": {
            "macos": "Download pre-built binaries from https://github.com/ANTsX/ANTs/releases\nOr: conda install -c conda-forge ants\nMake sure antsRegistration is on your PATH, then reopen Meridian.",
            "linux": "Download pre-built binaries from https://github.com/ANTsX/ANTs/releases\nOr: conda install -c conda-forge ants\nMake sure antsRegistration is on your PATH, then reopen Meridian.",
            "url": "https://github.com/ANTsX/ANTs"
        }
    },
    "tractseg": {
        "size_estimate": "~3 GB",
        "name": "TractSeg",
        "description": "CNN-based tractography segmentation framework",
        "check_command": "{python} -m pip show TractSeg",
        "install_command": "uv pip install TractSeg torch 'numpy<2'",
        "installable": True,
        "install_type": "pip",
        "python_version": "3.10",
        "install_env": {"SKLEARN_ALLOW_DEPRECATED_SKLEARN_PACKAGE_INSTALL": "True"},
        "install_instructions": {
            "pip": "Installed in dedicated uv venv with Python 3.10 for compatibility\nRequires: PyTorch, MRtrix3 (>= 3.0 RC3), FSL (optional for preprocessing), xvfb (for plotting)\nFor speedup: pip install https://github.com/MIC-DKFZ/TractSeg/archive/cython_tracking.zip",
            "docker": "Docker image available: docker run wasserth/tractseg_container:master",
            "url": "https://github.com/MIC-DKFZ/TractSeg"
        }
    },
    "scilpy": {
        "size_estimate": "~2 GB",
        "name": "Scilpy",
        "description": "Tractography and diffusion MRI toolkit, including BundleSeg",
        "check_command": "{python} -m pip show scilpy",
        "install_command": "uv pip install scilpy",
        "installable": True,
        "install_type": "pip",
        "python_version": "3.11",
        "install_instructions": {
            "pip": "Installed in dedicated uv venv with Python 3.11 for compatibility\nOfficial: uv pip install scilpy\nOn Linux, may need additional libraries for COMMIT/AMICO",
            "url": "https://scilpy.readthedocs.io/"
        }
    },
    "synthseg": {
        "size_estimate": "~3 GB",
        "name": "SynthSeg",
        "description": "Brain structure segmentation",
        "check_command": None,
        "installable": True,
        "install_type": "git",
        "python_version": "3.11",
        "git_url": "https://github.com/BBillot/SynthSeg.git",
        "config_key": "synthseg_root",
        "script_path": "scripts/commands/SynthSeg_predict.py",
        "install_instructions": {
            "setup": "Auto-installed via git clone into Meridian/tools/SynthSeg.\nSynthSeg 2.0 models are copied from $FREESURFER_HOME/models (FreeSurfer 7.4+) or tools/synthseg_models/ during installation.\nMissing weights are downloaded automatically from the MIT archive linked by the SynthSeg author (https://github.com/BBillot/SynthSeg/issues/114#issuecomment-3542056924).\nsynthseg_root in config.json is set automatically after installation.\nUses Python 3.11 for ML compatibility.",
            "url": "https://github.com/BBillot/SynthSeg"
        }
    },
    "synthsr": {
        "size_estimate": "~3 GB",
        "name": "SynthSR",
        "description": "MRI super-resolution",
        "check_command": None,
        "installable": True,
        "install_type": "git",
        "python_version": "3.11",
        "git_url": "https://github.com/BBillot/SynthSR.git",
        "config_key": "synthsr_root",
        "script_path": "scripts/predict_command_line.py",
        "install_instructions": {
            "pip": "Installed in dedicated uv venv with Python 3.11 for ML compatibility\npip install tensorflow<2.13",
            "url": "https://github.com/BBillot/SynthSR"
        }
    },
    "lit": {
        "size_estimate": "~15 GB (Docker image)",
        "name": "LIT",
        "description": "Lesion inpainting from the healthy side",
        "check_command": None,
        "requires": ["docker"],
        "installable": True,
        "install_type": "git",
        "git_url": "https://github.com/Deep-MI/neurolit.git",
        "config_key": "LIT",
        "docker_image": "deepmi/lit:0.5.0",
        "uninstall_images": ["deepmi/lit:0.5.0"],
        "install_instructions": {
            "setup": "Auto-installed via git clone into Meridian/tools/neurolit.\nLIT in config.json is set automatically after installation.\nRequires Docker for running inference.",
            "url": "https://github.com/Deep-MI/neurolit"
        }
    },
    "gliomoda": {
        "size_estimate": "~2 GB",
        "name": "GlioMODA",
        "description": "Glioma lesion segmentation",
        "check_command": "{python} -m pip show gliomoda",
        "install_command": "uv pip install gliomoda 'brainles-preprocessing[itk-elastix,synthstrip]>=0.6.14'",
        "installable": True,
        "install_type": "pip",
        "python_version": "3.10",
        "install_instructions": {
            "pip": "Installed in a dedicated uv venv with Python 3.10\nIncludes brainles-preprocessing for intensity normalization and SynthStrip skull stripping.\nRequires native T1w (non-contrast), optional FLAIR and T2w images from subject's anat folder.",
            "url": "https://github.com/BrainLesion/GlioMODA"
        }
    },
    "nii2mesh": {
        "size_estimate": "~5 MB",
        "name": "nii2mesh",
        "description": "Mesh generation for 3D glass surfaces, skin meshes and scene exports",
        "check_command": None,
        "installable": False,
        "install_instructions": {
            "macos": "Build from https://github.com/neurolabusc/nii2mesh (make in the src folder, needs Xcode Command Line Tools)\nPlace the nii2mesh binary on your PATH (e.g. /usr/local/bin), then reopen Meridian.",
            "linux": "Build from https://github.com/neurolabusc/nii2mesh (make in the src folder)\nPlace the nii2mesh binary on your PATH (e.g. /usr/local/bin), then reopen Meridian.",
            "url": "https://github.com/neurolabusc/nii2mesh"
        }
    },
    "dsi_studio": {
        "size_estimate": "~300 MB",
        "name": "DSI Studio",
        "description": "Diffusion MRI analysis and visualization tool",
        "check_command": None,
        "installable": False,
        "install_instructions": {
            "macos": "Download from https://dsi-studio.labsolver.org/\n1. Download the macOS application package\n2. Extract and place dsi_studio.app in /Applications/\n3. The app will be detected automatically",
            "linux": "Download from https://dsi-studio.labsolver.org/\n1. Download the Linux package\n2. Extract and install following the instructions\n3. Ensure dsi_studio command is in your PATH",
            "url": "https://dsi-studio.labsolver.org/"
        }
    },
}

def is_dependency_installable(dep: Dict[str, Any]) -> bool:
    """One-click installers are supported on macOS and Linux only."""
    if not dep.get("installable"):
        return False
    if dep.get("install_type") == "installer":
        return platform.system().lower() in ("darwin", "linux")
    return True


def check_optional_dependency(dep_key: str) -> Dict[str, Any]:
    """Check if an optional dependency is installed (including managed artifacts)."""
    return _check_optional_dependency_base(dep_key)


def _check_optional_dependency_base(dep_key: str) -> Dict[str, Any]:
    """Check if an optional dependency is installed."""
    dep = OPTIONAL_DEPENDENCIES.get(dep_key)
    if not dep:
        return {"installed": False, "error": "Unknown dependency"}

    git_url = dep.get("git_url", "")
    repo_name = git_url.rstrip("/").split("/")[-1].removesuffix(".git") if git_url else None

    # Check configured repositories through the shared tool config.  A managed
    # checkout wins over the source-tree fallback returned by installed_tool().
    config_key = dep.get("config_key")
    script_path = dep.get("script_path")
    if config_key:
        try:
            cfg = TOOL_PATHS.read_tool_config()
        except Exception as e:
            return {"installed": False, "error": f"Failed to read tool config: {e}"}
        configured = cfg.get(config_key)
        discovered = TOOL_PATHS.installed_tool(repo_name) if repo_name else None
        config_path = discovered or (Path(str(configured)) if configured else None)
        if config_path is None:
            return {
                "installed": False,
                "version": None,
                "error": f"Path not configured in config.json ({config_key})",
            }
        if not config_path.exists():
            return {
                "installed": False,
                "version": None,
                "error": f"Path not found: {config_path} (configure {config_key} in config.json)",
            }
        if dep_key == "synthseg":
            from .services.dependency_install import SYNTHSEG_REQUIRED_MODELS
            missing = [m for m in SYNTHSEG_REQUIRED_MODELS if not (config_path / "models" / m).is_file()]
            if missing:
                return {"installed": False, "version": None,
                        "error": f"SynthSeg model weights missing: {', '.join(missing)} (reinstall SynthSeg)"}
        if dep.get("install_type") == "git" and config_path.is_dir() and not any(config_path.iterdir()):
            return {"installed": False, "version": None, "error": f"Checkout is empty: {config_path} (reinstall)"}
        if script_path and not (config_path / script_path).exists():
            return {
                "installed": False,
                "version": None,
                "error": f"Script not found: {config_path / script_path} (check {config_key} path in config.json)",
            }
        if dep.get("install_type") == "git" and dep.get("python_version"):
            env_name = "ml" if dep_key in {"synthseg", "synthsr"} else dep_key
            environment = TOOL_PATHS.installed_environment(env_name)
            venv_python = environment / "bin" / "python" if environment else None
            if venv_python is None or not venv_python.exists():
                expected = TOOL_PATHS.environment_destination(env_name)
                return {
                    "installed": False,
                    "version": None,
                    "error": f"Venv not found at {expected} (dependency not fully installed)",
                }

    # Run check command if specified
    check_command = dep.get("check_command")
    if check_command:
        python_version = dep.get("python_version")
        if python_version:
            environment = TOOL_PATHS.installed_environment(dep_key)
            venv_python = environment / "bin" / "python" if environment else None
            if venv_python is None or not venv_python.exists():
                return {
                    "installed": False,
                    "version": None,
                    "error": f"Venv not found at {TOOL_PATHS.environment_destination(dep_key)} (dependency not installed)",
                }
            check_parts = shlex.split(check_command)
            if check_parts[-3:-1] == ["pip", "show"] or "pip show" in check_command:
                package = check_parts[-1]
                from .services.dependency_install import uv_binary
                uv = uv_binary()
                if uv:
                    argv = [uv, "pip", "show", "--python", str(venv_python), package]
                else:
                    argv = [
                        str(venv_python), "-c",
                        "import importlib.metadata as m; print('Version: ' + m.version(__import__('sys').argv[1]))",
                        package,
                    ]
            else:
                argv = [str(venv_python) if p == "{python}" else p for p in check_parts]
        else:
            check_parts = shlex.split(check_command)
            if "{python}" in check_parts:
                environment = TOOL_PATHS.installed_environment(dep_key)
                interpreter = environment / "bin" / "python" if environment else None
                if interpreter is None or not interpreter.exists():
                    return {
                        "installed": False,
                        "version": None,
                        "error": f"Managed Python environment not found at {TOOL_PATHS.environment_destination(dep_key)}",
                    }
                argv = [str(interpreter) if part == "{python}" else part for part in check_parts]
            else:
                argv = check_parts
        if dep_key in ("docker", "freesurfer", "synthstrip") and argv and shutil.which(argv[0]) is None:
            from .services.dependency_install import resolve_installed_binary
            located = resolve_installed_binary("docker" if dep_key == "synthstrip" else dep_key)
            if located:
                argv = [str(located)] + argv[1:]
                if dep_key == "freesurfer":
                    os.environ.setdefault("FREESURFER_HOME", str(Path(located).parent.parent))
        try:
            result = subprocess.run(
                argv,
                shell=False,
                capture_output=True,
                text=True,
                timeout=15
            )
            installed = result.returncode == 0
            version = None
            if installed and dep_key == "docker":
                from .services.dependency_install import docker_daemon_probe
                running, detail = docker_daemon_probe(argv[0])
                if not running:
                    return {"installed": False, "state": "not_running", "version": None,
                            "error": "Docker is installed but not running" + (f": {detail.splitlines()[-1]}" if detail else "")}
            if installed:
                stdout = (result.stdout or "").strip()
                # Parse "Version: X.Y.Z" line from `pip show` output if present
                for line in stdout.splitlines():
                    if line.lower().startswith("version:"):
                        version = line.split(":", 1)[1].strip()
                        break
                if version is None:
                    version = stdout.splitlines()[0] if stdout else None
                version = dep.get("fixed_version") or version
            error = None
            if not installed:
                stderr = (result.stderr or "").strip()
                error = stderr.splitlines()[-1] if stderr else f"Check failed (exit {result.returncode})"
            return {
                "installed": installed,
                "version": version,
                "error": error
            }
        except subprocess.TimeoutExpired:
            return {"installed": False, "error": "Check timeout"}
        except Exception as e:
            return {"installed": False, "error": str(e)}

    # For git-based installs without a check_command, verify clone + venv exist
    if dep.get("install_type") == "git":
        target = TOOL_PATHS.installed_tool(repo_name) if repo_name else None
        if target is None:
            expected = TOOL_PATHS.tool_destination(repo_name or dep_key)
            return {
                "installed": False,
                "version": None,
                "error": f"Repository not cloned at {expected}",
            }
        if dep.get("python_version"):
            env_name = "ml" if dep_key in {"synthseg", "synthsr"} else dep_key
            environment = TOOL_PATHS.installed_environment(env_name)
            venv_python = environment / "bin" / "python" if environment else None
            if venv_python is None or not venv_python.exists():
                return {
                    "installed": False,
                    "version": None,
                    "error": f"Venv not found at {TOOL_PATHS.environment_destination(env_name)} (run install)",
                }

    if dep_key == "nii2mesh":
        from .services.mesh import _nii2mesh_command
        if _nii2mesh_command():
            return {"installed": True, "version": None, "error": None}
        return {"installed": False, "version": None, "error": "nii2mesh not found in PATH"}

    # Special handling for DSI Studio (app-based dependency)
    if dep_key == "dsi_studio":
        import platform
        os_name = platform.system().lower()
        if os_name == "darwin":  # macOS
            dsi_studio_path = Path("/Applications/dsi_studio.app/Contents/MacOS/dsi_studio")
            if dsi_studio_path.exists():
                return {"installed": True, "version": None, "error": None}
            else:
                return {"installed": False, "version": None, "error": "DSI Studio app not found at /Applications/dsi_studio.app"}
        elif os_name == "linux":
            # Check if dsi_studio command is in PATH
            if shutil.which("dsi_studio"):
                return {"installed": True, "version": None, "error": None}
            else:
                return {"installed": False, "version": None, "error": "dsi_studio command not found in PATH"}
        else:
            return {"installed": False, "version": None, "error": "DSI Studio not supported on this platform"}

    # If no check command but config check passed, consider it installed
    return {
        "installed": True,
        "version": None,
        "error": None
    }

# System-level tools; everything else in OPTIONAL_DEPENDENCIES is a Python/git module.
HOST_TOOL_KEYS = ("docker", "freesurfer", "mrtrix3", "ants", "dsi_studio", "nii2mesh")

# Settings → Dependencies grouping (ids map to settings.dependencyGroups.* strings).
DEPENDENCY_GROUPS = {
    "docker": "runtime", "freesurfer": "runtime",
    "mrtrix3": "imaging", "ants": "imaging", "dsi_studio": "imaging", "nii2mesh": "imaging",
    "tractseg": "tractography", "scilpy": "tractography",
    "synthseg": "segmentation", "synthsr": "segmentation", "synthstrip": "segmentation",
    "gliomoda": "ai", "lit": "ai",
}


def get_all_optional_dependencies() -> Dict[str, Any]:
    """Get status of all optional dependencies."""
    import platform
    from .services.dependency_uninstall import is_uninstallable
    result = {}
    os_name = platform.system().lower()

    for key, dep in OPTIONAL_DEPENDENCIES.items():
        status = check_optional_dependency(key)
        result[key] = {
            "state": status.get("state") or ("installed" if status["installed"] else "not_installed"),
            "group": DEPENDENCY_GROUPS.get(key, "tractography"),
            "requires": dep.get("requires", []),
            "name": dep["name"],
            "description": dep["description"],
            "installed": status["installed"],
            "version": status.get("version"),
            "error": status.get("error"),
            "installable": is_dependency_installable(dep),
            "uninstallable": is_uninstallable(key, bool(status["installed"])),
            "category": "host" if key in HOST_TOOL_KEYS else "python",
            "size_estimate": dep.get("size_estimate"),
            "install_instructions": dep.get("install_instructions"),
            "install_command": dep.get("install_command"),
            "config_key": dep.get("config_key"),
            "script_path": dep.get("script_path"),
            "os": os_name
        }
    return result
