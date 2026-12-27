"""Build inclusion/exclusion ROI masks and seeding masks from segmentation outputs.

Port of legacy Bash script `buildMasks.sh` into Python module interface.

Logic:
 1. Dilate each cortical segmentation mask (if cortical folder exists and dilated subfolder absent).
 2. For TractSeg endings_segmentations: group *_b / *_e masks by bundle prefix creating bundle folder
    and copy as include_*.nii.gz masks.
 3. For TractSeg bundle_segmentations: for each bundle mask, create bundle folder, generate exclusion mask
    by dilating bundle 10 passes and inverting, and copy original segmentation as seeding.nii.gz.

Outputs placed under processed/segmentations/roi/<bundle>/ ... following prior conventions.

Cancellation-aware via run_cmd wrapper. Non-critical failures allowed for optional steps.
"""
from __future__ import annotations
import os
from pathlib import Path
from typing import Dict, Any

from .registry import register_module
from ..core import SubjectPaths
from .exec_utils import run_cmd, default_logger, is_cancelled_error

@register_module("buildMasks")
def run_build_masks(sp: SubjectPaths, log=None, opts=None, ctx=None):
    if log is None:
        log = default_logger("buildMasks", sp.subject_id)
    if ctx is None:
        ctx = {}

    seg_root = sp.segmentations

    cortical = seg_root / 'cortical'
    dilated_dir = cortical / 'dilated'
    cancel_msg = '[INFO] Cancellation detected – terminating command'

    # Step 1: Dilate cortical masks if present and not already done
    if cortical.exists() and not dilated_dir.exists():
        log('Dilating cortical masks (4 passes)')
        dilated_dir.mkdir(parents=True, exist_ok=True)
        for nii in sorted(cortical.glob('*.nii.gz')):
            out = dilated_dir / nii.name
            try:
                run_cmd(['maskfilter', str(nii), 'dilate', '-npass', '4', str(out)], log, ctx, critical=False, cancel_message=cancel_msg)
            except Exception as e:
                if is_cancelled_error(e):
                    raise
                log(f"[WARN] Failed to dilate {nii.name}: {e}")
    else:
        if dilated_dir.exists():
            log('Cortical masks already dilated – skipping')

    # Locate TractSeg output folders
    tractseg_endings = None
    tractseg_bundles = None
    for p in sp.main_folder.rglob('tractseg_output'):
        endings = p / 'endings_segmentations'
        bundles = p / 'bundle_segmentations'
        if endings.exists() and tractseg_endings is None:
            tractseg_endings = endings
        if bundles.exists() and tractseg_bundles is None:
            tractseg_bundles = bundles
        if tractseg_endings and tractseg_bundles:
            break

    roi_root = seg_root / 'roi'
    roi_root.mkdir(parents=True, exist_ok=True)
    ref_anat = sp.structural_preproc

    # Step 2: Build inclusion ROIs from endings_segmentations
    if tractseg_endings and tractseg_endings.exists():
        log('Building inclusion ROIs from TractSeg endings segmentations')
        for f in sorted(tractseg_endings.glob('*.nii.gz')):
            filename = f.name
            prefix = filename.rsplit('_', 1)[0]  # remove _b or _e suffix
            bundle_dir = roi_root / prefix
            bundle_dir.mkdir(parents=True, exist_ok=True)
            dest = bundle_dir / f"include_{filename}"
            if not dest.exists():
                run_cmd([
                    'mrgrid', str(f),
                    'regrid', '-template', str(ref_anat),
                    str(dest),
                    '-interp', 'nearest', '-datatype', 'int32', '-force',
                ], log, ctx, critical=False, cancel_message=cancel_msg)
    else:
        log('No TractSeg endings segmentations found')

    # Step 3: Build exclusion and seeding masks from bundle_segmentations
    if tractseg_bundles and tractseg_bundles.exists():
        log('Building exclusion + seeding masks from TractSeg bundle segmentations')
        for f in sorted(tractseg_bundles.glob('*.nii.gz')):
            bundle_name = f.name.rsplit('.nii.gz', 1)[0]  # remove .nii.gz suffix if present
            bundle_dir = roi_root / bundle_name
            bundle_dir.mkdir(parents=True, exist_ok=True)
            exclude_path = bundle_dir / 'exclude_1.nii.gz'
            seed_path = bundle_dir / 'seeding.nii.gz'
            if not exclude_path.exists():
                # maskfilter <file> dilate -npass 10 - | mrthreshold - -invert exclude
                # Implement via temporary pipe: run maskfilter to temp file then mrthreshold
                tmp = bundle_dir / f"_tmp_dilate_{bundle_name}.nii.gz"
                try:
                    run_cmd(['maskfilter', str(f), 'dilate', '-npass', '16', str(tmp)], log, ctx, critical=False, cancel_message=cancel_msg)
                    if tmp.exists():
                        run_cmd(['mrthreshold', str(tmp), '-invert', str(exclude_path)], log, ctx, critical=False, cancel_message=cancel_msg)
                    if tmp.exists():
                        try: tmp.unlink()
                        except Exception: pass
                    run_cmd(['mrgrid', str(exclude_path), 'regrid', '-template', str(ref_anat), str(exclude_path), '-interp', 'nearest', '-datatype', 'int32', '-force'], log, ctx, critical=False, cancel_message=cancel_msg)
                except Exception as e:
                    if is_cancelled_error(e):
                        raise
                    log(f"[WARN] Exclusion generation failed for {bundle_name}: {e}")
            if not seed_path.exists():
                try:
                    run_cmd(['mrgrid', str(f), 'regrid', '-template', str(ref_anat), str(seed_path), '-interp', 'nearest', '-datatype', 'int32', '-force'], log, ctx, critical=False, cancel_message=cancel_msg)
                except Exception as e:
                    if is_cancelled_error(e):
                        raise
                    log(f"[WARN] Failed to copy seeding mask for {bundle_name}: {e}")
    else:
        log('No TractSeg bundle segmentations found')

    log('buildMasks finished')
