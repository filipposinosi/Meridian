from __future__ import annotations

import hashlib
import json
import shutil
import sys
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

from .exec_utils import default_logger, run_cmd, resolve_python_environment
from .autotracking import ensure_skull_stripped_t1
from .registry import register_module
from .params import resolve_params, load_module_defaults, write_params_sidecar, read_params_hash, mark_params_incomplete, upstream_stamps, stale_upstream, log_stale_upstream
from ..core import SubjectPaths
from ..services.lesion_labels import split_lesion_regions

# Modality combinations GlioMODA implements; anything else raises NotImplementedError.
GLIOMODA_SUPPORTED_COMBINATIONS = frozenset(
    frozenset(c.split("-")) for c in (
        "t1c-t2f-t1n-t2w", "t1c", "t2f", "t1n", "t2w", "t1c-t2f", "t1c-t1n",
        "t1c-t1n-t2w", "t1c-t2w", "t2f-t1n", "t2f-t1n-t2w", "t2f-t2w",
    )
)
# Lexicographic priority t1c > t2f > t2w > t1n (each weight exceeds the sum of lower ones).
GLIOMODA_MODALITY_WEIGHTS = {"t1c": 8, "t2f": 4, "t2w": 2, "t1n": 1}


def _gliomoda_combination(available) -> List[str]:
    """Best GlioMODA-supported subset of `available` modalities (whole set if supported)."""
    avail = frozenset(available)
    candidates = [c for c in GLIOMODA_SUPPORTED_COMBINATIONS if c <= avail]
    if not candidates:
        raise RuntimeError(
            f"GlioMODA has no model for the available modalities {sorted(avail)}; "
            "need at least one of t1c, t2f, t1n, t2w."
        )
    best = max(candidates, key=lambda c: sum(GLIOMODA_MODALITY_WEIGHTS[m] for m in c))
    return sorted(best, key=lambda m: -GLIOMODA_MODALITY_WEIGHTS[m])


# gliomoda <= 0.0.4 reads Zenodo's removed links["archive"] (KeyError: 'archive'). Prepended to the
# generated inference script: download the record's files one by one instead. No-op once upstream
# drops _get_zenodo_metadata_and_archive_url.
GLIOMODA_ZENODO_SHIM = r'''
def _patch_gliomoda_zenodo():
    import shutil
    import zipfile
    from pathlib import Path

    import requests
    from gliomoda import weights as w

    if not hasattr(w, "_get_zenodo_metadata_and_archive_url"):
        return
    original_download = w._download_weights

    def metadata_and_files():
        try:
            response = requests.get(w.ZENODO_RECORD_URL, timeout=(10, 60))
            response.raise_for_status()
            data = response.json()
        except (requests.RequestException, ValueError) as e:
            w.logger.warning(f"Failed to fetch Zenodo metadata: {e}")
            return None
        return data["metadata"], data.get("links", {}).get("archive") or data["files"]

    def download(zenodo_metadata, archive_url):
        if isinstance(archive_url, str):
            return original_download(zenodo_metadata=zenodo_metadata, archive_url=archive_url)
        folder = w.WEIGHTS_FOLDER / f"weights_v{zenodo_metadata['version']}"
        staging = w.WEIGHTS_FOLDER / ".meridian-download"  # outside WEIGHTS_DIR_PATTERN
        shutil.rmtree(staging, ignore_errors=True)
        staging.mkdir(parents=True)
        w.logger.info("Downloading GlioMODA weights from Zenodo. This might take a while...")
        for entry in archive_url:
            destination = staging / Path(entry["key"]).name
            with requests.get(entry["links"]["self"], stream=True, timeout=(10, 600)) as response:
                response.raise_for_status()
                with open(destination, "wb") as handle:
                    for chunk in response.iter_content(chunk_size=1 << 20):
                        handle.write(chunk)
        while zips := list(staging.glob("*.zip")):
            for archive in zips:
                with zipfile.ZipFile(archive) as z:
                    z.extractall(staging)
                archive.unlink()
        shutil.rmtree(folder, ignore_errors=True)
        staging.rename(folder)
        return folder

    w._get_zenodo_metadata_and_archive_url = metadata_and_files
    w._download_weights = download


_patch_gliomoda_zenodo()

'''


MODALITY_ALIASES = {
    "t1c": ("t1c", "t1ce", "t1gd", "ce-gd", "contrast", "post", "t1w", "t1"),
    "t2f": ("t2f", "flair"),
    "t1n": ("t1n",),
    "t2w": ("t2w", "t2"),
}

# Filename tokens that explicitly identify a contrast / non-contrast T1
T1C_EXPLICIT_TOKENS = ("t1c", "t1ce", "t1gd", "ce-gd", "contrast", "post")
T1N_EXPLICIT_TOKENS = ("t1n", "non-contrast", "noncontrast", "non_contrast", "unenhanced")


@register_module("lesionSegmentation")
def run_lesion_segmentation(sp: SubjectPaths, log: Optional[Callable[[str], None]] = None, opts: Optional[Dict[str, Any]] = None, ctx: Optional[Dict[str, Any]] = None):
    if log is None:
        log = default_logger("lesionSegmentation", sp.subject_id)
    if ctx is None:
        ctx = {}
    set_progress = ctx.get("set_progress")

    opts = opts or {}
    space = "brainles"

    if set_progress:
        set_progress(5)

    resolved = resolve_params("lesionSegmentation", opts, load_module_defaults("lesionSegmentation"))
    # brainles skull-strips with SynthStrip: Settings > SynthStrip (exclude CSF, paediatric, border) apply here too.
    skullstrip = resolve_params("synthstrip", {}, load_module_defaults("synthstrip"))
    if skullstrip.non_defaults:
        resolved = resolved._replace(
            values={**resolved.values, "skullstrip": skullstrip.values},
            non_defaults={**resolved.non_defaults, "skullstrip": skullstrip.non_defaults},
            hash=hashlib.sha256(f"{resolved.hash}:{skullstrip.hash}".encode()).hexdigest()[:len(resolved.hash)],
        )
    pv = resolved.values
    if resolved.non_defaults:
        log(f"Non-default lesionSegmentation parameters: {json.dumps(resolved.non_defaults, sort_keys=True)}")

    # Use segmentations/lesion as the definitive output location
    out_dir = sp.segmentations / "lesion"
    out_dir.mkdir(parents=True, exist_ok=True)
    stored = read_params_hash(out_dir)
    stale_in = stale_upstream(sp, 'lesionSegmentation', out_dir)
    valid = not stale_in and (stored == resolved.hash or (stored is None and not resolved.non_defaults))
    qsiprep_mask = out_dir / f"sub-{sp.subject_id}_space-qsiprep_desc-gliomoda_lesion.nii.gz"
    brainles_dir = sp.processed / "brainles_preprocessing"
    brainles_t1c = brainles_dir / "t1c_bet_normalized.nii.gz"
    new_native_t1n = False
    if valid and qsiprep_mask.exists():
        # brainles_preprocessing is deleted after a successful run, so without it fall back to
        # "t1n is newer than the result"; otherwise reuse the check the re-run branch below applies.
        if brainles_t1c.exists():
            new_native_t1n = _has_unprocessed_native_t1n(sp, brainles_dir, log)
        else:
            t1n = _distinct_native_t1n(sp, log)
            new_native_t1n = t1n is not None and t1n.stat().st_mtime > qsiprep_mask.stat().st_mtime
    if new_native_t1n:
        valid = False
    if valid and qsiprep_mask.exists():
        log(f"Lesion segmentation already exists with matching parameters, skipping: {qsiprep_mask}")
        if set_progress:
            set_progress(100)
        return
    if not valid:
        # Drop the QSIPrep-space mask and the per-label masks split from it
        stale_masks = list(out_dir.glob(f"sub-{sp.subject_id}_space-qsiprep_desc-gliomoda_*.nii.gz"))
        if stale_masks:
            if stale_in:
                log_stale_upstream(log, stale_in)
            elif new_native_t1n:
                log("Native t1n added since the last run – regenerating lesion segmentation")
            else:
                log("GlioMODA parameters changed since the last run – regenerating QSIPrep-space lesion mask")
            for stale in stale_masks:
                stale.unlink(missing_ok=True)
    mark_params_incomplete(out_dir)
    segmentation_file = out_dir / f"sub-{sp.subject_id}_space-{space}_desc-gliomoda_lesion.nii.gz"

    # Run brainles preprocessing if needed
    if brainles_t1c.exists() and _brainles_skullstrip_hash(brainles_dir) != skullstrip.hash:
        log("SynthStrip settings changed since brainles preprocessing ran – re-running it")
        shutil.rmtree(brainles_dir, ignore_errors=True)

    if not brainles_t1c.exists():
        log("Brainles preprocessed images not found, running brainles preprocessing...")
        _run_brainles_preprocessing(sp, log, ctx, set_progress, skullstrip.values)
    else:
        # Re-run preprocessing if a native t1n exists but was not included before
        if _has_unprocessed_native_t1n(sp, brainles_dir, log):
            log("Native t1n found that was not preprocessed yet; re-running brainles preprocessing...")
            _run_brainles_preprocessing(sp, log, ctx, set_progress, skullstrip.values)
        else:
            log("Found existing brainles preprocessed images")

    # Resolve modalities from brainles preprocessing output
    modality_paths = _resolve_modalities(sp, space, log)

    if modality_paths.get("t1c") is None:
        raise RuntimeError(
            "Missing required T1 image (t1c) after brainles preprocessing. "
            "GlioMODA requires at least a T1 image (treated as contrast-enhanced)."
        )

    python_exe = _resolve_gliomoda_python(log)
    if not python_exe:
        raise RuntimeError(
            "GlioMODA is not installed or not accessible. "
            "Install optional dependency 'gliomoda' first, or ensure it's installed in the current Python environment."
        )

    available_modalities = {k: v for k, v in modality_paths.items() if v is not None}
    # A t1n that is the same file as t1c is a duplicate, not an extra modality.
    if available_modalities.get("t1n") is not None and available_modalities["t1n"] == available_modalities.get("t1c"):
        del available_modalities["t1n"]
    chosen = _gliomoda_combination(available_modalities)
    dropped = [m for m in available_modalities if m not in chosen]
    if dropped:
        log(f"GlioMODA has no model for {'+'.join(sorted(available_modalities))}; dropping {', '.join(dropped)}")
    log(f"GlioMODA modality combination: {'+'.join(chosen)}")
    available_modalities = {m: available_modalities[m] for m in chosen}

    script_args = []
    for mod, path in available_modalities.items():
        script_args.append(f"    {mod}={str(path)!r},\n")

    inferer_args = "" if pv["device"] == "auto" else f"device={pv['device']!r}"
    script_path = out_dir / "run_gliomoda_inference.py"
    script_path.write_text(
        GLIOMODA_ZENODO_SHIM +
        "from gliomoda import Inferer\n\n"
        "def main():\n"
        f"    inferer = Inferer({inferer_args})\n"
        "    inferer.infer(\n"
        + "".join(script_args) +
        f"        segmentation_file={str(segmentation_file)!r},\n"
        + ("        use_ResEncL=True,\n" if pv["use_resencl"] else "") +
        "    )\n\n"
        "if __name__ == '__main__':\n"
        "    main()\n"
    )

    log("Starting lesion segmentation with GlioMODA")
    log(f"Space: {space}")
    for mod, path in available_modalities.items():
        log(f"Input {mod}: {path}")
    log(f"Output segmentation: {segmentation_file}")

    if set_progress:
        set_progress(20)
    run_cmd([str(python_exe), str(script_path)], log, ctx, critical=True)

    if set_progress:
        set_progress(90)
    if not segmentation_file.exists():
        raise RuntimeError(f"GlioMODA completed but output segmentation was not created: {segmentation_file}")

    # Transform lesion mask to QSIPrep space
    log("Transforming lesion mask to QSIPrep space...")
    _transform_lesion_to_qsiprep(sp, segmentation_file, out_dir, log, ctx, set_progress)
    write_params_sidecar(out_dir, "lesionSegmentation", resolved, "gliomoda", "gliomoda 0.0.4",
                         inputs=upstream_stamps(sp, "lesionSegmentation"))

    if set_progress:
        set_progress(100)
    log("Lesion segmentation finished")


def _distinct_native_t1n(sp: SubjectPaths, log: Callable[[str], None]) -> Optional[Path]:
    """Native t1n that is a different file than the native t1c, else None."""
    native_modalities = _resolve_native_modalities(sp, log)
    native_t1n = native_modalities.get("t1n")
    return native_t1n if native_t1n and native_t1n != native_modalities.get("t1c") else None


def _has_unprocessed_native_t1n(sp: SubjectPaths, brainles_dir: Path, log: Callable[[str], None]) -> bool:
    """True when a distinct native t1n exists but the brainles preprocessing did not include it."""
    return _distinct_native_t1n(sp, log) is not None and not (brainles_dir / "t1n_bet_normalized.nii.gz").exists()


def _transform_lesion_to_qsiprep(sp: SubjectPaths, lesion_mask: Path, output_dir: Path, log: Callable[[str], None], ctx: Dict[str, Any], set_progress: Optional[Callable[[int], None]] = None):
    """Transform lesion mask from brainles space to QSIPrep space."""
    # Check for required reference images
    brainles_dir = sp.processed / "brainles_preprocessing"
    brainles_t1 = brainles_dir / "t1c_bet_normalized.nii.gz"

    if not brainles_t1.exists():
        log(f"Brainles preprocessed T1 not found: {brainles_t1}")
        log("Skipping lesion mask transformation to QSIPrep space")
        return

    if not sp.structural_preproc:
        log("QSIPrep preprocessed T1 not found")
        log("Skipping lesion mask transformation to QSIPrep space")
        return

    # The brainles moving image is skull-stripped, so register it against the
    # skull-stripped QSIPrep T1w (reuses the one generated by autotracking)
    qsiprep_t1 = ensure_skull_stripped_t1(sp, log, ctx)
    if not qsiprep_t1.exists():
        raise RuntimeError(f"Failed to generate skull-stripped QSIPrep T1w: {qsiprep_t1}")

    # Ensure transformations directory exists
    xform_root = sp.transformations
    xform_root.mkdir(parents=True, exist_ok=True)

    # Check for existing brainles_to_qsiprep transformation
    transform_dir = xform_root / "brainles_to_qsiprep"
    transform_dir.mkdir(parents=True, exist_ok=True)
    mat_file = transform_dir / "output0GenericAffine.mat"
    xform_exists = mat_file.exists()

    if not xform_exists:
        log("brainles_to_qsiprep transformation not found, computing...")
        run_cmd([
            'antsRegistrationSyNQuick.sh', '-d', '3',
            '-f', str(qsiprep_t1), '-m', str(brainles_t1),
            '-o', str(transform_dir / 'output'), '-t', 'a',
        ], log, ctx, critical=True)
        if not mat_file.exists():
            raise RuntimeError(f"ANTs failed to produce brainles_to_qsiprep transform: {mat_file}")
        log("Created transformation")
    else:
        log("Found existing brainles_to_qsiprep transformation")

    # Apply transformation to lesion mask
    if set_progress:
        set_progress(95)

    qsiprep_lesion = output_dir / f"sub-{sp.subject_id}_space-qsiprep_desc-gliomoda_lesion.nii.gz"

    if qsiprep_lesion.exists():
        log(f"QSIPrep space lesion mask already exists: {qsiprep_lesion}")
        return

    log("Applying ANTs transform to lesion mask")
    run_cmd([
        'antsApplyTransforms', '-d', '3',
        '-i', str(lesion_mask), '-r', str(qsiprep_t1),
        '-t', str(mat_file), '-o', str(qsiprep_lesion), '-n', 'NearestNeighbor',
    ], log, ctx, critical=True)
    if not qsiprep_lesion.exists():
        raise RuntimeError(f"ANTs apply did not produce output: {qsiprep_lesion}")

    log(f"Created QSIPrep space lesion mask: {qsiprep_lesion}")

    # Split multi-label mask into per-label binary masks
    _split_lesion_labels(qsiprep_lesion, output_dir, sp.subject_id, log)

    # Delete the brainles multi-label mask and preprocessing folder
    log("Cleaning up brainles preprocessing files...")
    try:
        lesion_mask.unlink(missing_ok=True)
        log(f"Deleted brainles lesion mask: {lesion_mask}")
    except Exception as e:
        log(f"Warning: could not delete brainles lesion mask: {e}")
    brainles_dir_to_delete = sp.processed / "brainles_preprocessing"
    if brainles_dir_to_delete.exists():
        try:
            shutil.rmtree(brainles_dir_to_delete)
            log(f"Deleted brainles_preprocessing folder: {brainles_dir_to_delete}")
        except Exception as e:
            log(f"Warning: could not delete brainles_preprocessing folder: {e}")


def _split_lesion_labels(qsiprep_lesion: Path, output_dir: Path, subject_id: str, log: Callable[[str], None]):
    """Split the multi-label lesion mask into per-region binary masks (value=1)."""
    try:
        split_lesion_regions(qsiprep_lesion, output_dir, subject_id, log)
        log("Label splitting complete")
    except Exception as e:
        log(f"Warning: label splitting failed: {e}")


def _resolve_modalities(sp: SubjectPaths, space: str, log: Callable[[str], None]) -> Dict[str, Optional[Path]]:
    resolved: Dict[str, Optional[Path]] = {}

    if space == "brainles":
        # Look for brainles preprocessed images (with skull stripping)
        brainles_dir = sp.processed / "brainles_preprocessing"
        if brainles_dir.exists():
            log(f"Searching for brainles preprocessed images in: {brainles_dir}")
            # Map brainles output filenames to modalities
            # brainles outputs with SynthStrip: t1c_bet_normalized.nii.gz, t1n_bet_normalized.nii.gz,
            # t2f_bet_normalized.nii.gz, t2w_bet_normalized.nii.gz
            t1c_path = brainles_dir / "t1c_bet_normalized.nii.gz"
            if t1c_path.exists():
                resolved["t1c"] = t1c_path
                log(f"Found brainles preprocessed t1c: {t1c_path}")

            t1n_path = brainles_dir / "t1n_bet_normalized.nii.gz"
            if t1n_path.exists():
                resolved["t1n"] = t1n_path
                log(f"Found brainles preprocessed t1n: {t1n_path}")

            t2f_path = brainles_dir / "t2f_bet_normalized.nii.gz"
            if t2f_path.exists():
                resolved["t2f"] = t2f_path
                log(f"Found brainles preprocessed t2f: {t2f_path}")

            t2w_path = brainles_dir / "t2w_bet_normalized.nii.gz"
            if t2w_path.exists():
                resolved["t2w"] = t2w_path
                log(f"Found brainles preprocessed t2w: {t2w_path}")
    else:
        # Original logic for other spaces
        for modality in ("t1c", "t2f", "t2w"):
            resolved[modality] = _find_modality(sp, modality, space)

        if resolved.get("t1n") is None and space == "preprocessed" and sp.structural_preproc and sp.structural_preproc.exists():
            resolved["t1n"] = sp.structural_preproc
            log(f"Using QSIPrep preprocessed T1w as t1n: {sp.structural_preproc}")

    return resolved


SKULLSTRIP_MARKER = "skullstrip.json"


def _brainles_skullstrip_hash(brainles_dir: Path) -> str:
    """Hash of the SynthStrip settings the brainles outputs were made with (no marker: factory defaults)."""
    try:
        return str(json.loads((brainles_dir / SKULLSTRIP_MARKER).read_text())["hash"])
    except (OSError, ValueError, KeyError, TypeError):
        return resolve_params("synthstrip", {}, {}).hash


def _skullstrip_weights(ss: Dict[str, Any], log: Callable[[str], None]) -> Optional[Path]:
    """Alternative SynthStrip weights for brainles, or None for its bundled default (CSF included)."""
    from ..services.synthstrip import INFANT_MODEL, NOCSF_MODEL, SynthStripError, ensure_host_model
    name = INFANT_MODEL if ss.get("paediatric") else NOCSF_MODEL if ss.get("no_csf") else None
    if name is None:
        return None
    try:
        return ensure_host_model(name)
    except SynthStripError as exc:
        raise RuntimeError(f"{exc} (needed by Settings > SynthStrip for GlioMODA skull stripping)") from exc


def _run_brainles_preprocessing(sp: SubjectPaths, log: Callable[[str], None], ctx: Dict[str, Any],
                                set_progress: Optional[Callable[[int], None]] = None,
                                skullstrip: Optional[Dict[str, Any]] = None):
    """Run brainles preprocessing on native images."""
    brainles_dir = sp.processed / "brainles_preprocessing"
    brainles_dir.mkdir(parents=True, exist_ok=True)

    # Find native images in subject's anat folder
    modality_paths = _resolve_native_modalities(sp, log)

    if modality_paths.get("t1c") is None:
        raise RuntimeError(
            "Missing required T1 image (t1c) in native anat folder. "
            "Brainles preprocessing requires at least a T1 image (treated as contrast-enhanced)."
        )

    # Use gliomoda Python for brainles preprocessing (same as GlioMODA)
    python_exe = _resolve_gliomoda_python(log)
    if not python_exe:
        raise RuntimeError(
            "GlioMODA is not installed or not accessible. "
            "Install optional dependency 'gliomoda' first, or ensure it's installed in the current Python environment."
        )

    log("Starting brainles preprocessing")
    log(f"Input T1c: {modality_paths['t1c']}")
    if modality_paths.get("t1n") and modality_paths.get("t1n") != modality_paths.get("t1c"):
        log(f"Input T1n: {modality_paths['t1n']}")
    if modality_paths.get("t2f"):
        log(f"Input T2f (FLAIR): {modality_paths['t2f']}")
    if modality_paths.get("t2w"):
        log(f"Input T2w: {modality_paths['t2w']}")
    log(f"Output directory: {brainles_dir}")

    if set_progress:
        set_progress(15)

    # Generate script to run brainles preprocessing
    script_path = brainles_dir / "run_brainles_preprocessing.py"

    # Build script arguments - only include modalities that exist
    script_args = []
    script_args.append(f"    t1c_path={str(modality_paths['t1c'])!r},\n")
    script_args.append(f"    output_dir={str(brainles_dir)!r},\n")
    if modality_paths.get('t1n') and modality_paths.get('t1n') != modality_paths.get('t1c'):
        script_args.append(f"    t1n_path={str(modality_paths['t1n'])!r},\n")
    if modality_paths.get('t2f'):
        script_args.append(f"    t2f_path={str(modality_paths['t2f'])!r},\n")
    if modality_paths.get('t2w'):
        script_args.append(f"    t2w_path={str(modality_paths['t2w'])!r},\n")

    ss = skullstrip or resolve_params("synthstrip", {}, {}).values
    weights = _skullstrip_weights(ss, log)
    border = float(ss.get("border", 1))
    log(f"SynthStrip: border {border} mm, "
        + ("paediatric model" if ss.get("paediatric") else "CSF excluded" if ss.get("no_csf") else "CSF included"))

    script_path.write_text(
        "from pathlib import Path\n"
        "from typing import Optional\n"
        "from brainles_preprocessing.modality import Modality, CenterModality\n"
        "from brainles_preprocessing.normalization.percentile_normalizer import PercentileNormalizer\n"
        "from brainles_preprocessing.preprocessor import AtlasCentricPreprocessor\n"
        "from brainles_preprocessing.brain_extraction.synthstrip import SynthStripExtractor\n\n"
        "class ConfiguredSynthStrip(SynthStripExtractor):\n"
        "    \"\"\"brainles SynthStrip with Meridian's weights choice (no-CSF / paediatric).\"\"\"\n"
        "    def __init__(self, border, weights=None):\n"
        "        super().__init__(border=border)\n"
        "        self.weights = weights\n\n"
        "    def _setup_model(self, device):\n"
        "        if self.weights is None:\n"
        "            return super()._setup_model(device)\n"
        "        import torch\n"
        "        from nipreps.synthstrip.model import StripModel\n"
        "        torch.backends.cudnn.benchmark = True\n"
        "        torch.backends.cudnn.deterministic = True\n"
        "        with torch.no_grad():\n"
        "            model = StripModel()\n"
        "            model.to(device)\n"
        "            model.eval()\n"
        "        checkpoint = torch.load(self.weights, map_location=device)\n"
        "        model.load_state_dict(checkpoint['model_state_dict'])\n"
        "        return model\n\n"
        "def main(\n"
        "    t1c_path: Path,\n"
        "    output_dir: Path,\n"
        "    t1n_path: Optional[Path] = None,\n"
        "    t2f_path: Optional[Path] = None,\n"
        "    t2w_path: Optional[Path] = None,\n"
        "):\n"
        "    output_dir = Path(output_dir)\n"
        "    output_dir.mkdir(parents=True, exist_ok=True)\n\n"
        "    # Define normalizer\n"
        "    percentile_normalizer = PercentileNormalizer(\n"
        "        lower_percentile=0.1,\n"
        "        upper_percentile=99.9,\n"
        "        lower_limit=0,\n"
        "        upper_limit=1,\n"
        "    )\n\n"
        "    # Define T1c as center modality\n"
        "    center = CenterModality(\n"
        "        modality_name=\"t1c\",\n"
        "        input_path=t1c_path,\n"
        "        normalizer=percentile_normalizer,\n"
        "        normalized_bet_output_path=output_dir / \"t1c_bet_normalized.nii.gz\",\n"
        "        n4_bias_correction=False,\n"
        "    )\n\n"
        "    # Define moving modalities\n"
        "    moving_modalities = []\n"
        "    if t1n_path:\n"
        "        moving_modalities.append(\n"
        "            Modality(\n"
        "                modality_name=\"t1n\",\n"
        "                input_path=t1n_path,\n"
        "                normalizer=percentile_normalizer,\n"
        "                normalized_bet_output_path=output_dir / \"t1n_bet_normalized.nii.gz\",\n"
        "                n4_bias_correction=False,\n"
        "            )\n"
        "        )\n"
        "    if t2f_path:\n"
        "        moving_modalities.append(\n"
        "            Modality(\n"
        "                modality_name=\"t2f\",\n"
        "                input_path=t2f_path,\n"
        "                normalizer=percentile_normalizer,\n"
        "                normalized_bet_output_path=output_dir / \"t2f_bet_normalized.nii.gz\",\n"
        "                n4_bias_correction=False,\n"
        "            )\n"
        "        )\n"
        "    if t2w_path:\n"
        "        moving_modalities.append(\n"
        "            Modality(\n"
        "                modality_name=\"t2w\",\n"
        "                input_path=t2w_path,\n"
        "                normalizer=percentile_normalizer,\n"
        "                normalized_bet_output_path=output_dir / \"t2w_bet_normalized.nii.gz\",\n"
        "                n4_bias_correction=False,\n"
        "            )\n"
        "        )\n\n"
        "    # Instantiate and run AtlasCentricPreprocessor\n"
        "    preprocessor = AtlasCentricPreprocessor(\n"
        "        center_modality=center,\n"
        "        moving_modalities=moving_modalities,\n"
        f"        brain_extractor=ConfiguredSynthStrip(border={border!r}, weights={str(weights) if weights else None!r}),\n"
        "    )\n\n"
        "    print(\"Running AtlasCentricPreprocessor...\")\n"
        "    preprocessor.run(\n"
        "        save_dir_coregistration=output_dir / \"coregistration\",\n"
        "    )\n\n"
        "    print(f\"Done! Files saved to: {output_dir}\")\n\n"
        "if __name__ == '__main__':\n"
        "    main(\n"
        + "".join(script_args) +
        "    )\n"
    )

    # cwd: brainles writes brainles_preprocessing_<timestamp>.log into the working directory.
    run_cmd([str(python_exe), str(script_path)], log, ctx, critical=True, cwd=brainles_dir)
    (brainles_dir / SKULLSTRIP_MARKER).write_text(
        json.dumps({"hash": resolve_params("synthstrip", {}, ss).hash, "values": ss}, sort_keys=True))

    if set_progress:
        set_progress(30)

    # Verify output files were created
    expected_outputs = ["t1c_bet_normalized.nii.gz"]
    if modality_paths.get("t1n") and modality_paths.get("t1n") != modality_paths.get("t1c"):
        expected_outputs.append("t1n_bet_normalized.nii.gz")
    if modality_paths.get("t2f"):
        expected_outputs.append("t2f_bet_normalized.nii.gz")
    if modality_paths.get("t2w"):
        expected_outputs.append("t2w_bet_normalized.nii.gz")

    for output_file in expected_outputs:
        output_path = brainles_dir / output_file
        if not output_path.exists():
            raise RuntimeError(f"Brainles preprocessing completed but expected output was not created: {output_path}")
        log(f"Created: {output_path}")

    log("Brainles preprocessing finished")


def _resolve_native_modalities(sp: SubjectPaths, log: Callable[[str], None]) -> Dict[str, Optional[Path]]:
    """Resolve modalities from native anat folder (not preprocessed).

    T1 handling: use t1n and t1c when both are identifiable; otherwise use
    t1c; when only a t1n is available it is treated as t1c."""
    resolved: Dict[str, Optional[Path]] = {}

    # Search in native anat folder - try both BIDS and non-BIDS structures
    # Try BIDS structure first: main_folder/sub-{subject_id}/anat
    anat_folder = sp.native_anat
    if not anat_folder.exists():
        # Try non-BIDS structure: main_folder/anat
        anat_folder = sp.main_folder / "anat"

    if not anat_folder.exists():
        log(f"Native anat folder not found (tried {sp.native_anat} and {sp.main_folder / 'anat'})")
        return resolved

    log(f"Searching for modalities in native anat folder: {anat_folder}")

    resolved.update(_resolve_t1_pair(anat_folder, log, sp.subject_id))
    for modality in ("t2f", "t2w"):
        resolved[modality] = _find_native_modality(anat_folder, modality, log, sp.subject_id)

    return resolved


def _name_without_subject(path: Path, subject_id: str) -> str:
    """Lowercase filename without its leading subject id, so an id such as ``pt01_postop`` or ``segal``
    is never read as a modality or mask token."""
    name = path.name.lower()
    for prefix in (f"sub-{subject_id}".lower(), subject_id.lower()):
        if name.startswith(prefix) and name[len(prefix):len(prefix) + 1] in ("_", "-", "."):
            return name[len(prefix):]
    return name


def _resolve_t1_pair(anat_folder: Path, log: Callable[[str], None], subject_id: str) -> Dict[str, Optional[Path]]:
    """Resolve the (t1c, t1n) pair from anat filenames.

    Explicitly named t1c/t1n files win. A generic T1 file is interpreted as
    t1n when an explicit t1c also exists; otherwise a lone T1 file is treated
    as t1c."""
    def best(items: List[tuple[int, Path]]) -> Optional[Path]:
        if not items:
            return None
        items.sort(key=lambda item: (-item[0], len(str(item[1]))))
        return items[0][1]

    contrast: List[tuple[int, Path]] = []
    native: List[tuple[int, Path]] = []
    generic: List[tuple[int, Path]] = []

    if anat_folder.exists():
        for path in anat_folder.glob("*.nii*"):
            if not path.is_file():
                continue
            name = _name_without_subject(path, subject_id)
            if not (name.endswith(".nii") or name.endswith(".nii.gz")):
                continue
            if "lesion" in name or "seg" in name or "mask" in name:
                continue
            entry = (1 if subject_id.lower() in path.name.lower() else 0, path)
            # Check t1n tokens first: "non-contrast" also contains "contrast"
            if any(token in name for token in T1N_EXPLICIT_TOKENS):
                native.append(entry)
            elif any(token in name for token in T1C_EXPLICIT_TOKENS):
                contrast.append(entry)
            elif "t1" in name:
                generic.append(entry)

    t1c = best(contrast)
    t1n = best(native)
    generic_t1 = best(generic)

    if t1c is not None:
        if t1n is None and generic_t1 is not None:
            t1n = generic_t1
            log(f"Using generic T1 image as t1n: {t1n}")
    elif t1n is not None:
        if generic_t1 is not None:
            t1c = generic_t1
            log(f"Using generic T1 image as t1c: {t1c}")
        else:
            t1c = t1n
            t1n = None
            log(f"No contrast-enhanced T1 found, treating t1n as t1c: {t1c}")
    else:
        t1c = generic_t1
        if t1c is not None:
            log(f"No explicit t1c/t1n found, treating generic T1 as t1c: {t1c}")

    return {"t1c": t1c, "t1n": t1n}


def _find_native_modality(anat_folder: Path, modality: str, log: Callable[[str], None], subject_id: str) -> Optional[Path]:
    """Find a specific modality in the native anat folder."""
    aliases = MODALITY_ALIASES[modality]
    candidates: List[Path] = []

    # Only search in the anat folder (not preprocessed)
    if anat_folder.exists():
        candidates.extend(p for p in anat_folder.glob("*.nii*") if p.is_file())

    scored: List[tuple[int, Path]] = []
    for path in candidates:
        name = _name_without_subject(path, subject_id)
        if not (name.endswith(".nii") or name.endswith(".nii.gz")):
            continue
        if not any(alias in name for alias in aliases):
            continue
        if modality == "t1n" and any(alias in name for alias in ("t1c", "t1ce", "t1gd", "ce-gd", "contrast", "post")):
            continue
        if modality == "t2w" and any(alias in name for alias in ("t2f", "flair")):
            continue
        # Exclude segmentation/mask files
        if "lesion" in name or "seg" in name or "mask" in name:
            continue
        # Exclude files in subdirectories (like LIT output)
        if path.parent != anat_folder:
            continue

        score = 0
        if subject_id.lower() in path.name.lower():
            score += 1
        scored.append((score, path))

    if not scored:
        return None

    scored.sort(key=lambda item: (-item[0], len(str(item[1]))))
    result = scored[0][1]
    log(f"Found {modality}: {result}")
    return result


def _resolve_brainles_python(log: Optional[Callable[[str], None]] = None) -> Optional[Path]:
    return resolve_python_environment("brainles", "brainles_preprocessing", log, timeout=60)


def _find_modality(sp: SubjectPaths, modality: str, space: str) -> Optional[Path]:
    aliases = MODALITY_ALIASES[modality]
    candidates: List[Path] = []
    search_roots = [sp.processed, sp.main_folder]
    for root in search_roots:
        if root.exists():
            candidates.extend(p for p in root.rglob("*.nii*") if p.is_file())

    scored: List[tuple[int, Path]] = []
    for path in candidates:
        name = _name_without_subject(path, sp.subject_id)
        full = str(path.relative_to(sp.main_folder).with_name(name)).lower()
        if not (name.endswith(".nii") or name.endswith(".nii.gz")):
            continue
        if not any(alias in name for alias in aliases):
            continue
        if modality == "t1n" and any(alias in name for alias in ("t1c", "t1ce", "t1gd", "ce-gd", "contrast", "post")):
            continue
        if modality == "t2w" and any(alias in name for alias in ("t2f", "flair")):
            continue
        # Exclude segmentation/mask files
        if "lesion" in name or "seg" in name or "mask" in name or "tract" in full:
            continue
        # Exclude FreeSurfer cortical/subcortical parcellations
        if "ctx-" in name or "aseg" in name or "aparc" in name:
            continue
        # Exclude files in segmentations directories
        if "segmentations" in full:
            continue
        score = 0
        if any(token in full for token in ("preproc", "processed", "space-t1w", "qsiprep")):
            score += 4
        if "preproc" in full:
            score += 2
        if sp.subject_id.lower() in path.name.lower():
            score += 1
        scored.append((score, path))

    if not scored:
        return None
    scored.sort(key=lambda item: (-item[0], len(str(item[1]))))
    return scored[0][1]


def _resolve_gliomoda_python(log: Optional[Callable[[str], None]] = None) -> Optional[Path]:
    return resolve_python_environment("gliomoda", "gliomoda", log, timeout=60)


def _which_python(name: str) -> Optional[Path]:
    import shutil

    found = shutil.which(name)
    return Path(found) if found else None
