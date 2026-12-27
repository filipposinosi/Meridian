"""Bundle tracking module (Python port of legacy trackBundles.sh).

Features:
  - Automatic bundle discovery: scans ROI directories under segmentations/roi.
  - Cross-matches ROI folder names with existing TCK files in processed/tracts.
  - Tracks only bundles that have ROI folders but no corresponding TCK file yet.
  - For each bundle: builds inclusion/exclusion ROI arguments (-include/-exclude).
  - Filters the existing whole-brain tractogram with ``tckedit`` instead of
    regenerating streamlines via ``tckgen`` (saves enormous time).
  - Uses ``-nthreads`` = max(1, cpu_count-1) for parallel filtering.
  - Uses run_cmd for streamed logging and cancellation awareness.
  - Outputs .tck files into processed/tracts.

No placeholders: mirrors original Bash logic while adding safety checks and structured logging.
"""
from __future__ import annotations

import os
from pathlib import Path
from typing import Optional, Dict, Any

from .registry import register_module
from ..core import SubjectPaths, get_safe_thread_count
from ..utils import sanitize_name
from .params import resolve_params, write_params_sidecar, upstream_stamps, stale_upstream, log_stale_upstream
from .exec_utils import run_cmd, default_logger, gunzip_atomic, is_cancelled_error


def _find_whole_brain_tractogram(sp: SubjectPaths, log, ctx, run) -> Optional[Path]:
    """Locate the whole-brain tractogram produced by reconstruction.

    Search order:
      1. Near the FOD file (``fod.parent``) – typical qsirecon layout.
      2. Recursive search under ``processed/``.
    Handles ``.tck.gz`` by decompressing in-place via ``gunzip`` before selection.
    Returns the first (largest) match or ``None`` if not found.
    """
    fod = sp.fod_file

    # --- 1. Near FOD (fast path, same folder as reconstruction outputs) ---
    if fod and fod.parent.exists():
        working_env = fod.parent
        gz_files = list(working_env.glob('*ifod2*.tck.gz'))
        if gz_files:
            log(f"Decompressing {len(gz_files)} gzipped tractogram(s) near FOD: {[p.name for p in gz_files]}")
            for gz in gz_files:
                try:
                    gunzip_atomic(gz, ctx)
                except Exception as e:  # noqa: BLE001
                    if is_cancelled_error(e):
                        raise
                    log(f"[WARN] Failed to decompress {gz.name}: {e}")
        # Prefer the canonical name first
        for pat in ('*ifod2_streamlines.tck', '*ifod2*.tck'):
            matches = sorted(working_env.glob(pat))
            if matches:
                # If multiple, return the largest (most streamlines)
                try:
                    matches.sort(key=lambda p: p.stat().st_size, reverse=True)
                except Exception:
                    pass
                return matches[0]

    # --- 2. Broad search under processed/ ---
    for pat in ('*ifod2_streamlines.tck', '*ifod2*.tck', '*whole_brain*.tck', 'tracks.tck'):
        matches = sorted(sp.processed.rglob(pat))
        # Exclude already-filtered bundle outputs (processed/tracts) to avoid self-filtering
        matches = [p for p in matches if not p.is_relative_to(sp.tracts)]
        if matches:
            try:
                matches.sort(key=lambda p: p.stat().st_size, reverse=True)
            except Exception:
                pass
            return matches[0]

    # --- 3. Fallback: look for gzipped variants under processed/ and decompress ---
    gz_matches = sorted(sp.processed.rglob('*ifod2*.tck.gz'))
    # Also filter out tracts dir
    gz_matches = [p for p in gz_matches if not p.is_relative_to(sp.tracts)]
    if gz_matches:
        log(f"Found {len(gz_matches)} gzipped whole-brain candidate(s) under processed – decompressing")
        for gz in gz_matches:
            try:
                gunzip_atomic(gz, ctx)
            except Exception as e:  # noqa: BLE001
                if is_cancelled_error(e):
                    raise
                log(f"[WARN] Failed to decompress {gz.name}: {e}")
        for pat in ('*ifod2_streamlines.tck', '*ifod2*.tck'):
            matches = sorted(sp.processed.rglob(pat))
            matches = [p for p in matches if not p.is_relative_to(sp.tracts)]
            if matches:
                try:
                    matches.sort(key=lambda p: p.stat().st_size, reverse=True)
                except Exception:
                    pass
                return matches[0]

    # --- 4. Last resort: any .tck under processed (excluding tracts) ---
    fallback = sorted(sp.processed.rglob('*.tck'))
    fallback = [p for p in fallback if not p.is_relative_to(sp.tracts)]
    if fallback:
        try:
            fallback.sort(key=lambda p: p.stat().st_size, reverse=True)
        except Exception:
            pass
        # Heuristic: prefer files with ifod2/whole_brain in name if present
        for p in fallback:
            n = p.name.lower()
            if 'ifod2' in n or 'whole' in n or 'tracks' in n:
                return p
        return fallback[0]

    return None


def _strip_nii_ext(name: str) -> str:
    lower = name.lower()
    if lower.endswith('.nii.gz'):
        return name[:-7]
    if lower.endswith('.nii'):
        return name[:-4]
    return name


def _discover_roi_dirs(sp: SubjectPaths) -> list[Path]:
    """Return existing ``segmentations/roi`` directories, preferring processed/."""
    candidates: list[Path] = []
    seen: set[Path] = set()
    primary = sp.segmentations / 'roi'
    if primary.is_dir():
        seen.add(primary.resolve())
        candidates.append(primary)
    for p in sorted(sp.main_folder.rglob('segmentations/roi')):
        if p.is_dir():
            resolved = p.resolve()
            if resolved not in seen:
                seen.add(resolved)
                candidates.append(p)
    return candidates


def _parse_target_bundles(opts: Optional[Dict[str, Any]]) -> list[str]:
    if not isinstance(opts, dict):
        return []
    raw: list[Any] = []
    if opts.get('bundle'):
        raw.append(opts['bundle'])
    bundles = opts.get('bundles')
    if isinstance(bundles, (list, tuple)):
        raw.extend(bundles)
    out: list[str] = []
    seen: set[str] = set()
    for item in raw:
        if not isinstance(item, str):
            continue
        name = item.strip()
        for ext in ('.tck', '.trk'):
            if name.lower().endswith(ext):
                name = name[:-len(ext)]
                break
        if name and name not in seen:
            seen.add(name)
            out.append(name)
    return out


def _resolve_bundle_roi_folder(roi_dirs: list[Path], bundle: str) -> Optional[Path]:
    if not bundle or "/" in bundle or "\\" in bundle or ".." in bundle or "\0" in bundle:
        return None
    safe = sanitize_name(bundle)
    candidates = [bundle] + ([safe] if safe and safe != bundle else [])
    for roi_dir in roi_dirs:
        base = roi_dir.resolve()
        for name in candidates:
            folder = roi_dir / name
            if folder.is_dir() and folder.resolve().parent == base:
                return folder
    return None


def _tckedit_atomic(run, whole_brain_tck: Path, out_tck: Path, nthreads: int, masking_args: list) -> None:
    """Run tckedit into ``<name>.tmp.tck`` and rename on success.

    An interrupted tckedit then never leaves a truncated ``<name>.tck`` that the
    skip-if-exists check would treat as finished.
    """
    tmp_tck = out_tck.with_name(f'{out_tck.stem}.tmp.tck')
    cmd = [
        'tckedit', str(whole_brain_tck), str(tmp_tck),
        '-nthreads', str(nthreads),
        '-force',
        *masking_args,
    ]
    try:
        run(cmd, critical=True)
        if tmp_tck.exists():
            os.replace(tmp_tck, out_tck)
    except BaseException:
        try:
            tmp_tck.unlink()
        except OSError:
            pass
        raise


def _is_nonempty_roi_if_real_nifti(roi: Path) -> bool:
    """Skip real saved NIfTI masks whose voxel array is all-zero; keep 0-byte test mocks."""
    try:
        if roi.stat().st_size == 0:
            return True
        import nibabel as nib
        import numpy as np
        data = nib.load(str(roi)).get_fdata()
        return bool(np.any(data != 0))
    except Exception:
        return True


def _collect_targeted_masks(bundle_roi_folder: Path, roi_files_opt: Any, log) -> tuple[list[str], int, int]:
    all_rois = sorted(
        {
            p for pat in ('*.nii.gz', '*.nii') for p in bundle_roi_folder.glob(pat)
            if p.is_file() and not p.name.startswith('.')
        },
        key=lambda p: p.name,
    )
    allowed: Optional[set[str]] = None
    if isinstance(roi_files_opt, (list, tuple)):
        allowed = set()
        for item in roi_files_opt:
            if not isinstance(item, str):
                continue
            stripped = _strip_nii_ext(item.strip())
            if not stripped:
                continue
            allowed.add(item.strip())
            allowed.add(stripped)
            safe = sanitize_name(stripped)
            if safe:
                allowed.add(safe)

    exclude_args: list[str] = []
    include_args: list[str] = []
    include_count = 0
    exclude_count = 0
    for roi in all_rois:
        stem = _strip_nii_ext(roi.name)
        stem_lower = stem.lower()
        if allowed is not None:
            safe_stem = sanitize_name(stem)
            if roi.name not in allowed and stem not in allowed and safe_stem not in allowed:
                continue
        elif stem_lower.startswith('seeding'):
            continue
        if not _is_nonempty_roi_if_real_nifti(roi):
            log(f"Skipping empty ROI mask: {roi.name}")
            continue
        if stem_lower.startswith('exclude'):
            exclude_args += ['-exclude', str(roi)]
            exclude_count += 1
        else:
            include_args += ['-include', str(roi)]
            include_count += 1
    return exclude_args + include_args, include_count, exclude_count


@register_module("trackBundles")
def run_track_bundles(sp: SubjectPaths, log=None, opts: Optional[Dict[str, Any]] = None, ctx: Optional[Dict[str, Any]] = None):
    if log is None:
        log = default_logger("trackBundles", sp.subject_id)
    if ctx is None:
        ctx = {}

    # Extract reliability script from module options (if provided) – deprecated with tckedit
    reliability_script = ''
    if isinstance(opts, dict):
        reliability_script = (opts.get('inputs', {}) or {}).get('reliability', '') if isinstance(opts.get('inputs'), dict) else opts.get('reliability', '') or ''
    if reliability_script:
        log('[WARN] Reliability script option is deprecated with tckedit filtering and will be ignored – performing direct tckedit extraction')

    target_bundles = _parse_target_bundles(opts)
    roi_dirs = _discover_roi_dirs(sp)
    if not roi_dirs:
        log('No ROI directory (segmentations/roi) found – aborting bundle tracking')
        raise RuntimeError('No ROI directory (segmentations/roi) found')

    # Ensure tracts output directory exists
    tracts_dir = sp.tracts
    tracts_dir.mkdir(parents=True, exist_ok=True)

    # Helper for command execution
    def run(cmd_list, critical=True):
        run_cmd(cmd_list, log, ctx, critical=critical, cancel_message='[INFO] Cancellation detected – aborting bundle')

    set_progress = ctx.get('set_progress') if ctx else None
    roi_files_opt = opts.get('roi_files') if isinstance(opts, dict) else None

    if target_bundles:
        whole_brain_tck = _find_whole_brain_tractogram(sp, log, ctx, run)
        if not whole_brain_tck or not whole_brain_tck.exists():
            log('No whole-brain tractogram found – cannot filter bundles. Run reconstruction first (expected *ifod2*.tck under processed/)')
            raise RuntimeError('No whole-brain tractogram found for tckedit')

        nthreads = get_safe_thread_count()
        log(f"Targeted bundle tracking for {', '.join(target_bundles)} using {whole_brain_tck} (-nthreads {nthreads})")
        tracked = 0
        total_bundles = len(target_bundles)
        for idx, bundle in enumerate(target_bundles):
            bundle_roi_folder = _resolve_bundle_roi_folder(roi_dirs, bundle)
            if not bundle_roi_folder:
                log(f"Skipping {bundle}: ROI folder not found under segmentations/roi")
                continue
            masking_args, include_count, _exclude_count = _collect_targeted_masks(bundle_roi_folder, roi_files_opt, log)
            if include_count == 0 or not masking_args:
                log(f"Skipping {bundle}: no non-empty inclusion ROI(s) present")
                continue
            out_name = sanitize_name(bundle) or bundle
            out_tck = tracts_dir / f'{out_name}.tck'
            log(f"Starting bundle {out_name} (inclusion ROIs: {include_count})")
            _tckedit_atomic(run, whole_brain_tck, out_tck, nthreads, masking_args)
            tracked += 1
            log(f"Completed bundle {out_name}")
            if set_progress:
                set_progress(int(((idx + 1) / total_bundles) * 100))

        if tracked == 0:
            raise RuntimeError(f"No valid inclusion ROIs found for requested bundle(s): {', '.join(target_bundles)}")
        if set_progress:
            set_progress(100)
        log('trackBundles finished')
        return

    roi_dir = roi_dirs[0]

    # Discover all ROI folders with inclusion ROIs
    roi_bundles = []
    for child in sorted(roi_dir.iterdir()):
        if child.is_dir() and any(r.name.startswith('include') for r in child.glob('include*.nii.gz')):
            roi_bundles.append(child.name)

    if not roi_bundles:
        log('No ROI folders with inclusion masks found – nothing to track')
        return

    # Check which bundles already have TCK files in processed/tracts
    existing_tcks = set()
    if tracts_dir.exists():
        for tck_file in tracts_dir.glob('*.tck'):
            if not tck_file.stem.endswith('.tmp'):  # leftover from an interrupted tckedit
                existing_tcks.add(tck_file.stem)

    # Bundles filtered from a tractogram that has since been regenerated are stale: re-track them all
    stale = stale_upstream(sp, 'trackBundles', tracts_dir) if existing_tcks else None
    if stale:
        log_stale_upstream(log, stale)
        existing_tcks = set()

    # Filter to only track bundles that are missing (have ROI but no TCK)
    bundles_to_track = [b for b in roi_bundles if b not in existing_tcks]

    if not bundles_to_track:
        log('All bundles with ROIs already have corresponding TCK files – nothing to track')
        return

    log(f"Found {len(roi_bundles)} ROI folders, {len(existing_tcks)} existing TCK files")
    log(f"Tracking {len(bundles_to_track)} missing bundles: {', '.join(bundles_to_track)}")

    # Locate whole-brain tractogram (replaces per-bundle tckgen + FOD seeding)
    whole_brain_tck = _find_whole_brain_tractogram(sp, log, ctx, run)
    if not whole_brain_tck or not whole_brain_tck.exists():
        log('No whole-brain tractogram found – cannot filter bundles. Run reconstruction first (expected *ifod2*.tck under processed/)')
        raise RuntimeError('No whole-brain tractogram found for tckedit')

    log(f"Using whole-brain tractogram: {whole_brain_tck}")

    nthreads = get_safe_thread_count()
    log(f"Filtering with tckedit using {nthreads} threads (-nthreads {nthreads})")

    total_bundles = len(bundles_to_track)
    # Iterate bundles
    for idx, bundle in enumerate(bundles_to_track):
        bundle_roi_folder = roi_dir / bundle
        if not bundle_roi_folder.is_dir():
            log(f"Skipping {bundle}: ROI folder {bundle_roi_folder} not found")
            continue

        # Count inclusion ROIs
        include_count = len(list(bundle_roi_folder.glob('include*.nii.gz')))
        if include_count == 0:
            log(f"Skipping {bundle}: no inclusion ROI(s) present")
            continue

        log(f"Starting bundle {bundle} (inclusion ROIs: {include_count})")

        # Build masking arguments (-include / -exclude) – sorted for reproducibility
        masking_args = []
        for roi in sorted(bundle_roi_folder.glob('*.nii.gz')):
            name = roi.name
            if name.startswith('include'):
                masking_args += ['-include', str(roi)]
            elif name.startswith('exclude'):
                masking_args += ['-exclude', str(roi)]

        if not masking_args:
            log(f"Skipping {bundle}: no valid ROI masks to filter with")
            continue

        out_tck = tracts_dir / f'{bundle}.tck'

        # tckedit filtering: extract streamlines that satisfy include/exclude criteria
        # Syntax: tckedit <input> <output> -nthreads <N> -force -include <roi> [-exclude <roi>] ...
        _tckedit_atomic(run, whole_brain_tck, out_tck, nthreads, masking_args)

        log(f"Completed bundle {bundle}")
        if set_progress:
            set_progress(int(((idx + 1) / total_bundles) * 100))

    write_params_sidecar(tracts_dir, 'trackBundles', resolve_params('trackBundles', {}, {}), 'tckedit', None,
                         inputs=upstream_stamps(sp, 'trackBundles'))
    if set_progress: set_progress(100)
    log('trackBundles finished')
