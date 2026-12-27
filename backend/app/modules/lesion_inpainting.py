"""Lesion Inpainting module using deepmi:LIT (Lesion Inpainting Tool).

This module inpaints lesions on T1-weighted MRI scans from the healthy side
using the LIT (Lesion Inpainting Tool) Docker container from deepmi.

Workflow:
  1. Locate required inputs: native T1w image and lesion mask
  2. Read LIT working directory from config.json
  3. Detect GPU availability (NVIDIA only)
  4. Create output directory (native_anat/LIT)
  5. Execute deepmi/lit Docker container with appropriate mounts
  6. Generate inpainted T1w image and associated outputs

Required inputs:
  - sub-<id>/anat/sub-<id>_T1w.nii.gz (native T1-weighted image)
  - sub-<id>/anat/sub-<id>_lesion.nii.gz (binary lesion mask)

Configuration (in config/config.json):
  - "LIT": path to LIT working directory (mounted as /inpainting in container)

Outputs (in sub-<id>/anat/LIT/):
  - inpainted_volumes/inpainting_result.nii.gz (main inpainted result)
  - Additional LIT outputs and logs

Implementation notes:
  - GPU support: Automatically detects NVIDIA GPUs via nvidia-smi and enables
    --gpus all flag if available; gracefully falls back to CPU if not
  - FreeSurfer license: Mounts the user-supplied license (Settings) for LIT's internal FreeSurfer usage
  - Docker requirements: Requires Docker and deepmi/lit image
  - Volume mounts: Read-only access to input files, read-write for output directory
"""
from __future__ import annotations
import json
import shutil
from pathlib import Path
from typing import Optional, Dict, Any

from .registry import register_module
from ..core import SubjectPaths, register_container, discover_tool_path, require_freesurfer_license, detect_gpu
from ..services.tool_paths import TOOL_PATHS
from .exec_utils import run_cmd, default_logger
from .params import resolve_params, load_module_defaults, write_params_sidecar, mark_params_incomplete, read_params_hash
from ..services.dependency_install import docker_cli, docker_exe

@register_module("lesionInpainting")
def run_lesion_inpainting(sp: SubjectPaths, log=None, opts=None, ctx=None):
    """Execute lesion inpainting using deepmi:LIT for a subject.

    Steps:
      1. Validate required inputs (T1w image and lesion mask)
      2. Detect GPU availability
      3. Create output directory
      4. Build and execute deepmi/lit Docker command
      5. Verify output generation
    """
    if log is None:  # pragma: no cover - fallback logging
        def log(msg: str):  # type: ignore
            print(f"[lesionInpainting {sp.subject_id}] {msg}")

    resolved = resolve_params('lesionInpainting', opts if isinstance(opts, dict) else {},
                              load_module_defaults('lesionInpainting'))
    if resolved.non_defaults:
        log(f"Non-default lesionInpainting parameters: {json.dumps(resolved.non_defaults, sort_keys=True)}")

    # ------------------------------------------------------------------
    # Paths & validation
    # ------------------------------------------------------------------
    native_t1 = sp.native_anat / f'sub-{sp.subject_id}_T1w.nii.gz'
    lesion_mask = sp.native_anat / f'sub-{sp.subject_id}_lesion.nii.gz'
    out_dir = sp.native_anat / 'LIT'

    if not native_t1.exists():
        raise RuntimeError(f'Native T1w image not found: {native_t1}')
    if not lesion_mask.exists():
        raise RuntimeError(f'Lesion mask not found: {lesion_mask}')

    # Skip when a previous run's output exists and was produced with the same parameters
    existing_output = out_dir / 'inpainting_volumes' / 'inpainting_result.nii.gz'
    newer_input = existing_output.exists() and any(
        p.stat().st_mtime > existing_output.stat().st_mtime for p in (native_t1, lesion_mask))
    if newer_input:
        log('Lesion mask or T1w changed since the last inpainting – re-running')
    elif existing_output.exists():
        stored = read_params_hash(out_dir)
        if stored == resolved.hash or (stored is None and not resolved.non_defaults):
            log(f'Lesion inpainting output already present for these parameters – skipping: {existing_output}')
            return
        log('Lesion inpainting parameters changed since the last run – re-running')

    # ------------------------------------------------------------------
    # Check voxel size and resample if needed
    # ------------------------------------------------------------------
    t1_to_use = native_t1
    needs_resampling = False

    if shutil.which('mrinfo'):
        try:
            # Get voxel size using mrinfo
            import subprocess
            result = subprocess.run(
                ['mrinfo', str(native_t1), '-spacing'],
                capture_output=True,
                text=True,
                check=True
            )
            voxel_sizes = [float(x) for x in result.stdout.strip().split()]
            min_voxel_size = min(voxel_sizes)
            log(f'Native T1w voxel size: {voxel_sizes} mm (min: {min_voxel_size:.3f} mm)')

            if min_voxel_size < 0.7:
                needs_resampling = True
                log(f'Voxel size ({min_voxel_size:.3f} mm) < 0.7 mm – resampling required')
        except Exception as e:
            log(f'[WARN] Failed to get voxel size from mrinfo: {e}')
    else:
        log('[WARN] mrinfo not available – skipping voxel size check')

    # Perform resampling if needed
    if needs_resampling:
        resampled_t1 = sp.native_anat / f'sub-{sp.subject_id}_T1w_resampled.nii.gz'
        log('Resampling T1w to 1x1x1 mm using mrgrid')
        run_cmd([
            'mrgrid', str(native_t1),
            'regrid', '-voxel', '1.0',
            str(resampled_t1), '-force',
        ], log, ctx, critical=True)
        if not resampled_t1.exists():
            raise RuntimeError(f'Resampling failed – output not found: {resampled_t1}')
        log(f'Resampled T1w created: {resampled_t1}')
        t1_to_use = resampled_t1
    else:
        log('Native T1w voxel size is appropriate – no resampling needed')

    # Create output directory
    out_dir.mkdir(parents=True, exist_ok=True)
    log(f'Output directory: {out_dir}')

    # ------------------------------------------------------------------
    # GPU detection
    # ------------------------------------------------------------------
    has_gpu, gpu_args = detect_gpu()
    if has_gpu:
        log('NVIDIA GPU detected – enabling GPU acceleration for LIT')
    else:
        log('No GPU detected – LIT will run on CPU (this may be slower)')

    # ------------------------------------------------------------------
    # Docker availability check
    # ------------------------------------------------------------------
    if not docker_cli():
        raise RuntimeError('Docker not available – cannot run LIT inpainting')

    # ------------------------------------------------------------------
    # LIT working directory (auto-discover or create)
    # ------------------------------------------------------------------
    lit_working_path = discover_tool_path('neurolit')
    if not lit_working_path:
        # Fallback: create default location if not found
        lit_working_path = TOOL_PATHS.tool_destination('neurolit')
        log(f'LIT working directory not found, creating default: {lit_working_path}')
        try:
            lit_working_path.mkdir(parents=True, exist_ok=True)
        except Exception as e:
            raise RuntimeError(f'Failed to create LIT working directory: {e}')
    elif not lit_working_path.exists():
        log(f'[WARN] LIT working directory not found: {lit_working_path}, attempting to create it')
        try:
            lit_working_path.mkdir(parents=True, exist_ok=True)
        except Exception as e:
            raise RuntimeError(f'Failed to create LIT working directory: {e}')

    log(f'LIT working directory: {lit_working_path}')

    # ------------------------------------------------------------------
    # FreeSurfer license path (user-supplied via Settings; fails fast)
    # ------------------------------------------------------------------
    fs_license = require_freesurfer_license()

    # ------------------------------------------------------------------
    # Build Docker command
    # ------------------------------------------------------------------
    container_name = f"meridian_lit_{sp.subject_id}"
    if ctx and 'run_id' in ctx:
        container_name = f"meridian_lit_{sp.subject_id}_{ctx['run_id'][:8]}"

    cmd = [
        docker_exe(), 'run',
        '--name', container_name,
        *gpu_args,
        '--rm',
        '-v', f'{t1_to_use}:{t1_to_use}:ro',
        '-v', f'{lesion_mask}:{lesion_mask}:ro',
        '-v', f'{out_dir}:{out_dir}',
        '-v', f'{fs_license}:/fs_license/license.txt:ro',
        '-v', f'{lit_working_path}:/inpainting',
        'deepmi/lit:0.5.0',
        '-i', str(t1_to_use),
        '-m', str(lesion_mask),
        '-o', str(out_dir),
        '--dilate', str(resolved.values['dilate'])
    ]

    if ctx and 'run_id' in ctx:
        register_container(ctx['run_id'], container_name)

    set_progress = ctx.get('set_progress') if ctx else None
    # ------------------------------------------------------------------
    # Execute LIT inpainting
    # ------------------------------------------------------------------
    if set_progress: set_progress(10)
    log('Starting lesion inpainting with deepmi:LIT')
    log(f'Input T1w: {t1_to_use}')
    log(f'Lesion mask: {lesion_mask}')

    if set_progress: set_progress(50)
    mark_params_incomplete(out_dir)
    run_cmd(cmd, log, ctx, critical=True)

    # ------------------------------------------------------------------
    # Verify output
    # ------------------------------------------------------------------
    # LIT produces output at: LIT/inpainted_volumes/inpainting_result.nii.gz
    expected_output = out_dir / 'inpainting_volumes' / 'inpainting_result.nii.gz'
    if not expected_output.exists():
        # Check for any output files to help debugging
        inpainting_dir = out_dir / 'inpainting_volumes'
        if inpainting_dir.exists():
            outputs = list(inpainting_dir.glob('*.nii.gz'))
            if outputs:
                log(f'Found output files in inpainting_volumes: {[f.name for f in outputs]}')
        raise RuntimeError('Lesion inpainting produced no output: inpainting_volumes/inpainting_result.nii.gz not found')
    log(f'Lesion inpainting completed successfully: {expected_output}')

    # Only mark the params sidecar complete once the output is verified
    write_params_sidecar(out_dir, 'lesionInpainting', resolved, 'lit', 'deepmi/lit:0.5.0')

    if set_progress: set_progress(100)
    log('Lesion inpainting finished')
