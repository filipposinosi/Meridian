"""Autotracking module
Performs automatic bundle segmentation/tracking using one of two frameworks:
  1. BundleSeg (K-D tree clustering based)
  2. TractSeg  (CNN-based segmentation + tracking)

Mirrors logic from the original Bash `autotracking.sh` script with:
  - Framework selection via module options (choice / inputs)
  - FOD discovery
  - Peaks extraction (TractSeg)
  - BundleSeg skull stripping + MNI registration + segmentation + visualization
  - Optional bundle-specific tracking for TractSeg
Streaming logging for each external command; raises RuntimeError on failure.
"""

import json
import os
import shutil
from pathlib import Path
from .registry import register_module
from ..services.dependency_install import docker_cli, docker_exe
from ..core import SubjectPaths, RECON_DIR, register_container, generate_container_name
from .exec_utils import run_cmd, default_logger, ensure_uv_venv, is_cancelled_error, gunzip_atomic
from ..services.tool_paths import TOOL_PATHS
from .params.resolve import REMOVED_CHOICES
from .params import resolve_params, load_module_defaults, write_params_sidecar, read_params_hash, mark_params_incomplete, upstream_stamps, stale_upstream, log_stale_upstream


def _ensure_hdbet_env(log, ctx):
    """Ensure uv virtual environment 'hd-bet' exists with hd-bet installed.

    Creates the environment and installs hd-bet via uv/pip if not already present.
    """
    ensure_uv_venv('hd-bet', packages=['hd-bet'], log=log, ctx=ctx)


def ensure_skull_stripped_t1(sp: SubjectPaths, log, ctx) -> Path:
    """Return the skull-stripped QSIPrep T1w, creating it if missing (SynthStrip preferred, HD-BET fallback)."""
    skull_stripped = sp.processed / 'preprocessing' / f'sub-{sp.subject_id}_desc-preproc_T1w_skull_stripped.nii.gz'
    if skull_stripped.exists():
        log('Skull-stripped anatomical already exists')
        return skull_stripped

    if not sp.structural_preproc:
        raise RuntimeError('Preprocessed T1w not found; run preprocessing first')

    # Write to a temporary sibling and rename on success so an interrupted tool never
    # leaves a truncated skull-stripped T1 that later runs would reuse.
    out_tmp = skull_stripped.with_name(skull_stripped.name.replace('.nii.gz', '.tmp.nii.gz'))

    def _cleanup_tmp():
        for stale in skull_stripped.parent.glob(skull_stripped.name.replace('.nii.gz', '.tmp*')):
            try:
                stale.unlink()
            except OSError:
                pass

    _cleanup_tmp()
    try:
        # Prefer native SynthStrip if available
        if 'FREESURFER_HOME' in os.environ and shutil.which('mri_synthstrip'):
            log('Skull-stripping anatomical via FreeSurfer SynthStrip')
            run_cmd(['mri_synthstrip', '-i', str(sp.structural_preproc), '-o', str(out_tmp), '--no-csf'], log, ctx)

        # Try SynthStrip via Docker (CPU/GPU)
        if not out_tmp.exists() and docker_cli():
            try:
                in_path = Path(sp.structural_preproc).resolve()
                out_path = Path(out_tmp).resolve()
                in_dir, out_dir = in_path.parent, out_path.parent
                in_name, out_name = in_path.name, out_path.name

                # Detect NVIDIA GPU availability (best-effort); fall back to CPU image otherwise
                nvidia_visible = os.environ.get('NVIDIA_VISIBLE_DEVICES')
                use_gpu = bool(shutil.which('nvidia-smi') or (nvidia_visible and nvidia_visible.lower() not in ('', 'none', 'void', 'no', 'false')))
                image = 'freesurfer/synthstrip:1.8-gpu' if use_gpu else 'freesurfer/synthstrip:1.8'

                docker_cmd = [docker_exe(), 'run', '--rm']
                if ctx and 'run_id' in ctx:
                    ss_name = generate_container_name('synthstrip', sp.subject_id, ctx)
                    register_container(ctx['run_id'], ss_name)
                    docker_cmd += ['--name', ss_name]
                if use_gpu:
                    docker_cmd += ['--gpus', 'all']
                docker_cmd += [
                    '-v', f'{in_dir}:/input:ro',
                    '-v', f'{out_dir}:/output'
                ]
                docker_cmd += [
                    image,
                    '-i', f'/input/{in_name}',
                    '-o', f'/output/{out_name}',
                    '--no-csf'
                ]
                log(f'Skull-stripping anatomical via SynthStrip (Docker, image={image})')
                run_cmd(docker_cmd, log, ctx)
            except Exception as e:
                if is_cancelled_error(e):
                    raise
                # Fallback to HD-BET if available
                log(f'[WARN] Docker SynthStrip failed ({e}); falling back to HD-BET')

        # HD-BET fallback
        if not out_tmp.exists():
            log('Skull-stripping anatomical via HD-BET')
            _ensure_hdbet_env(log, ctx)
            hd_bet_env = TOOL_PATHS.installed_environment('hd-bet')
            if hd_bet_env is not None:
                hd_bet_python = hd_bet_env / 'bin' / 'python'
                run_cmd([str(hd_bet_python), '-m', 'hd_bet', '-i', str(sp.structural_preproc), '-o', str(out_tmp)], log, ctx)
            else:
                raise RuntimeError(f'HD-BET Python not found at {TOOL_PATHS.environment_destination("hd-bet") / "bin" / "python"}')
        if out_tmp.exists():
            os.replace(out_tmp, skull_stripped)
    finally:
        _cleanup_tmp()

    return skull_stripped


def _ensure_tractseg_env(log, ctx):
    """Ensure uv virtual environment 'tractseg' exists with TractSeg installed.

    Creates the environment and installs TractSeg via uv/pip if not already present.
    """
    # TractSeg has a deprecated 'sklearn' dependency that requires this env var to install
    ensure_uv_venv(
        'tractseg',
        python_version='3.10',
        packages=['TractSeg', 'torch', 'numpy<2'],
        log=log,
        env_vars={'SKLEARN_ALLOW_DEPRECATED_SKLEARN_PACKAGE_INSTALL': 'True'},
        ctx=ctx,
    )


def _tool_version(pkg):
    try:
        from importlib.metadata import version
        return f'{pkg} {version(pkg)}'
    except Exception:
        return None


def _find_global_tractogram(working_env, framework, log, ctx):
    """Decompress any *ifod2*.tck.gz in working_env and return the first *ifod2*.tck."""
    gz_files = list(working_env.glob('*ifod2*.tck.gz'))
    if gz_files:
        log(f'Decompressing {len(gz_files)} tractogram .tck.gz files')
        for gz in gz_files:
            gunzip_atomic(gz, ctx)
    global_tck = next(iter(working_env.glob('*ifod2*.tck')), None)
    if not global_tck:
        raise RuntimeError(f'Global tractogram not found for {framework} autotracking')
    log(f"Global tractogram: {global_tck.name}")
    return global_tck


def _ensure_mni_to_subject_affine(sp, skull_stripped, cores, log, ctx) -> Path:
    """Return the ITK affine MNI -> subject, registering with ANTs when missing."""
    xform_dir = sp.transformations / 'mni_average_to_qsiprep'
    xform_dir.mkdir(parents=True, exist_ok=True)
    mni_to_qsiprep = xform_dir / 'output0GenericAffine.mat'  # ITK format for BundleSeg
    if mni_to_qsiprep.exists():
        log('MNI->QSIPrep transform already exists')
        return mni_to_qsiprep
    log('Registering MNI template to subject space (ANTs)')
    run_cmd([
        'antsRegistrationSyNQuick.sh', '-d', '3',
        '-f', str(skull_stripped),
        '-m', str(RECON_DIR / 'bundleseg' / 'mni_masked.nii.gz'),
        '-o', str(xform_dir / 'output'), '-t', 'a',
        '-n', str(cores),
    ], log, ctx, critical=True)
    return mni_to_qsiprep


@register_module("autotracking")
def run_autotracking(sp: SubjectPaths, log=None, opts=None, ctx=None):
    """Execute autotracking for a subject.
    set_progress = ctx.get('set_progress') if ctx else None

    Parameters
    ----------
    sp : SubjectPaths
        Subject path helper with resolved directories.
    log : Callable[[str], None]
        Logging callback injected by run orchestrator; prints if None.
    opts : dict | None
        Module options: expects keys 'choice' and optional inputs {'bundles': 'A,B,C'}.
    """
    # ------------------------------------------------------------------
    # Logging setup
    # ------------------------------------------------------------------
    if log is None:
        log = default_logger("autotracking", sp.subject_id)

    set_progress = ctx.get('set_progress') if ctx else None
    # ------------------------------------------------------------------
    # Parse framework selection & optional bundle list
    # ------------------------------------------------------------------
    framework_choice = None
    bundles_input = None
    if isinstance(opts, dict):
        framework_choice = opts.get('choice') or opts.get('framework')
        inputs = opts.get('inputs') or {}
        bundles_input = inputs.get('bundles') if isinstance(inputs, dict) else None

    # Normalize framework name (map numeric & aliases)
    if framework_choice:
        fc_lower = str(framework_choice).lower()
        if fc_lower in ('1', 'bundleseg', 'bundle'):
            framework = 'BundleSeg'; fw_code = '1'
        elif fc_lower in ('2', 'tractseg', 'tract'):
            framework = 'TractSeg'; fw_code = '2'
        elif fc_lower in REMOVED_CHOICES['autotracking']:
            raise RuntimeError(f"Autotracking framework '{framework_choice}' is no longer available")
        else:
            log(f"[WARN] Unknown framework '{framework_choice}', defaulting to BundleSeg")
            framework = 'BundleSeg'; fw_code = '1'
    else:
        framework = 'BundleSeg'; fw_code = '1'

    resolved = resolve_params('autotracking', {**(opts if isinstance(opts, dict) else {}), 'choice': framework},
                              load_module_defaults('autotracking'))
    pv = resolved.values
    if resolved.non_defaults:
        log(f"Non-default autotracking parameters: {json.dumps(resolved.non_defaults, sort_keys=True)}")

    cores = max(1, (os.cpu_count() or 2) - 1)

    # ------------------------------------------------------------------
    # Validate reconstruction outputs exist (required for both frameworks)
    # ------------------------------------------------------------------
    recon_dirs = [p for p in (sp.processed).glob('mrtrix_singleshell_ss3t*') if p.is_dir()]
    if not recon_dirs:
        raise RuntimeError('Autotracking requires reconstruction (mrtrix_singleshell) outputs; none found')
    log(f"Selected autotracking framework: {framework}")
    if set_progress: set_progress(10)

    # ------------------------------------------------------------------
    # FOD file discovery using SubjectPaths property
    # ------------------------------------------------------------------
    fod = sp.fod_file
    if not fod:
        raise RuntimeError('Cannot locate FOD file required for autotracking')
    working_env = fod.parent
    log(f"Working environment: {working_env}")

    # ------------------------------------------------------------------
    # TractSeg framework
    # ------------------------------------------------------------------
    if fw_code == '2':  # TractSeg
        if set_progress: set_progress(20)
        # Derive peak files from FOD if absent
        peaks_temp = working_env / f"sub-{sp.subject_id}_desc-fod_peaks.mif.gz"
        peaks = working_env / f"sub-{sp.subject_id}_desc-fod_peaks.nii.gz"
        tractseg_out = working_env / 'tractseg_output'
        ts_stale = stale_upstream(sp, 'autotracking', tractseg_out) if tractseg_out.exists() else None
        if ts_stale:
            peaks.unlink(missing_ok=True)  # derived from the previous FOD
        if not peaks.exists():
            log('Extracting peaks from FODs (sh2peaks -> mrconvert)')
            run_cmd(['sh2peaks', str(fod), str(peaks_temp)], log, ctx)
            run_cmd(['mrconvert', str(peaks_temp), '-stride', '1,2,3,4', str(peaks)], log, ctx)
            try:
                peaks_temp.unlink()
            except Exception:
                pass
        else:
            log('Peaks file already exists – skipping extraction')

        # Execute TractSeg stages if their outputs are missing

        # Ensure TractSeg venv exists
        _ensure_tractseg_env(log, ctx)

        # Get TractSeg executable from dedicated venv
        tractseg_venv = TOOL_PATHS.installed_environment('tractseg')
        if tractseg_venv is None:
            raise RuntimeError(f'TractSeg executable not found at {TOOL_PATHS.environment_destination("tractseg") / "bin" / "TractSeg"}. Please install TractSeg dependency first.')
        tractseg_exe = tractseg_venv / 'bin' / 'TractSeg'
        tractseg_python = tractseg_venv / 'bin' / 'python'

        if not tractseg_exe.exists():
            raise RuntimeError(f'TractSeg executable not found at {tractseg_exe}. Please install TractSeg dependency first.')

        # Re-run stages when the parameters differ from those that produced the existing outputs
        params_changed = False
        if tractseg_out.exists():
            stored = read_params_hash(tractseg_out)
            if ts_stale:
                params_changed = True
                log_stale_upstream(log, ts_stale)
            elif stored != resolved.hash and not (stored is None and not resolved.non_defaults):
                params_changed = True
                log('TractSeg parameters changed since the last run – re-running')
        ts_flags = []
        if pv['super_resolution']:
            ts_flags.append('--super_resolution')
        if pv['single_orientation']:
            ts_flags.append('--single_orientation')
        if params_changed:
            for stage in ('bundle_segmentations', 'endings_segmentations', 'TOM', 'TOM_trackings'):
                shutil.rmtree(tractseg_out / stage, ignore_errors=True)
            if bundles_input:
                shutil.rmtree(sp.tracts / 'tractseg' / 'TOM_trackings', ignore_errors=True)
        stages = ('bundle_segmentations', 'endings_segmentations', 'TOM')
        if bundles_input or any(not (tractseg_out / s).exists() for s in stages):
            mark_params_incomplete(tractseg_out)  # only when a tool will actually run

        if not (tractseg_out / 'bundle_segmentations').exists():
            if set_progress: set_progress(40)
            log('Running TractSeg bundle segmentation')
            # Set KMP_DUPLICATE_LIB_OK to avoid OpenMP runtime conflicts between PyTorch and NumPy/SciPy
            env = dict(os.environ)
            env['KMP_DUPLICATE_LIB_OK'] = 'TRUE'
            run_cmd([str(tractseg_exe), '-i', str(peaks), '--output_type', 'tract_segmentation', *ts_flags], log, ctx, env=env)
        if not (tractseg_out / 'endings_segmentations').exists():
            if set_progress: set_progress(55)
            log('Running TractSeg endings segmentation')
            env = dict(os.environ)
            env['KMP_DUPLICATE_LIB_OK'] = 'TRUE'
            run_cmd([str(tractseg_exe), '-i', str(peaks), '--output_type', 'endings_segmentation', *ts_flags], log, ctx, env=env)
        if not (tractseg_out / 'TOM').exists():
            if set_progress: set_progress(70)
            log('Running TractSeg tract orientation mapping')
            env = dict(os.environ)
            env['KMP_DUPLICATE_LIB_OK'] = 'TRUE'
            run_cmd([str(tractseg_exe), '-i', str(peaks), '--output_type', 'TOM', *ts_flags], log, ctx, env=env)

        # Optional bundle-specific streamline generation
        if bundles_input:
            if set_progress: set_progress(85)
            log(f"Tracking bundles: {bundles_input}")
            # Ensure bundles_input is a comma-separated string
            if isinstance(bundles_input, (list, tuple)):
                bundles_arg = ','.join(bundles_input)
            else:
                bundles_arg = str(bundles_input)
            # Tracking is installed as a command-line executable, not a module
            tracking_exe = tractseg_venv / 'bin' / 'Tracking'
            tracking_fmt = ['--tracking_format', pv['tracking_format']] if pv['tracking_format'] != 'tck' else []
            # Set KMP_DUPLICATE_LIB_OK to avoid OpenMP runtime conflicts
            env = dict(os.environ)
            env['KMP_DUPLICATE_LIB_OK'] = 'TRUE'
            if tracking_exe.exists():
                run_cmd([str(tracking_exe), '-i', str(peaks), '--nr_fibers', str(pv['nr_fibers']), '--bundles', bundles_arg, *tracking_fmt], log, ctx, env=env)
            else:
                # Fallback to python -m if executable doesn't exist
                run_cmd([str(tractseg_python), '-m', 'Tracking', '-i', str(peaks), '--nr_fibers', str(pv['nr_fibers']), '--bundles', bundles_arg, *tracking_fmt], log, ctx, env=env)
            tract_dir = sp.tracts / 'tractseg'
            tract_dir.mkdir(parents=True, exist_ok=True)
            tom_trackings = tractseg_out / 'TOM_trackings'
            if tom_trackings.exists():
                dest = tract_dir / 'TOM_trackings'
                shutil.copytree(tom_trackings, dest, dirs_exist_ok=True)
        write_params_sidecar(tractseg_out, 'autotracking', resolved, 'tractseg', _tool_version('TractSeg'),
                             inputs=upstream_stamps(sp, 'autotracking'))
        if set_progress: set_progress(95)
        log('TractSeg autotracking complete')

    # ------------------------------------------------------------------
    # BundleSeg framework
    # ------------------------------------------------------------------
    else:
        if set_progress: set_progress(20)
        global_tck = _find_global_tractogram(working_env, 'BundleSeg', log, ctx)

        # Skip when the previous run's bundles match the current parameters and upstream inputs
        bundleseg_dir = sp.processed / 'bundleseg'
        bs_stored = read_params_hash(bundleseg_dir)
        bs_stale = stale_upstream(sp, 'autotracking', bundleseg_dir)
        if next(bundleseg_dir.glob('*.tck'), None) is not None:
            if bs_stale:
                log_stale_upstream(log, bs_stale)
            elif bs_stored == resolved.hash or (bs_stored is None and not resolved.non_defaults):
                log('BundleSeg bundles already present for these parameters – skipping')
                if set_progress: set_progress(100)
                return
            else:
                log('BundleSeg parameters changed since the last run – re-running')
            # Bundles absent from the new run must not linger from the old one
            for old in bundleseg_dir.glob('*.tck'):
                old.unlink(missing_ok=True)

        # Skull stripping (SynthStrip preferred, fallback HD-BET)
        if set_progress: set_progress(30)
        skull_stripped = ensure_skull_stripped_t1(sp, log, ctx)

        # MNI -> subject registration (affine) if needed
        if set_progress: set_progress(50)
        mni_to_qsiprep = _ensure_mni_to_subject_affine(sp, skull_stripped, cores, log, ctx)

        # BundleSeg bundle segmentation
        if set_progress: set_progress(65)
        bsreport_dir = sp.processed / 'bsreport'
        bundleseg_dir.mkdir(parents=True, exist_ok=True)
        bsreport_dir.mkdir(parents=True, exist_ok=True)

        # Check for scilpy in dedicated venv first
        scilpy_env = TOOL_PATHS.installed_environment('scilpy')
        scilpy_python = scilpy_env / 'bin' / 'python' if scilpy_env else None

        bs_extra = []
        if pv['exploration_mode']:
            bs_extra.append('--exploration_mode')
        elif pv['modify_distance_thr'] != 0:
            bs_extra += ['--modify_distance_thr', str(float(pv['modify_distance_thr']))]
        mark_params_incomplete(bundleseg_dir)

        if scilpy_python and scilpy_python.exists():
            # Use scilpy from dedicated venv
            log(f'Using scilpy from dedicated venv: {scilpy_python}')
            run_cmd([
                str(scilpy_python), '-m', 'scilpy.cli.scil_tractogram_segment_with_bundleseg',
                str(global_tck),
                str(RECON_DIR / 'bundleseg' / 'config' / 'config.json'),
                str(RECON_DIR / 'bundleseg' / 'atlas'),
                str(mni_to_qsiprep),
                '--out_dir', str(bundleseg_dir),
                '--inverse',
                '--reference', str(sp.structural_preproc),
                '-v', 'DEBUG',
                '--seed', str(pv['seed']),
                '--minimal_vote_ratio', str(float(pv['minimal_vote_ratio'])),
                *bs_extra,
                '--processes', str(cores),
                '-f'
            ], log, ctx)
        else:
            # Fall back to system PATH
            run_cmd([
                'scil_tractogram_segment_with_bundleseg',
                str(global_tck),
                str(RECON_DIR / 'bundleseg' / 'config' / 'config.json'),
                str(RECON_DIR / 'bundleseg' / 'atlas'),
                str(mni_to_qsiprep),
                '--out_dir', str(bundleseg_dir),
                '--inverse',
                '--reference', str(sp.structural_preproc),
                '-v', 'DEBUG',
                '--seed', str(pv['seed']),
                '--minimal_vote_ratio', str(float(pv['minimal_vote_ratio'])),
                *bs_extra,
                '--processes', str(cores),
                '-f'
            ], log, ctx)

        write_params_sidecar(bundleseg_dir, 'autotracking', resolved, 'bundleseg', 'scilpy 2.3.0',
                             inputs=upstream_stamps(sp, 'autotracking'))

        # Visualization mosaic of resulting bundles (optional if bundles produced)
        if set_progress: set_progress(85)
        tract_list = [str(p) for p in bundleseg_dir.glob('*.tck')]
        if tract_list:
            if scilpy_python and scilpy_python.exists():
                # Use scilpy from dedicated venv
                run_cmd([
                    str(scilpy_python), '-m', 'scilpy.cli.scil_viz_bundle_screenshot_mosaic',
                    str(sp.structural_preproc),
                    *tract_list,
                    str(bsreport_dir / 'mosaic.png'),
                    '--reference', str(sp.structural_preproc)
                ], log, ctx)
            else:
                # Fall back to system PATH
                run_cmd([
                    'scil_viz_bundle_screenshot_mosaic',
                    str(sp.structural_preproc),
                    *tract_list,
                    str(bsreport_dir / 'mosaic.png'),
                    '--reference', str(sp.structural_preproc)
                ], log, ctx)

        # Copy outputs into tracts hierarchy for downstream usage / UI
        tr_dir = sp.tracts / 'bundleseg'
        tr_dir.mkdir(parents=True, exist_ok=True)
        for item in [bundleseg_dir, bsreport_dir]:
            dest = tr_dir / item.name
            if dest.exists():
                shutil.rmtree(dest, ignore_errors=True)
            shutil.copytree(item, dest)
        if set_progress: set_progress(95)
        log('BundleSeg autotracking complete')

    # ------------------------------------------------------------------
    # Final status
    # ------------------------------------------------------------------
    if set_progress: set_progress(100)
    log('Autotracking finished')
