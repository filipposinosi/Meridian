"""Cortex and white matter segmentation module.

Ports logic from legacy Bash script `segmentBrainStructures.sh` into Python.
Features:
  - FastSurfer (docker) OR SynthSeg selection based on module options
  - Optional skipping of surface reconstruction (FastSurfer) via fastsurferOptions choice box
  - Optional SynthSR pre-processing for SynthSeg via synthsegOptions choice box (off by default)
  - Generation of QSIPrep->FreeSurfer and Native->FreeSurfer affine (ANTs)
  - Creation of inverse MRtrix warp (warpinit + ANTs apply of the inverse affine + warpcorrect)
  - Application of transform to aparc.DKTatlas+aseg.deep.mgz if present to produce parcellations in QSIPrep and native spaces

Cancellation-aware: uses register_process and checks is_run_cancelled for early termination.
No placeholders: All commands mirror original operations; errors raise RuntimeError.
"""
import hashlib
import os
import shutil
import subprocess
from pathlib import Path
from .registry import register_module
from ..services.dependency_install import docker_cli, docker_exe
from ..core import SubjectPaths, register_container, detect_gpu, get_safe_thread_count, generate_container_name, discover_tool_path, require_freesurfer_license
from ..services.tool_paths import TOOL_PATHS
import json
from .exec_utils import run_cmd, default_logger
from .params import resolve_params, load_module_defaults, write_params_sidecar, read_params_hash, mark_params_incomplete, upstream_stamps, stale_upstream, log_stale_upstream

def _with_input_flags(resolved, workflow: str, skip_surface: bool, use_synthsr: bool):
    extras = {}
    if workflow == 'fastsurfer' and not skip_surface:
        extras['skip_surface'] = False
    if workflow == 'synthseg' and use_synthsr:
        extras['use_synthsr'] = True
    if not extras:
        return resolved
    digest = hashlib.sha256((resolved.hash + json.dumps(extras, sort_keys=True)).encode()).hexdigest()[:12]
    return resolved._replace(hash=digest, non_defaults={**resolved.non_defaults, **extras})


@register_module("segmentBrainStructures")
def run_segment_brain_structures(sp: SubjectPaths, log=None, opts=None, ctx=None):
    if log is None:
        log = default_logger("segmentBrainStructures", sp.subject_id)
    if ctx is None:
        ctx = {}
    set_progress = ctx.get('set_progress')

    # Determine workflow choice and skipSurface/useSynthSR inputs coming from options system
    workflow = None
    skip_surface = True  # default to skip surface reconstruction
    use_synthsr = False  # SynthSR is opt-in
    if isinstance(opts, dict):
        workflow = (opts.get('choice') or opts.get('workflow') or '').strip().lower() or 'fastsurfer'
        inputs = opts.get('inputs') or {}
        if isinstance(inputs, dict):
            # New format: read from fastsurferOptions/synthsegOptions arrays
            fastsurfer_opts = inputs.get('fastsurferOptions', ['skipSurface'])
            if isinstance(fastsurfer_opts, list):
                skip_surface = 'skipSurface' in fastsurfer_opts

            synthseg_opts = inputs.get('synthsegOptions', [])
            if isinstance(synthseg_opts, list):
                use_synthsr = 'useSynthSR' in synthseg_opts

            # Legacy format: backward compatibility with old boolean inputs
            if 'skipSurface' in inputs and isinstance(inputs['skipSurface'], bool):
                skip_surface = inputs['skipSurface']
            if 'useSynthSR' in inputs and isinstance(inputs['useSynthSR'], bool):
                use_synthsr = inputs['useSynthSR']
    if workflow not in ('fastsurfer','synthseg'):
        log(f"[WARN] Unknown workflow '{workflow}', defaulting to fastsurfer")
        workflow = 'fastsurfer'

    resolved = resolve_params('segmentBrainStructures',
                              {**(opts if isinstance(opts, dict) else {}), 'choice': workflow},
                              load_module_defaults('segmentBrainStructures'))
    # skipSurface / useSynthSR come from the inputs boxes, not ParamSpecs: fold non-default values
    # into the hash so toggling them re-runs (defaults leave the hash unchanged).
    resolved = _with_input_flags(resolved, workflow, skip_surface, use_synthsr)
    pv = resolved.values
    if resolved.non_defaults:
        log(f"Non-default segmentBrainStructures parameters: {json.dumps(resolved.non_defaults, sort_keys=True)}")

    freesurfer_dir = sp.freesurfer
    freesurfer_dir.mkdir(parents=True, exist_ok=True)
    # Determine if segmentation already exists based on workflow-specific outputs
    fs_subject_dir = freesurfer_dir / f'sub-{sp.subject_id}' / 'mri'
    def _segmentation_exists(wf: str) -> bool:
        if not fs_subject_dir.exists():
            return False
        if wf == 'fastsurfer' and not skip_surface:
            # A full run must have produced the surfaces (a --seg_only run only has volumes)
            surf = fs_subject_dir.parent / 'surf'
            if not all((surf / f'{h}.{k}').exists() for h in ('lh', 'rh') for k in ('white', 'pial')):
                return False
        try:
            for p in fs_subject_dir.iterdir():
                if not p.is_file():
                    continue
                name = p.name.lower()
                if wf == 'fastsurfer':
                    # Any mgz containing 'aseg' counts
                    if p.suffix == '.mgz' and 'aseg' in name:
                        return True
                elif wf == 'synthseg':
                    # Any nii / nii.gz containing 'aseg' counts
                    if (p.suffix in ('.nii', '.gz') or name.endswith('.nii.gz')) and 'aseg' in name:
                        return True
        except Exception:
            return False
        return False
    segmentation_already_done = _segmentation_exists(workflow)
    out_parc_qsiprep = sp.processed / 'preprocessing' / 'anat' / f'sub-{sp.subject_id}_desc-parcellations.nii.gz'
    out_parc_native = sp.native_anat / f'sub-{sp.subject_id}_parcellations.nii'
    if segmentation_already_done:
        # Re-run when the parameters differ from those that produced the existing outputs
        stored = read_params_hash(fs_subject_dir)
        stale_in = stale_upstream(sp, 'segmentBrainStructures', fs_subject_dir)
        if stale_in:
            log_stale_upstream(log, stale_in)
        if stale_in or (stored != resolved.hash and not (stored is None and not resolved.non_defaults)):
            if not stale_in:
                log('Segmentation parameters changed since the last run – re-running')
            segmentation_already_done = False
            for stale in (out_parc_qsiprep, out_parc_native):
                try: stale.unlink()
                except FileNotFoundError: pass

    # Determine anatomical input (lesion inpainted vs native)
    # Check for LIT (deepmi/lit) inpainted output first, fallback to native T1w
    lit_inpainted = sp.native_anat / 'LIT' / 'inpainting_volumes' / 'inpainting_result.nii.gz'
    if list(sp.main_folder.rglob(f"sub-{sp.subject_id}_lesion.nii.gz")):
        # Try to find LIT inpainted output
        if lit_inpainted.exists():
            t1folder = lit_inpainted.parent
            t1name = lit_inpainted.name
            target_anat = lit_inpainted
            log(f'Using LIT inpainted image: {lit_inpainted}')
        else:
            # Fallback to native T1w if inpainting hasn't been run yet
            t1name = f"sub-{sp.subject_id}_T1w.nii.gz"
            t1folder = sp.native_anat
            target_anat = t1folder / t1name
            log('Lesion mask detected but no inpainted image found; using native T1w')
    else:
        t1name = f"sub-{sp.subject_id}_T1w.nii.gz"
        t1folder = sp.native_anat
        target_anat = t1folder / t1name

    cancel_msg = '[INFO] Cancellation detected – terminating command'

    if not segmentation_already_done:
        log('Starting cortex / white matter segmentation')
        if set_progress: set_progress(10)
        # GPU flag
        has_gpu, gpu_args = detect_gpu()
        if has_gpu:
            log('NVIDIA GPU detected – enabling GPU for FastSurfer')
        mark_params_incomplete(fs_subject_dir)

        if workflow == 'fastsurfer':
            log('Parcellating with FastSurfer')
            if set_progress: set_progress(30)
            skip_flag = []
            if skip_surface:
                skip_flag = ['--seg_only']
            fs_license = require_freesurfer_license()
            container_name = generate_container_name("fastsurfer", sp.subject_id, ctx)
            fs_extra = []
            if pv['atlas_3t']:
                fs_extra.append('--3T')
            if pv['device'] != 'auto':
                fs_extra += ['--device', pv['device']]
            image = f"deepmi/fastsurfer:{pv['image_tag']}"
            cmd = [
                docker_exe(),'run','--name',container_name,*gpu_args,
                '-v', f'{t1folder}:/data',
                '-v', f'{freesurfer_dir}:/output',
                '-v', f'{fs_license}:/fs_license/license.txt:ro',
                '--user','root','--rm',image,
                '--fs_license','/fs_license/license.txt',
                '--t1', f'/data/{t1name}',
                '--sid', f'sub-{sp.subject_id}','--sd','/output','--allow_root',
                *(['--no_cereb'] if pv['no_cereb'] else []),
                *(['--no_hypothal'] if pv['no_hypothal'] else []),
                '--threads', str(get_safe_thread_count()), '--vox_size', pv['vox_size'], *skip_flag, *fs_extra
            ]
            if docker_cli():
                if ctx and 'run_id' in ctx:
                    register_container(ctx['run_id'], container_name)
                run_cmd(cmd, log, ctx, critical=True, cancel_message=cancel_msg)
            else:
                raise RuntimeError('Docker not available for FastSurfer segmentation')
        elif workflow == 'synthseg':
            log('Parcellating with SynthSeg (with SynthSR pre-processing)')
            if set_progress: set_progress(30)

            # Auto-discover SynthSeg path
            synthseg_root_path = discover_tool_path('SynthSeg')
            if not synthseg_root_path:
                raise RuntimeError(f'SynthSeg not found. Expected at {TOOL_PATHS.tool_destination("SynthSeg")}')
            log(f'Found SynthSeg at: {synthseg_root_path}')

            synthseg_script = synthseg_root_path / 'scripts' / 'commands' / 'SynthSeg_predict.py'
            if not synthseg_script.exists():
                raise RuntimeError(f'SynthSeg script not found: {synthseg_script}')

            # Only validate SynthSR if we plan to use it
            synthsr_root_path = None
            synthsr_script = None
            if use_synthsr:
                synthsr_root_path = discover_tool_path('SynthSR')
                if not synthsr_root_path:
                    raise RuntimeError(f'SynthSR not found. Expected at {TOOL_PATHS.tool_destination("SynthSR")}')
                log(f'Found SynthSR at: {synthsr_root_path}')
                synthsr_script = synthsr_root_path / 'scripts' / 'predict_command_line.py'
                if not synthsr_script.exists():
                    raise RuntimeError(f'SynthSR script not found: {synthsr_script}')

            # Output directory: FreeSurfer style layout under freesurfer_dir/sub-<id>/mri
            fs_subj_mri = freesurfer_dir / f'sub-{sp.subject_id}' / 'mri'
            fs_subj_mri.mkdir(parents=True, exist_ok=True)

            threads = str(get_safe_thread_count())

            # Intermediate SynthSR output (input to SynthSeg)
            synthsr_out = fs_subj_mri / (target_anat.stem + '_synth.nii.gz')

            def _resolve_python(root: Path) -> Path:
                """Attempt to resolve an explicit python interpreter for a given tool root."""
                # managed ml environment (shared by SynthSeg/SynthSR)
                ml_env = TOOL_PATHS.installed_environment('ml')
                if ml_env is not None:
                    for py_name in ('python', 'python3'):
                        cand = ml_env / 'bin' / py_name
                        if cand.exists():
                            log(f"Using managed ml interpreter: {cand}")
                            return cand
                # local venv (uv or standard)
                for rel in ('.venv/bin/python','.venv/bin/python3','venv/bin/python','venv/bin/python3'):
                    cand = root / rel
                    if cand.exists():
                        log(f"Using venv interpreter: {cand}")
                        return cand
                # root/bin/python*
                for name in ('python','python3'):
                    cand = root / 'bin' / name
                    if cand.exists():
                        log(f"Using local bin interpreter: {cand}")
                        return cand
                # PATH lookup (last resort)
                for name in ('python3','python'):
                    from shutil import which
                    w = which(name)
                    if w:
                        log(f"Using PATH interpreter: {w}")
                        return Path(w)
                raise RuntimeError('No Python interpreter found')

            python_synthseg = _resolve_python(synthseg_root_path)

            # Determine input for SynthSeg
            synthseg_input = target_anat

            # Conditionally run SynthSR pre-processing
            if use_synthsr:
                python_synthsr = _resolve_python(synthsr_root_path)
                log('Running SynthSR (generating synthetic structural)')
                sr_cmd = [str(python_synthsr), str(synthsr_script), str(target_anat), str(synthsr_out), '--cpu', '--threads', threads]
                run_cmd(sr_cmd, log, ctx, critical=True, cancel_message=cancel_msg, cwd=str(synthsr_root_path))
                if not synthsr_out.exists():
                    raise RuntimeError('SynthSR output not produced')
                log('SynthSR completed')
                synthseg_input = synthsr_out
            else:
                log('Skipping SynthSR pre-processing (disabled by user)')

            # Target output segmentation file (mimic aseg style for downstream detection)
            out_seg = fs_subj_mri / 'aparc+aseg_space-native.nii.gz'

            # Run SynthSeg
            input_desc = "SynthSR output" if use_synthsr else "original anatomical"
            log(f'Running SynthSeg on {input_desc}')
            seg_cmd = [str(python_synthseg), str(synthseg_script), '--i', str(synthseg_input), '--o', str(out_seg), '--cpu']
            if pv['parc']:
                seg_cmd.append('--parc')
            if pv['robust']:
                seg_cmd.append('--robust')
            if pv['save_volumes']:
                seg_cmd += ['--vol', str(fs_subj_mri / 'synthseg_volumes.csv')]
            if pv['save_qc']:
                seg_cmd += ['--qc', str(fs_subj_mri / 'synthseg_qc.csv')]
            seg_cmd += ['--threads', threads]
            run_cmd(seg_cmd, log, ctx, critical=True, cancel_message=cancel_msg, cwd=str(synthseg_root_path))
            if not out_seg.exists():
                raise RuntimeError('SynthSeg failed to produce output segmentation')
            log('SynthSeg segmentation completed')

            # Delete CSF label from segmentation using mrcalc (label 24)
            log('Removing CSF label (24) from SynthSeg segmentation')
            temp_nocsf = fs_subj_mri / 'aparc+aseg_nocsf.nii.gz'
            temp_nocsf_zero = fs_subj_mri / 'aparc+aseg_nocsf_zero.nii.gz'
            run_cmd(['mrcalc', str(out_seg), '24', '-eq', str(temp_nocsf), '-force'], log, ctx, critical=True, cancel_message=cancel_msg)
            run_cmd(['mrcalc', 1, str(temp_nocsf), '-sub', str(temp_nocsf_zero), '-force'], log, ctx, critical=True, cancel_message=cancel_msg)
            run_cmd(['mrcalc', str(out_seg), str(temp_nocsf_zero), '-mul', str(out_seg), '-force'], log, ctx, critical=True, cancel_message=cancel_msg)

            # Cleanup temporary files
            if temp_nocsf.exists():
                try: temp_nocsf.unlink()
                except Exception: pass

            if temp_nocsf_zero.exists():
                try: temp_nocsf_zero.unlink()
                except Exception: pass

            # Extract labels 2 and 41 (left/right cerebral white matter) into wmparc.nii.gz
            wmparc_out = fs_subj_mri / 'wmparc.nii.gz'
            log('Extracting cerebral white matter labels into wmparc.nii.gz')
            run_cmd(['mrcalc', str(out_seg), '2', '-eq', str(wmparc_out), '-force'], log, ctx, critical=True, cancel_message=cancel_msg)
            run_cmd(['mrcalc', str(out_seg), '41', '-eq', str(wmparc_out), '-add', str(wmparc_out), '-force'], log, ctx, critical=True, cancel_message=cancel_msg)
            log('Cerebral white matter extraction completed')

            # Decompress the final outputs
            if out_seg.suffix == '.gz':
                run_cmd(['gunzip', '-kf', str(out_seg)], log, ctx, critical=True, cancel_message=cancel_msg)
            if wmparc_out.suffix == '.gz':
                run_cmd(['gunzip', '-kf', str(wmparc_out)], log, ctx, critical=True, cancel_message=cancel_msg)
            log('CSF label removed from SynthSeg segmentation, extracted white matter parcellation')
        if workflow == 'fastsurfer':
            write_params_sidecar(fs_subject_dir, 'segmentBrainStructures', resolved, 'fastsurfer',
                                 f"deepmi/fastsurfer:{pv['image_tag']}",
                                 inputs=upstream_stamps(sp, 'segmentBrainStructures'))
        else:
            write_params_sidecar(fs_subject_dir, 'segmentBrainStructures', resolved,
                                 'synthseg+synthsr' if use_synthsr else 'synthseg', None,
                                 inputs=upstream_stamps(sp, 'segmentBrainStructures'))
        if set_progress: set_progress(70)
        log('Successfully segmented cortex and white matter')
    else:
        log('Segmentation outputs already present – skipping segmentation step')

    # Determine FreeSurfer anatomical (fixed image)
    if (fs_subject_dir / 'orig.mgz').exists():
        freesurfer_anat = fs_subject_dir / 'orig.mgz'
    else:
        freesurfer_anat = fs_subject_dir / 'native.mgz'

    if set_progress: set_progress(75)
    # QSIPrep -> FreeSurfer transforms
    qsiprep_to_fs = sp.transformations / 'qsiprep_to_fs'
    qsiprep_to_fs.mkdir(parents=True, exist_ok=True)
    mat_qsiprep_to_fs = qsiprep_to_fs / 'output0GenericAffine.mat'
    xform_qsiprep_to_fs_exists = mat_qsiprep_to_fs.exists()
    if not xform_qsiprep_to_fs_exists:
        if not freesurfer_anat.exists():
            log('[WARN] FreeSurfer anatomical not found – skipping QSIPrep->FS registration')
        else:
            qsiprep_anat = sp.structural_preproc
            if not qsiprep_anat or not qsiprep_anat.exists():
                log('[WARN] QSIPrep structural not found – skipping QSIPrep->FS transform')
            else:
                log('Running ANTs registration (QSIPrep → FreeSurfer)')
                run_cmd([
                    'antsRegistrationSyNQuick.sh', '-d', '3',
                    '-f', str(freesurfer_anat), '-m', str(qsiprep_anat),
                    '-o', str(qsiprep_to_fs / 'output'), '-t', 'a',
                    '-n', str(get_safe_thread_count()),
                ], log, ctx, critical=True)
                run_cmd(['warpinit', str(freesurfer_anat), 'inverse_warp-[].nii.gz'], log, ctx, critical=False, cwd=str(qsiprep_to_fs), cancel_message=cancel_msg)
                for i in range(3):
                    comp = qsiprep_to_fs / f'inverse_warp-{i}.nii.gz'
                    if comp.exists():
                        run_cmd([
                            'antsApplyTransforms', '-d', '3',
                            '-i', str(comp), '-r', str(qsiprep_anat),
                            '-t', f'[{mat_qsiprep_to_fs},1]',
                            '-o', str(qsiprep_to_fs / f'inverse_mrtrix_warp-{i}.nii.gz'),
                            '-n', 'Linear',
                        ], log, ctx, critical=False)
                run_cmd(['warpcorrect', 'inverse_mrtrix_warp-[].nii.gz', 'final_warp_corrected.nii.gz', '-marker', '2147483647'], log, ctx, critical=False, cwd=str(qsiprep_to_fs), cancel_message=cancel_msg)
                for p in qsiprep_to_fs.glob('inverse_*.nii.gz'):
                    try: p.unlink()
                    except Exception: pass
                log('QSIPrep->FS transforms generated')
    else:
        log('QSIPrep-to-Freesurfer transformations already exist')

    # Apply aseg deep file transform to QSIPrep space
    fs_mri_dir = freesurfer_dir / f'sub-{sp.subject_id}' / 'mri'
    aseg_deep = None
    if fs_mri_dir.exists():
        for p in fs_mri_dir.iterdir():
            if p.is_file():
                name = p.name.lower()
                if 'aparc' in name and 'aseg' in name:
                    aseg_deep = p
                    break
    if aseg_deep and aseg_deep.exists():
        if not out_parc_qsiprep.exists():
            if mat_qsiprep_to_fs.exists() and sp.structural_preproc and sp.structural_preproc.exists():
                log('Applying ANTs transform to aseg (QSIPrep space, inverse)')
                run_cmd([
                    'antsApplyTransforms', '-d', '3',
                    '-i', str(aseg_deep), '-r', str(sp.structural_preproc),
                    '-t', f'[{mat_qsiprep_to_fs},1]',
                    '-o', str(out_parc_qsiprep), '-n', 'NearestNeighbor',
                ], log, ctx, critical=True)
                log('Applied transform to aseg (QSIPrep space)')
            else:
                log('[WARN] Missing QSIPrep->FS transform or structural for aseg application')
    else:
        log('[WARN] Aseg deep file not found – skipping QSIPrep parcellation projection')

    if set_progress: set_progress(85)
    # Native -> FreeSurfer transforms
    native_to_fs = sp.transformations / 'native_to_fs'
    native_to_fs.mkdir(parents=True, exist_ok=True)
    mat_native_to_fs = native_to_fs / 'output0GenericAffine.mat'
    xform_native_to_fs_exists = mat_native_to_fs.exists()
    native_anat = sp.native_anat / f'sub-{sp.subject_id}_T1w.nii.gz'
    if not xform_native_to_fs_exists:
        if not freesurfer_anat.exists():
            log('[WARN] FreeSurfer anatomical not found – skipping native->FS registration')
        else:
            log('Generating native to FreeSurfer transformations')
            if not native_anat.exists():
                log('[WARN] Native anatomical not found – skipping native->FS registration')
            else:
                run_cmd([
                    'antsRegistrationSyNQuick.sh', '-d', '3',
                    '-f', str(freesurfer_anat), '-m', str(native_anat),
                    '-o', str(native_to_fs / 'output'), '-t', 'a',
                    '-n', str(get_safe_thread_count()),
                ], log, ctx, critical=True)
                log('Native->FS transform generated')
    else:
        log('Native-to-Freesurfer transformations already exist')

    # Project the parcellation into native space whenever the transform exists and the output is
    # missing (also after a parameter-driven invalidation that left the transform in place).
    xform_native_ready = mat_native_to_fs.exists()
    if aseg_deep and aseg_deep.exists() and xform_native_ready and native_anat.exists() and not out_parc_native.exists():
        run_cmd([
            'antsApplyTransforms', '-d', '3',
            '-i', str(aseg_deep), '-r', str(native_anat),
            '-t', f'[{mat_native_to_fs},1]',
            '-o', str(out_parc_native), '-n', 'NearestNeighbor',
        ], log, ctx, critical=True)
        log('Applied transform to aseg (native space)')

    if set_progress: set_progress(100)
    log('segmentBrainStructures finished')
