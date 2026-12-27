import json
import math
import shutil
import re
from contextlib import contextmanager
from pathlib import Path
from tempfile import TemporaryDirectory
from .registry import register_module
from ..services.dependency_install import docker_cli, docker_exe
from ..core import SubjectPaths, CONFIG_DIR, register_container, detect_gpu, get_safe_thread_count, generate_container_name, resolve_freesurfer_license
from .params import resolve_params, load_module_defaults, write_params_sidecar, read_params_hash, mark_params_incomplete, get_param_specs
from .exec_utils import run_cmd, default_logger

QSIPREP_IMAGE = 'pennlinc/qsiprep:26.2.0'


def _qsiprep_param_args(v):
    """Extra QSIPrep flags for non-default params (argv list, never a shell string)."""
    args = []
    for spec in get_param_specs('preprocessing'):
        if not spec.cli or v[spec.name] == spec.default:
            continue
        if spec.type == 'boolean':
            args.append(spec.cli)
        else:
            args += [spec.cli, str(v[spec.name])]
    return args


def _eddy_overrides(v):
    """Eddy-config keys that differ from the base config (empty when all default)."""
    out = {}
    if v['eddy_repol'] is not True:
        out['repol'] = bool(v['eddy_repol'])
    if v['eddy_mporder']:
        out['mporder'] = int(v['eddy_mporder'])
    return out


@contextmanager
def _bids_mounts(sp: SubjectPaths):
    """Expose raw data only, keeping the historical PyBIDS output label."""
    if re.fullmatch(r'[A-Za-z0-9]+', sp.subject_id):
        mounts = ['-v', f'{sp.main_folder}:/data:ro']
        for name in ('processed', 'derivatives'):
            if (sp.main_folder / name).is_dir():
                mounts += ['--tmpfs', f'/data/{name}:ro']
        yield mounts
        return

    # PyBIDS in QSIPrep keeps only the leading alphanumeric chunk of a subject
    # label: sub-mumford_pre and sub-subj-001 parse as mumford / subj, so the
    # anat directory is not recognized. Any non-alphanumeric id therefore gets
    # normalized paths and fieldmap links on a temporary copy.
    original = sp.native_folder.name
    label = re.split(r'[^A-Za-z0-9]', sp.subject_id)[0] or 'subject'
    normalized = f'sub-{label}'
    with TemporaryDirectory(prefix='.qsiprep-bids-', dir=sp.processed) as tmp:
        root = Path(tmp)
        files = [p for p in sp.main_folder.glob('*.json') if p.is_file()]
        files.extend(p for p in sp.native_folder.rglob('*') if p.is_file())
        for source in files:
            relative = source.relative_to(sp.main_folder)
            target = root.joinpath(*(part.replace(original, normalized) for part in relative.parts))
            target.parent.mkdir(parents=True, exist_ok=True)
            if target.exists():
                raise ValueError(f'BIDS filename collision after normalization: {relative}')
            if source.suffix in {'.json', '.tsv'}:
                target.write_text(source.read_text().replace(original, normalized))
            else:
                shutil.copyfile(source, target)
        yield ['-v', f'{root}:/data:ro']


def _fieldmapless_sdc_args(sp: SubjectPaths, values, log):
    if not values['fieldmapless_sdc'] or values['anat_modality'] != 'T1w':
        return []
    if not any(path.is_file() for path in sp.native_anat.glob('*_T1w.nii*')
               if path.name.endswith(('.nii', '.nii.gz'))):
        log('[WARN] Fieldmapless distortion correction skipped: no native BIDS T1w found')
        return []

    # QSIPrep enables this fallback for the whole invocation and errors if any
    # unmatched series lacks the required metadata. Check every imported DWI.
    dwis = sorted(path for path in sp.native_dwi.glob('*_dwi.nii*')
                  if path.is_file() and path.name.endswith(('.nii', '.nii.gz')))
    if not dwis:
        return []
    for dwi in dwis:
        sidecar = dwi.with_name(dwi.name.removesuffix('.gz').removesuffix('.nii') + '.json')
        try:
            metadata = json.loads(sidecar.read_text())
        except (ValueError, OSError):
            metadata = {}
        if not isinstance(metadata, dict):
            metadata = {}
        direction = metadata.get('PhaseEncodingDirection')
        readout = metadata.get('TotalReadoutTime')
        if (direction not in ('i', 'i-', 'j', 'j-', 'k', 'k-')
                or type(readout) not in (float, int) or not 0 < readout < math.inf):
            log(f'[WARN] Fieldmapless distortion correction skipped: {dwi.name} needs valid '
                'PhaseEncodingDirection and TotalReadoutTime metadata')
            return []
    return ['--sdc-anat-reference', 'synb0', '--sdc-fieldmapless-method', 'topup']


def _invalidate_grid_caches(sp: SubjectPaths, preproc_out, log):
    """Remove caches derived from the previous preprocessed grid (they are rebuilt when missing)."""
    stale = list(preproc_out.glob('sub-*_desc-preproc_T1w_skull_stripped*'))
    stale += [preproc_out / 'anat' / f'sub-{sp.subject_id}_desc-parcellations.nii.gz']
    if sp.transformations.is_dir():
        stale += [d for d in sp.transformations.iterdir()
                  if d.is_dir() and (d.name.endswith('_to_qsiprep') or d.name == 'qsiprep_to_fs')]
    removed = 0
    for path in stale:
        try:
            if path.is_dir():
                shutil.rmtree(path)
            elif path.exists():
                path.unlink()
            else:
                continue
            removed += 1
        except OSError as e:
            log(f'[WARN] Could not remove stale {path.name}: {e}')
    if removed:
        log(f'Removed {removed} cached file(s) derived from the previous preprocessed grid')


@register_module("preprocessing")
def run_preprocessing(sp: SubjectPaths, log=None, opts=None, ctx=None):
    if log is None:
        log = default_logger("preprocessing", sp.subject_id)
    set_progress = ctx.get('set_progress') if ctx else None
    # Detect existing outputs
    preproc_out = sp.processed / 'preprocessing'
    defaults = load_module_defaults('preprocessing')
    # Reject saved choices before resolve_params substitutes the factory default.
    overrides = (opts or {}).get('params') or {}
    if overrides.get('denoise_method', defaults.get('denoise_method')) == 'patch2self':
        raise ValueError(
            'Patch2Self can corrupt DWI volumes in QSIPrep 26.2.0. Choose dwidenoise or none. '
            'See https://github.com/PennLINC/qsiprep/issues/1213'
        )
    resolved = resolve_params('preprocessing', opts, defaults)
    modality = resolved.values['anat_modality']
    existing = sp.preproc_image('dwi' if modality == 'none' else modality)
    rerun = False
    if existing:
        stored = read_params_hash(preproc_out)
        if stored == resolved.hash or (stored is None and not resolved.non_defaults):
            log("Preprocessing already completed – skipping")
            return
        rerun = True
        log("Preprocessing parameters changed since the last run – re-running")
    if resolved.non_defaults:
        log(f"Non-default QSIPrep parameters: {json.dumps(resolved.non_defaults, sort_keys=True)}")
    if not any(sp.native_dwi.glob('*.nii*')):
        raise RuntimeError(f"No raw DWI found in {sp.native_dwi}")
    if rerun:
        _invalidate_grid_caches(sp, preproc_out, log)
    processed_dir = sp.processed
    # preproc_out defined above
    scratch_dir = processed_dir / 'tmp'
    preproc_out.mkdir(parents=True, exist_ok=True)
    scratch_dir.mkdir(parents=True, exist_ok=True)
    processed_dir.mkdir(parents=True, exist_ok=True)

    log("Starting preprocessing")
    if set_progress: set_progress(10)
    has_gpu, gpu_args = detect_gpu()
    if has_gpu:
        log('NVIDIA GPU detected; enabling GPU for QSIPrep')
    else:
        log('No GPU detected; running QSIPrep on CPU')

    values = resolved.values
    hmc_method = values['hmc_model']
    resolution = str(values['output_resolution']).removesuffix('.0').replace('.', 'p')
    output_spaces = [f'acpc:res-{resolution}mm']
    if not values['skip_anat_normalization'] and values['anat_modality'] != 'none':
        output_spaces.append('MNI152NLin2009cAsym')
    cores = get_safe_thread_count()
    cap = values['threads_cap']
    if cap:
        cores = min(cores, int(cap))
    config_mounts = []
    fs_license = resolve_freesurfer_license()
    if fs_license is not None:  # optional: mounted for FreeSurfer-based steps, never required
        config_mounts += ['-v', f'{fs_license}:/opt/freesurfer/license.txt:ro']
    hmc_args = ['--hmc-method', hmc_method]
    if hmc_method == 'eddy':
        eddy_cfg = CONFIG_DIR / 'eddy-config.json'
        overrides = _eddy_overrides(values)
        if overrides:
            cfg = json.loads(eddy_cfg.read_text())
            cfg.update(overrides)
            eddy_cfg = scratch_dir / 'eddy-config.json'
            eddy_cfg.write_text(json.dumps(cfg, indent=2))
        config_mounts += ['-v', f'{eddy_cfg}:/eddy-config.json:ro']
        hmc_args += ['--eddy-config', '/eddy-config.json']
    if has_gpu:
        gpu_tasks = {
            'eddy': ['eddy'],
            'tortoise': ['diffprep', 'drbuddi'],
        }
        hmc_args += ['--gpu', *gpu_tasks[hmc_method]]
    if values['b1_biascorrect_stage'] == 'legacy':
        log('[WARN] QSIPrep 26.2.0 uses final N4 correction for the legacy bias correction setting')
    bias_correction = 'none' if values['b1_biascorrect_stage'] == 'none' else 'n4'
    container_name = generate_container_name("preproc", sp.subject_id, ctx)
    docker_cmd = [
        docker_exe(), 'run', '--platform', 'linux/amd64', '--name', container_name, *gpu_args,
        '-v', f'{preproc_out}:/out',
        '-v', f'{scratch_dir}:/scratch',
        *config_mounts,
        '--rm', QSIPREP_IMAGE,
        '/data','/out','participant',
        '--output-spaces', *output_spaces, '--verbose', '--skip-bids-validation', '--notrack',
        '--nthreads', str(cores), '--omp-nthreads', str(cores),
        *hmc_args, '--distortion-group-merge', values['distortion_group_merge'],
        '--dwi-biascorrect', bias_correction,
        *_fieldmapless_sdc_args(sp, values, log),
        *_qsiprep_param_args(resolved.values),
        '-w','/scratch'
    ]
    if docker_cli():
        log('Running QSIPrep')
        if set_progress: set_progress(30)
        mark_params_incomplete(preproc_out)
        if ctx and 'run_id' in ctx:
            register_container(ctx['run_id'], container_name)
        with _bids_mounts(sp) as mounts:
            docker_cmd[2:2] = mounts
            run_cmd(docker_cmd, log, ctx, critical=True)
        write_params_sidecar(preproc_out, 'preprocessing', resolved, 'qsiprep', QSIPREP_IMAGE)
    else:
        log('Docker not available – skipping QSIPrep execution')

    # Completion inferred from generated outputs; ensure output dir exists.
    preproc_out.mkdir(parents=True, exist_ok=True)
    if set_progress: set_progress(70)
    log('Preprocessing outputs generated')

    preproc_T1 = sp.preproc_image('T1w') if modality == 'T1w' else None
    from ..services.registration import _find_native_t1w
    native_T1 = _find_native_t1w(sp)
    if not preproc_T1:
        log('Preprocessed T1 not found – registration skipped')
    elif native_T1 is None:
        log('[WARN] Native T1w not found – native → QSIPrep registration skipped')
    else:
        transform_dir = sp.transformations / 'native_to_qsiprep'
        transform_dir.mkdir(parents=True, exist_ok=True)
        mat = transform_dir / 'output0GenericAffine.mat'
        if not mat.exists():
            if shutil.which('antsRegistrationSyNQuick.sh'):
                log('Running ANTs registration (native → QSIPrep)')
                if set_progress: set_progress(80)
                run_cmd([
                    'antsRegistrationSyNQuick.sh', '-d', '3',
                    '-f', str(preproc_T1), '-m', str(native_T1),
                    '-o', str(transform_dir / 'output'), '-t', 'a',
                    '-n', str(get_safe_thread_count()),
                ], log, ctx, critical=True)
            else:
                log('antsRegistrationSyNQuick.sh not available – skipping registration')
        else:
            log('native_to_qsiprep transform already exists')

    lesion_mask = sp.native_anat / f'sub-{sp.subject_id}_lesion.nii.gz'
    lesion_out = preproc_T1.parent / f'sub-{sp.subject_id}_desc-preproc_lesion.nii.gz' if preproc_T1 else None
    if rerun and lesion_out and lesion_out.exists():
        lesion_out.unlink()  # stale: produced from the previous preprocessed T1
    if preproc_T1 and lesion_mask.exists() and lesion_out and not lesion_out.exists():
        mat = sp.transformations / 'native_to_qsiprep' / 'output0GenericAffine.mat'
        if mat.exists():
            log('Applying ANTs transform to lesion mask')
            if set_progress: set_progress(90)
            run_cmd([
                'antsApplyTransforms', '-d', '3',
                '-i', str(lesion_mask), '-r', str(preproc_T1),
                '-t', str(mat), '-o', str(lesion_out), '-n', 'NearestNeighbor',
            ], log, ctx, critical=True)
        else:
            log('native_to_qsiprep transform not found – skipping lesion mask transform')

    if scratch_dir.exists():
        try:
            shutil.rmtree(scratch_dir, ignore_errors=True)
            log('Removed tmp directory')
        except Exception as e:
            log(f'Could not remove tmp dir: {e}')
    if set_progress: set_progress(100)
    log('Preprocessing finished')
