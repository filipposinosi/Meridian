import json
import os
import shutil
import subprocess
from pathlib import Path
from .registry import register_module
from ..core import SubjectPaths, RECON_DIR, CONFIG_DIR, register_container, detect_gpu, get_safe_thread_count, generate_container_name, resolve_freesurfer_license
from .params import resolve_params, load_module_defaults, write_params_sidecar, read_params_hash, mark_params_incomplete, get_param_specs, upstream_stamps, stale_upstream, log_stale_upstream
from .params.reconstruction import NOACT, ACT, DSI
from ..services.dependency_install import docker_exe
from .exec_utils import run_cmd, default_logger, is_cancelled_error

QSIRECON_IMAGE = 'pennlinc/qsirecon:1.0.1'


def _spec_overrides(choice, v):
    """Per-node recon-spec overrides ({node_name: {key: value}}) for non-default YAML-mapped params.

    Only keys whose value differs from the spec default are emitted, so the base YAML is
    reproduced exactly when nothing changed. Nullable params set to None stay absent.
    """
    defaults = {s.name: s.default for s in get_param_specs('reconstruction')}
    def ch(name):
        return v[name] != defaults[name]

    out = {}

    def put(path, name, cast):
        if name in v and v[name] is not None and ch(name):
            d = out
            for part in path[:-1]:
                d = d.setdefault(part, {})
            d[path[-1]] = cast(v[name])

    if choice in (NOACT, ACT):
        t = ('track_ifod2', 'tckgen')
        for key, name, cast in (
            ('select', 'streamline_count', int), ('min_length', 'min_length', int),
            ('max_length', 'max_length', int), ('power', 'power', float),
            ('step_size', 'step', float), ('angle', 'angle', float), ('cutoff', 'cutoff', float),
        ):
            put((*t, key), name, cast)
        if choice == ACT:
            for key in ('backtrack', 'crop_at_gmwmi'):
                put((*t, key), key, bool)
    elif choice == DSI:
        for key, name, cast in (
            ('fiber_count', 'fiber_count', int), ('turning_angle', 'turning_angle', float),
            ('step_size', 'step_size', float), ('min_length', 'min_length', int),
            ('max_length', 'max_length', int), ('smoothing', 'smoothing', float),
            ('fa_threshold', 'fa_threshold', float),
        ):
            put(('tractography', key), name, cast)
        put(('dsistudio_gqi', 'ratio_of_mean_diffusion_distance'), 'gqi_diffusion_ratio', float)
    return out


def _write_recon_spec(base_yaml: Path, overrides, dest: Path) -> Path:
    """Copy the base recon-spec with overrides merged into the named nodes' parameters."""
    import yaml
    spec = yaml.safe_load(base_yaml.read_text())
    nodes = {n.get('name'): n for n in spec.get('nodes', [])}
    for node_name, params in overrides.items():
        node = nodes.get(node_name)
        if node is None:
            raise RuntimeError(f"Recon spec {base_yaml.name} has no node '{node_name}' to override")
        target = node.setdefault('parameters', {})
        for key, val in params.items():
            if isinstance(val, dict):
                target.setdefault(key, {}).update(val)
            else:
                target[key] = val
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_text(yaml.safe_dump(spec, sort_keys=False))
    return dest

def valid_algorithm_names() -> list[str]:
    """Stems of the bundled recon-spec YAMLs: the only values ``choice``/``algorithm`` may take."""
    return sorted(p.stem for p in (RECON_DIR / 'algorithms').glob('*.yaml'))


def check_algorithm_name(name: str) -> str:
    """Return ``name`` if it is a bundled algorithm, else raise ValueError (-> HTTP 422 at /run)."""
    if not isinstance(name, str) or name not in valid_algorithm_names():
        raise ValueError(f"reconstruction: unknown algorithm {str(name)[:80]!r}")
    return name


@register_module("reconstruction")
def run_reconstruction(sp: SubjectPaths, log=None, opts=None, ctx=None):
    if log is None:
        log = default_logger("reconstruction", sp.subject_id)
    set_progress = ctx.get('set_progress') if ctx else None
    # Ensure ctx is at least a dict to avoid NameError in helper calls
    if ctx is None:
        ctx = {}
    # Determine algorithm: prefer provided option
    algo_choice = None
    if isinstance(opts, dict):
        algo_choice = opts.get('choice') or opts.get('algorithm')
    if algo_choice and algo_choice not in valid_algorithm_names():
        raise RuntimeError(f"Algorithm configuration not found: {str(algo_choice)[:80]}")
    algo_name = algo_choice or _detect_algorithm_yaml(sp)
    algo_yaml = RECON_DIR / 'algorithms' / f'{algo_name}.yaml'
    if not algo_yaml.exists():
        raise RuntimeError(f"Algorithm configuration not found: {algo_yaml}")
    recon_folder = sp.processed / algo_name
    recon_folder.mkdir(parents=True, exist_ok=True)
    # Skip if already has expected outputs (streamlines or dwimap) to avoid re-run
    resolved = resolve_params('reconstruction', {**(opts if isinstance(opts, dict) else {}), 'choice': algo_name},
                              load_module_defaults('reconstruction'))
    if _already_completed(recon_folder):
        stored = read_params_hash(recon_folder)
        stale = stale_upstream(sp, 'reconstruction', recon_folder)
        if stale:
            log_stale_upstream(log, stale)
        elif stored == resolved.hash or (stored is None and not resolved.non_defaults):
            log(f"Reconstruction already present for {algo_name} – skipping")
            return
        else:
            log("Reconstruction parameters changed since the last run – re-running")
        # parcellations derived from the previous run sit on the old grid
        (sp.segmentations / 'cortical' / '.corticalSegmentations').unlink(missing_ok=True)
    if resolved.non_defaults:
        log(f"Non-default QSIRecon parameters: {json.dumps(resolved.non_defaults, sort_keys=True)}")
    v = resolved.values

    preproc_dir = sp.processed / 'preprocessing'
    if not preproc_dir.exists():
        raise RuntimeError("Preprocessing outputs not found; run preprocessing first")

    has_gpu, gpu_args = detect_gpu()
    if has_gpu:
        log('NVIDIA GPU detected, enabling GPU acceleration')
    else:
        log('No NVIDIA GPU detected, using CPU only')

    tmp_dir = sp.tmp
    tmp_dir.mkdir(parents=True, exist_ok=True)
    if set_progress: set_progress(10)

    # Build docker command (qsirecon) with FreeSurfer mounts if available
    fs_folder = sp.freesurfer
    fs_license = resolve_freesurfer_license()
    container_name = generate_container_name("recon", sp.subject_id, ctx)
    overrides = _spec_overrides(algo_name, v)
    spec_yaml = algo_yaml
    if overrides:
        spec_yaml = _write_recon_spec(algo_yaml, overrides, tmp_dir / 'recon-spec.yaml')
        log(f"Using customised recon-spec: {json.dumps(overrides, sort_keys=True)}")
    cmd = [
        docker_exe(),'run','--name', container_name, *gpu_args,
        '-v', f'{preproc_dir}:/input:ro',
        '-v', f'{spec_yaml}:/recon.yaml:ro',
        '-v', f'{recon_folder}:/output',
        '-v', f'{tmp_dir}:/scratch',
    ]
    if fs_folder.exists():
        cmd += ['-v', f'{fs_folder}:/freesurfer:ro']
    if fs_license is not None:
        cmd += ['-v', f'{fs_license}:/opt/freesurfer/license.txt:ro']
    cmd += [
        '--rm',QSIRECON_IMAGE,'/input','/output','participant',
        '--recon-spec','/recon.yaml','--output-resolution',str(float(v['output_resolution'])),'--verbose'
    ]
    if fs_folder.exists():
        cmd += ['--fs-subjects-dir','/freesurfer']
    cores = get_safe_thread_count()
    cmd += ['--atlases', *v['atlases']]
    cmd += ['--skip-odf-reports']
    cmd += ['--nthreads', str(cores), '--omp-nthreads', str(cores), '-w','/scratch']

    if ctx and 'run_id' in ctx:
        register_container(ctx['run_id'], container_name)
    if set_progress: set_progress(40)
    mark_params_incomplete(recon_folder)
    run_cmd(cmd, log, ctx, cancel_message='[INFO] Cancellation detected – terminating reconstruction docker process')
    write_params_sidecar(recon_folder, 'reconstruction', resolved, 'qsirecon', QSIRECON_IMAGE,
                         inputs=upstream_stamps(sp, 'reconstruction'))

    # Attempt to locate DWI folder under derivatives to set up downstream usage
    deriv = recon_folder / 'derivatives'
    dwi_paths = list(deriv.rglob('dwi')) if deriv.exists() else []
    if dwi_paths:
        log(f"DWI derivatives folder: {dwi_paths[0]}")
    else:
        log('[WARN] DWI folder not found in reconstruction outputs')

    if set_progress: set_progress(70)
    # Transform / parcellation logic
    _process_freesurfer_parcellations(sp, recon_folder, algo_name, log, ctx)

    # Diffusion metrics (full implementation for mrtrix_singleshell algorithms)
    if 'mrtrix_singleshell' in algo_name:
        if set_progress: set_progress(90)
        _calculate_tensor_metrics(sp, recon_folder, log, ctx)

    # Cleanup tmp
    try:
        shutil.rmtree(tmp_dir, ignore_errors=True)
    except Exception as e:
        log(f"[WARN] Could not remove tmp dir: {e}")
    if set_progress: set_progress(100)
    log('Reconstruction completed successfully')


def _already_completed(recon_folder: Path) -> bool:
    # presence of key outputs signals completion (heuristics)
    if list(recon_folder.rglob('ifod2_streamlines.tck')) or list(recon_folder.rglob('ifod2_streamlines.tck.gz')):
        return True
    if list(recon_folder.rglob('dwimap.fib.gz')):
        return True
    return False


def _detect_algorithm_yaml(sp: SubjectPaths) -> str:
    # Simple heuristic: prefer ACT variant if freesurfer aparc+aseg exists
    if ((sp.freesurfer / f'sub-{sp.subject_id}' / 'mri' / 'aparc+aseg.mgz').exists()
            or (sp.freesurfer / 'aparc+aseg.mgz').exists()):
        act_name = 'mrtrix_singleshell_ss3t_ACT-hsvs'
        if (RECON_DIR / 'algorithms' / f'{act_name}.yaml').exists():
            return act_name
    noact_name = 'mrtrix_singleshell_ss3t_noACT'
    if (RECON_DIR / 'algorithms' / f'{noact_name}.yaml').exists():
        return noact_name
    # fallback first yaml
    yamls = sorted((RECON_DIR / 'algorithms').glob('*.yaml'))
    if not yamls:
        raise RuntimeError('No reconstruction algorithm yaml found')
    return yamls[0].stem

def _calculate_tensor_metrics(sp: SubjectPaths, recon_folder: Path, log, ctx=None):
    dwi = sp.preproc_dwi
    if not dwi or not dwi.exists():
        log('[WARN] Cannot find preprocessed DWI file – skipping diffusion metrics')
        return
    grad = sp.dwi_gradient(dwi)
    dwi_deriv_dir = recon_folder / 'derivatives' / 'dwi'
    dwi_deriv_dir.mkdir(parents=True, exist_ok=True)
    tensor_path = dwi_deriv_dir / f'sub-{sp.subject_id}_desc-tensor_scalar.mif.gz'
    if grad and grad.exists():
        try:
            run_cmd(['dwi2tensor','-grad', str(grad), str(dwi), str(tensor_path), '-force'], log, ctx)
            log('Tensor calculated')
        except Exception as e:
            if is_cancelled_error(e):
                raise
            log(f'[WARN] Tensor computation failed: {e}')
            grad = None  # prevent downstream tensor2metric attempts
    else:
        log('[WARN] Gradient file not found – skipping tensor calculation')

    # Inliers mask (optional)
    inlier_mask = None
    for p in sp.main_folder.rglob('*inliermask*.gz'):
        inlier_mask = p
        break

    if tensor_path.exists():
        for metric in ['fa', 'ad', 'rd', 'adc']:
            out_metric = dwi_deriv_dir / f'scalar_{metric}.nii.gz'
            cmd = ['tensor2metric', str(tensor_path), f'-{metric}', str(out_metric), '-force']
            if inlier_mask:
                cmd.insert(1, '-mask')
                cmd.insert(2, str(inlier_mask))
            try:
                run_cmd(cmd, log, ctx)
                log(f'{metric} calculated')
            except Exception as e:
                if is_cancelled_error(e):
                    raise
                log(f'[WARN] Failed {metric}: {e}')
    else:
        log('[WARN] Tensor file not present – skipping tensor-based metrics')

    # FOD -> DEC map
    fod = None
    fod_patterns = ['*ss3t_param-fod_label-WM_dwimap*.gz', '*wmFODmtnormed_ss3tcsd*.gz']
    for pattern in fod_patterns:
        found = list(sp.main_folder.rglob(pattern))
        if found:
            fod = found[0]
            break
    # Prefer skull-stripped T1 for DEC contrast (cleaner background, no skull signal)
    # Fall back to the main structural_preproc if skull-stripped not yet available
    # (e.g., when reconstruction runs before autotracking).
    skull_stripped = sp.processed / 'preprocessing' / f'sub-{sp.subject_id}_desc-preproc_T1w_skull_stripped.nii.gz'
    structural_for_dec = None
    if skull_stripped.exists():
        structural_for_dec = skull_stripped
        log(f'Using skull-stripped T1 for DEC: {structural_for_dec.name}')
    else:
        structural_for_dec = sp.structural_preproc
        if structural_for_dec and structural_for_dec.exists():
            log(f'Skull-stripped not found, using main structural for DEC: {structural_for_dec.name}')
        else:
            structural_for_dec = None

    if fod and structural_for_dec and structural_for_dec.exists():
        dec_out = dwi_deriv_dir / 'scalar_dec.nii.gz'
        try:
            run_cmd(['fod2dec', str(fod), '-contrast', str(structural_for_dec), str(dec_out), '-force'], log, ctx)
            # Ensure NiiVue can auto-detect the DEC as RGB: set intent_code to
            # NIFTI_INTENT_VECTOR (1007) so the frontend's NVImage loader
            # triggers float32V1asRGBA conversion. This is also the standard
            # for MRtrix DEC maps; mrview ignores it but NiiVue requires it.
            try:
                import nibabel as nib
                img = nib.load(str(dec_out))
                # vector intent: 3D vector field (direction) – NiiVue's
                # nvimage/index.ts:252 checks for 1007/2003 + nFrame4D===3 + FLOAT32
                img.header.set_intent('vector', (), '')
                # also ensure datatype remains FLOAT32 (16) – fod2dec already does
                nib.save(img, str(dec_out))
                log('DEC intent_code set to VECTOR (1007) for NiiVue RGB detection')
            except Exception as ie:
                log(f'[WARN] DEC intent patch failed ({ie}) – frontend will still handle via filename fallback')
            log('Direction-encoded color map calculated')
        except Exception as e:
            if is_cancelled_error(e):
                raise
            log(f'[WARN] DEC map calculation failed: {e}')
    else:
        log('[WARN] Skipping DEC map (missing fod or structural)')


def _process_freesurfer_parcellations(sp: SubjectPaths, recon_folder: Path, algo_name: str, log, ctx=None):
    # Extract and copy transform
    fs_transform = None
    for p in sp.main_folder.rglob('transform0GenericAffine.txt'):
        if 'convert_ants_to_mrtrix_transform' in str(p):
            fs_transform = p
            break
    if fs_transform:
        target_dir = sp.transformations / 'fs_to_qsiprep'
        target_dir.mkdir(parents=True, exist_ok=True)
        dest = target_dir / 'transform0GenericAffine.txt'
        try:
            shutil.copy(fs_transform, dest)
            log('FreeSurfer-to-QSIPrep transform saved')
        except Exception as e:
            log(f'[WARN] Could not copy transform: {e}')

    # Perform parcellation conversion if segmentation outputs not already created
    cortical_seg_dir = sp.segmentations / 'cortical'
    wm_seg_dir = sp.segmentations / 'whitematter'
    cortical_seg_dir.mkdir(parents=True, exist_ok=True)
    wm_seg_dir.mkdir(parents=True, exist_ok=True)
    cortical_sentinel = cortical_seg_dir / '.corticalSegmentations'
    if cortical_sentinel.exists():
        log('Cortical segmentations already present – skipping parcellation conversion')
        return

    fs_aparc = sp.freesurfer / f'sub-{sp.subject_id}' / 'mri' / 'aparc.DKTatlas+aseg.mgz'
    fs_wm    = sp.freesurfer / f'sub-{sp.subject_id}' / 'mri' / 'wmparc.mgz'
    transform_file = sp.transformations / 'fs_to_qsiprep' / 'transform0GenericAffine.txt'
    if not (fs_aparc.exists() and fs_wm.exists()):
        log('[WARN] FreeSurfer parcellations not found – skipping conversion')
        return
    if not transform_file.exists():
        log('[WARN] Transform file missing – attempting conversion without linear transform')

    # Apply transform to bring parcellations into preprocessing space
    cortical_prepspace = cortical_seg_dir / 'aparc.DKTatlas+aseg.prepspace.nii.gz'
    wm_prepspace = wm_seg_dir / 'wmparc.prepspace.nii.gz'
    try:
        if transform_file.exists():
            run_cmd(['mrtransform','-strides','-1,-2,3','-linear', str(transform_file), str(fs_aparc), str(cortical_prepspace), '-force'], log, ctx)
            run_cmd(['mrtransform','-strides','-1,-2,3','-linear', str(transform_file), str(fs_wm), str(wm_prepspace), '-force'], log, ctx)
        else:
            run_cmd(['mrconvert', str(fs_aparc), str(cortical_prepspace), '-force'], log, ctx)
            run_cmd(['mrconvert', str(fs_wm), str(wm_prepspace), '-force'], log, ctx)
    except Exception as e:
        if is_cancelled_error(e):
            raise
        log(f'[WARN] Failed mrtransform: {e}')
        return

    if not (cortical_prepspace.exists() and wm_prepspace.exists()):
        log('[WARN] Converted parcellations missing – aborting ROI extraction')
        return

    # labelconvert for cortical
    cortical_mrtrix = cortical_seg_dir / 'aparc.DKTatlas+aseg.prepspace.mrtrix.nii.gz'
    cortical_ok = True  # sentinel is only written when every cortical step succeeded
    fs_color_lut = CONFIG_DIR / 'FreeSurferColorLUT.txt'
    fs_default = CONFIG_DIR / 'fs_default.txt'
    if fs_color_lut.exists() and fs_default.exists():
        try:
            run_cmd(['labelconvert', str(cortical_prepspace), str(fs_color_lut), str(fs_default), str(cortical_mrtrix), '-force'], log, ctx)
        except Exception as e:
            if is_cancelled_error(e):
                raise
            cortical_ok = False
            log(f'[WARN] labelconvert failed: {e}')
    else:
        log('[WARN] LUT files missing – skipping labelconvert and ROI extraction')
        return

    # Extract cortical ROIs (IDs 0..100) from fs_default.txt
    try:
        if not cortical_ok:
            raise RuntimeError('labelconvert did not produce the cortical label image')
        with open(fs_default, 'r') as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith('#'):
                    continue
                parts = line.split()
                if not parts:
                    continue
                try:
                    roi_id = int(parts[0])
                except ValueError:
                    continue
                if 0 <= roi_id <= 100:
                    # Use last token as name (bash used array[2]) if available
                    name = parts[2] if len(parts) > 2 else parts[-1]
                    out_roi = cortical_seg_dir / f'{name}.nii.gz'
                    try:
                        run_cmd(['mrcalc', str(cortical_mrtrix), str(roi_id), '-eq', str(out_roi), '-force'], log, ctx)
                    except Exception as e:
                        if is_cancelled_error(e):
                            raise
                        cortical_ok = False
                        log(f'[WARN] Failed cortical ROI {name}: {e}')
        if cortical_ok:
            cortical_sentinel.touch(exist_ok=True)
        else:
            log('[WARN] Cortical ROI set incomplete – will be re-extracted on the next run')
    except Exception as e:
        if is_cancelled_error(e):
            raise
        log(f'[WARN] Cortical ROI extraction failed: {e}')

    # White matter ROIs (IDs 3000..4050) from FreeSurferColorLUT.txt
    try:
        with open(fs_color_lut, 'r') as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith('#'):
                    continue
                parts = line.split()
                if not parts:
                    continue
                try:
                    roi_id = int(parts[0])
                except ValueError:
                    continue
                if 3000 <= roi_id <= 4050:
                    name = parts[1] if len(parts) > 1 else f'wm_{roi_id}'
                    out_roi = wm_seg_dir / f'{name}.nii.gz'
                    try:
                        run_cmd(['mrcalc', str(wm_prepspace), str(roi_id), '-eq', str(out_roi), '-force'], log, ctx)
                    except Exception as e:
                        if is_cancelled_error(e):
                            raise
                        log(f'[WARN] Failed WM ROI {name}: {e}')
    except Exception as e:
        if is_cancelled_error(e):
            raise
        log(f'[WARN] WM ROI extraction failed: {e}')
    log('Parcellations converted and ROIs extracted')
