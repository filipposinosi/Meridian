"""Tractogram conversion, DICOM export, and export-oriented mesh composition.

Extracted verbatim from ``app/routes/main.py``. May import from
``app.services.mesh`` — that direction is fine, since ``mesh.py`` is the more
generic, lower-level module.
"""
from __future__ import annotations

import glob
import hashlib
import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import Dict, List, Optional

from fastapi import HTTPException

from ..core import SubjectPaths
from ..utils import safe_join, parcel_indices_for_network, binary_network_mask_mrcalc_commands
from .mesh import _run_nii2mesh_obj



def _tckmap_threshold(template, source_path, output_file) -> None:
    """``tckmap ... - | mrthreshold - -abs 5 out`` without a shell (paths are never interpolated)."""
    producer = subprocess.Popen(['tckmap', '-template', str(template), str(source_path), '-'],
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    try:
        subprocess.run(['mrthreshold', '-', '-abs', '5', str(output_file)], stdin=producer.stdout,
                       capture_output=True, timeout=1800)
    finally:
        if producer.stdout:
            producer.stdout.close()
        try:
            producer.wait(timeout=30)
        except subprocess.TimeoutExpired:
            producer.kill()

_NIB_CONVERT_TIMEOUT = 1800


def _nib_convert(tool_argv: List[str], source_path: Path, work_dir: Path, out_ext: str, dest: Path) -> bool:
    """Run a nibabel ``nib-trk2tck``/``nib-tck2trk`` conversion inside ``work_dir`` and move the result to ``dest``.

    The nibabel CLIs write ``<source_stem>.<out_ext>`` next to their input, which would litter
    ``processed/tracts`` and miss deduplicated stems. The source is linked (or copied) into the scratch
    directory so the output lands there. ``tool_argv`` is the command up to (excluding) the source path.
    """
    work_dir.mkdir(parents=True, exist_ok=True)
    try:
        link = work_dir / source_path.name
        try:
            os.symlink(source_path, link)
        except OSError:
            shutil.copy(source_path, link)
        try:
            subprocess.run([*tool_argv, str(link)], capture_output=True, timeout=_NIB_CONVERT_TIMEOUT)
        except subprocess.TimeoutExpired:
            return False
        produced = work_dir / f'{source_path.stem}.{out_ext}'
        if not produced.exists():
            return False
        shutil.move(str(produced), str(dest))
        return True
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)


def _find_slicer_executable() -> Optional[str]:
    search_paths = [
        '/Applications/Slicer.app/Contents/MacOS/Slicer',
        '/Applications/3D Slicer.app/Contents/MacOS/Slicer',
        '/usr/bin/Slicer',
        '/usr/local/bin/Slicer',
        '/opt/Slicer/Slicer',
        '/snap/slicer/current/usr/bin/Slicer',
    ]
    for path_str in search_paths:
        if Path(path_str).exists():
            return path_str
    appimage_pattern = os.path.expanduser('~/Applications/Slicer-*.AppImage')
    matches = glob.glob(appimage_pattern)
    if matches:
        return matches[0]
    return shutil.which('Slicer') or shutil.which('3DSlicer')


def _dicom_uid_from_int(n: int) -> str:
    """DICOM UID under the UUID-derived root 2.25 (PS3.5 B.2): '2.25.' + decimal integer, <= 64 chars."""
    return f"2.25.{n}"


def _batch_convert_to_dicom(dicom_jobs: list, subj_id: str, temp_path: Path, series_start: int = 1) -> bool:
    """Convert multiple NIfTI files to DICOM using single Slicer instance.

    dicom_jobs: list of tuples (nifti_path, output_dir, series_description)
    series_start: SeriesNumber of the first job. Callers that split one export across several
    Slicer runs must pass distinct ranges: Slicer names loaded series "<SeriesNumber>: <Description>".
    """
    slicer_exe = _find_slicer_executable()
    if not slicer_exe:
        return False

    # Stable per subject so every export lands in one study; each series gets its own UID + number,
    # otherwise viewers/navigation systems merge the tracts into one series and they overwrite each other.
    study_uid = _dicom_uid_from_int(int(hashlib.md5(subj_id.encode()).hexdigest(), 16))

    # Build script to export all volumes
    # Every interpolated value goes through json.dumps: a JSON string is a valid, inert Python literal
    # (tract stems are user-controlled and must never be able to inject code into the Slicer script).
    volumes_list = []
    for i, (nifti_path, output_dir, desc) in enumerate(dicom_jobs):
        volumes_list.append(f'    ({json.dumps(str(nifti_path))}, {json.dumps(str(output_dir))}, {json.dumps(str(desc))}, {int(series_start) + i})')

    volumes_str = ',\n'.join(volumes_list)
    subj_lit = json.dumps(str(subj_id))
    study_lit = json.dumps(study_uid)

    script_content = f'''
import slicer
import os
import uuid

try:
    volumes = [
{volumes_str}
    ]

    shNode = slicer.vtkMRMLSubjectHierarchyNode.GetSubjectHierarchyNode(slicer.mrmlScene)
    patientItemID = shNode.CreateSubjectItem(shNode.GetSceneItemID(), {subj_lit})
    studyItemID = shNode.CreateStudyItem(patientItemID, "Meridian")

    for nifti_path, output_dir, desc, series_num in volumes:
        print(f"Loading {{nifti_path}}...")
        volumeNode = slicer.util.loadVolume(nifti_path)
        if not volumeNode:
            print(f"WARNING: Failed to load {{desc}}")
            continue

        os.makedirs(output_dir, exist_ok=True)
        volumeShItemID = shNode.GetItemByDataNode(volumeNode)
        shNode.SetItemParent(volumeShItemID, studyItemID)

        import DICOMScalarVolumePlugin
        exporter = DICOMScalarVolumePlugin.DICOMScalarVolumePluginClass()
        exportables = exporter.examineForExport(volumeShItemID)

        # Explicit per-series UID: SeriesNumber restarts per call, so the UID is what keeps tracts apart.
        series_uid = "2.25." + str(uuid.uuid4().int)
        for exp in exportables:
            exp.directory = output_dir
            exp.setTag('PatientID', {subj_lit})
            exp.setTag('StudyInstanceUID', {study_lit})
            exp.setTag('SeriesInstanceUID', series_uid)
            exp.setTag('SeriesNumber', str(series_num))
            exp.setTag('SeriesDescription', desc)
            exp.setTag('Modality', "MR")
            exp.setTag('SequenceName', "TRACTOGRAPHY")

        if exportables:
            exporter.export(exportables)
            print(f"SUCCESS: Exported {{desc}} to {{output_dir}}")
        else:
            print(f"WARNING: No exportables for {{desc}}")

    print("All DICOM exports completed")

except Exception as e:
    print(f"ERROR: {{e}}")
    import traceback
    traceback.print_exc()
    exit(1)

slicer.app.quit()
'''
    script_file = temp_path / 'batch_dicom_convert.py'
    script_file.write_text(script_content)

    try:
        result = subprocess.run([slicer_exe, '--no-splash', '--no-main-window', '--python-script', str(script_file)],
                      capture_output=True, timeout=600)
        try:
            script_file.unlink()
        except Exception:
            pass
        _name_series_folders(dicom_jobs, series_start)
        return result.returncode == 0
    except Exception as e:
        try:
            script_file.unlink()
        except Exception:
            pass
        return False


def _name_series_folders(dicom_jobs: list, series_start: int) -> None:
    """Slicer writes each series into ``ScalarVolume_<scene item id>``; every run starts a fresh scene, so those
    names repeat across exports (``ScalarVolume_11`` for every tract). Rename them to ``<series number>_<description>``."""
    for i, (_, output_dir, desc) in enumerate(dicom_jobs):
        base = f"{int(series_start) + i:03d}_{''.join(c if c.isalnum() or c in '-_' else '_' for c in str(desc)) or 'series'}"
        for src in sorted(Path(output_dir).glob('ScalarVolume_*')):
            if not src.is_dir():
                continue
            dest, n = Path(output_dir) / base, 2
            while dest.exists():
                dest = Path(output_dir) / f'{base}_{n}'
                n += 1
            src.rename(dest)


def _resolve_structural_for_conversion(sp: SubjectPaths) -> Optional[Path]:
    """Structural reference (prefer preprocessed) needed by some tract conversions."""
    structural = sp.structural_preproc
    if not structural:
        native_t1 = sp.native_anat / f"sub-{sp.subject_id}_T1w.nii.gz"
        if native_t1.exists():
            structural = native_t1
    return structural


def unique_tract_stem(registry: Dict[str, str], full_path: Path) -> str:
    """Stable, deduplicated output name for a source tract (idempotent per path)."""
    key = str(full_path)
    for stem, src in registry.items():
        if src == key:
            return stem
    base = full_path.stem
    stem, n = base, 2
    while stem in registry:
        stem = f'{base}_{n}'
        n += 1
    registry[stem] = key
    return stem


def _export_reference(temp_path: Path, structural: Path, formats: List[str]) -> tuple[List[Path], Optional[tuple]]:
    """Write the structural reference in every volume format the export asked for.

    NIfTI whenever any non-DICOM format is selected (tck/trk/vtk/nii all need a NIfTI
    reference to be aligned elsewhere); a rescaled NIfTI staged for DICOM when 'dicom' is
    selected. Returns (written files, dicom job or None) — the caller batches the job.
    """
    ref_folder = temp_path / 'reference'
    ref_folder.mkdir(parents=True, exist_ok=True)
    files: List[Path] = []
    if any(f != 'dicom' for f in formats):
        ref_dest = ref_folder / 'reference.nii.gz'
        if not ref_dest.exists():
            shutil.copy(str(structural), str(ref_dest))
        files.append(ref_dest)
    if 'dicom' not in formats:
        return files, None
    rescaled_ref = ref_folder / 'reference_rescaled.nii.gz'
    try:
        import SimpleITK as sitk
        rescale = sitk.RescaleIntensityImageFilter()
        rescale.SetOutputMinimum(0)
        rescale.SetOutputMaximum(7000)
        sitk.WriteImage(rescale.Execute(sitk.ReadImage(str(structural))), str(rescaled_ref))
    except Exception:
        # SimpleITK not available or rescale failed — fall back to plain copy
        try:
            shutil.copy(str(structural), str(rescaled_ref))
        except Exception:
            rescaled_ref = structural
    # DICOM files land in their own subfolder so they never mix with reference.nii.gz
    return files, (str(rescaled_ref), str(ref_folder / 'dicom'), 'reference')


def _run_dicom_batch(dicom_jobs: list, subject_id: str, temp_path: Path, series_start: int = 1) -> List[Path]:
    """Batch-convert, collect produced DICOM files, then drop the temp NIfTIs staged under temp_path."""
    files: List[Path] = []
    if not dicom_jobs:
        return files
    _batch_convert_to_dicom(dicom_jobs, subject_id, temp_path, series_start)
    for _, output_dir, _ in dicom_jobs:
        out_path = Path(output_dir)
        if out_path.exists():
            files.extend(f for f in out_path.rglob('*') if f.is_file() and f.suffix in ['.dcm', ''])
    # Skip the structural reference when it is the real T1 on disk, not a temp copy
    for nifti_path, _, _ in dicom_jobs:
        p = Path(nifti_path)
        try:
            if p.is_relative_to(temp_path):
                p.unlink()
        except Exception:
            pass
    return files


def _convert_tracts_core(temp_path: Path, sp: SubjectPaths, subject_id: str,
                         tract_paths: List[str], formats: List[str],
                         structural: Optional[Path] = None,
                         stem_registry: Optional[Dict[str, str]] = None,
                         include_reference: bool = True,
                         series_start: int = 1) -> List[Path]:
    """Convert tracts into `temp_path` in the requested formats. Returns produced files.

    Raises HTTPException when the subject has no structural reference.

    Every distinct source file gets its own output folder/name. Tracts that
    share a basename (e.g. ``AF_L.tck`` in two folders, or ``AF_L.tck`` and
    ``AF_L.trk``) are disambiguated (``AF_L``, ``AF_L_2``...). Pass the same
    ``stem_registry`` across per-tract calls so uniqueness holds for the whole
    export.
    """
    if stem_registry is None:
        stem_registry = {}
    if structural is None:
        structural = _resolve_structural_for_conversion(sp)
    if not structural:
        raise HTTPException(status_code=400, detail='Cannot locate structural image (preprocessed or native T1) required for tract conversions')

    tracts_dir = sp.tracts
    converted_files: List[Path] = []

    def _have(cmd: str) -> bool:
        return shutil.which(cmd) is not None

    for tract_path in tract_paths:
        # Resolve full path
        full_path = safe_join(sp.main_folder, tract_path)
        if not full_path.exists():
            # Try relative to tracts_dir
            full_path = tracts_dir / Path(tract_path).name
            if not full_path.exists():
                continue

        stem = unique_tract_stem(stem_registry, full_path)
        source_ext = full_path.suffix[1:]  # Remove the dot
        source_path = full_path

        # Create tract folder
        tract_folder = temp_path / stem
        tract_folder.mkdir(parents=True, exist_ok=True)

        # Convert to requested formats - all go into the tract folder
        for fmt in formats:
            if fmt == 'tck':
                if source_ext == 'trk' and _have('nib-trk2tck'):
                    output_file = tract_folder / f'{stem}.tck'
                    if _nib_convert(['nib-trk2tck'], source_path, tract_folder / '_conv', 'tck', output_file):
                        converted_files.append(output_file)
                elif source_ext == 'tck':
                    # Copy existing tck
                    output_file = tract_folder / f'{stem}.tck'
                    shutil.copy(source_path, output_file)
                    converted_files.append(output_file)
            elif fmt == 'trk':
                if source_ext == 'tck' and _have('nib-tck2trk'):
                    output_file = tract_folder / f'{stem}.trk'
                    if _nib_convert(['nib-tck2trk', '-f', str(structural)], source_path, tract_folder / '_conv', 'trk', output_file):
                        converted_files.append(output_file)
                elif source_ext == 'trk':
                    # Copy existing trk
                    output_file = tract_folder / f'{stem}.trk'
                    shutil.copy(source_path, output_file)
                    converted_files.append(output_file)
            elif fmt == 'vtk':
                if _have('tckconvert'):
                    output_file = tract_folder / f'{stem}.vtk'
                    vtk_src = source_path
                    temp_tck: Optional[Path] = None
                    if source_ext == 'trk' and _have('nib-trk2tck'):
                        existing_tck = tract_folder / f'{stem}.tck'
                        if existing_tck.exists():
                            vtk_src = existing_tck
                        else:
                            temp_tck = tract_folder / f'{stem}._tmp_vtk.tck'
                            if _nib_convert(['nib-trk2tck'], source_path, tract_folder / '_conv', 'tck', temp_tck):
                                vtk_src = temp_tck
                    subprocess.run(['tckconvert', str(vtk_src), str(output_file)], capture_output=True)
                    if temp_tck is not None:
                        temp_tck.unlink(missing_ok=True)
                    if output_file.exists():
                        converted_files.append(output_file)
            elif fmt == 'nii':
                # scil_tractogram_to_volume can handle both tck and trk
                if _have('scil_tractogram_to_volume.py'):
                    output_file = tract_folder / f'{stem}.nii.gz'
                    subprocess.run(['scil_tractogram_to_volume.py', str(source_path), str(structural), str(output_file), '--binary'], capture_output=True)
                    if output_file.exists():
                        converted_files.append(output_file)
                # Fallback: for tck files, try tckmap + mrthreshold
                elif source_ext == 'tck' and _have('tckmap') and _have('mrthreshold'):
                    output_file = tract_folder / f'{stem}.nii.gz'
                    _tckmap_threshold(structural, source_path, output_file)
                    if output_file.exists():
                        converted_files.append(output_file)
            elif fmt == 'dicom':
                # Need nifti first as intermediate - will be batch converted later
                nifti_file = tract_folder / f'{stem}_temp.nii.gz'
                if not nifti_file.exists():
                    if _have('scil_tractogram_to_volume.py'):
                        subprocess.run(['scil_tractogram_to_volume.py', str(source_path), str(structural), str(nifti_file), '--binary'], capture_output=True)
                    elif source_ext == 'tck' and _have('tckmap') and _have('mrthreshold'):
                        _tckmap_threshold(structural, source_path, nifti_file)

    dicom_jobs = []
    if 'dicom' in formats:
        for tract_path in tract_paths:
            full_path = safe_join(sp.main_folder, tract_path)
            if not full_path.exists():
                full_path = tracts_dir / Path(tract_path).name
            if not full_path.exists():
                continue
            stem = unique_tract_stem(stem_registry, full_path)
            tract_folder = temp_path / stem
            nifti_file = tract_folder / f'{stem}_temp.nii.gz'
            if nifti_file.exists():
                dicom_jobs.append((str(nifti_file), str(tract_folder), stem))

    if include_reference and tract_paths:
        ref_files, ref_job = _export_reference(temp_path, structural, formats)
        converted_files.extend(ref_files)
        if ref_job:
            dicom_jobs.append(ref_job)

    # One Slicer run for every DICOM series of this call
    converted_files.extend(_run_dicom_batch(dicom_jobs, subject_id, temp_path, series_start))

    return converted_files


def _network_mesh_for_export(sp: SubjectPaths, dseg_path: str, network_type: str,
                             network_name: str, work_dir: Path) -> tuple[Optional[Path], str]:
    """OBJ mesh for a parcellation network overlay. Cache-first; otherwise the
    same mrcalc binary-mask + nii2mesh chain as /parcellation-network-mesh,
    writing only into work_dir."""
    import re as _re
    import hashlib as _hashlib
    import csv as _csv

    if network_type not in ('7networks', '17networks'):
        return None, "network_type must be '7networks' or '17networks'"

    root = str(sp.main_folder)
    try:
        target = str(safe_join(root, dseg_path))
    except HTTPException:
        return None, 'Invalid path'
    if not target.endswith(('.nii', '.nii.gz')):
        return None, 'File type not allowed'
    if not os.path.isfile(target):
        return None, 'Parcellation file not found'

    m = _re.search(r'atlas-(.+?)_dseg\.nii\.gz$', os.path.basename(target))
    if not m:
        m = _re.search(r'seg-([A-Za-z0-9]+)_dseg\.nii\.gz$', os.path.basename(target))
    if not m:
        return None, 'Cannot determine atlas_id from filename'
    atlas_id = _re.sub(r'_space-.*$', '', m.group(1))

    dseg_mtime = os.path.getmtime(target)
    safe_net_name = _re.sub(r'[^A-Za-z0-9_-]', '_', network_name)

    # Fresh mesh cache (same key formula as /parcellation-network-mesh)
    cache_key = _hashlib.md5(f'{target}:{dseg_mtime}:{network_type}:{network_name}:binary:mesh'.encode()).hexdigest()[:16]
    cache_dir = sp.cache / 'parcellation'
    cache_file = cache_dir / f'{atlas_id}_{network_type}_{safe_net_name}_{cache_key}.obj'
    if cache_file.exists():
        return cache_file, ''

    tsv_candidates = list(sp.processed.rglob(f'atlas-{atlas_id}_dseg.tsv'))
    if not tsv_candidates:
        return None, f'TSV file not found for atlas {atlas_id}'
    tsv_path = tsv_candidates[0]

    try:
        with open(tsv_path, newline='') as fh:
            parcel_indices = parcel_indices_for_network(
                list(_csv.DictReader(fh, delimiter='\t')),
                network_type,
                network_name,
            )
    except Exception as e:
        return None, f'Failed to read TSV: {e}'
    if not parcel_indices:
        return None, f'No parcels found for network "{network_name}"'

    parcel_indices_sorted = sorted(parcel_indices)

    # Binary mask NIfTI: reuse the on-disk NIfTI cache when present, else build it
    nii_cache_key = _hashlib.md5(f'{target}:{dseg_mtime}:{network_type}:{network_name}:binary'.encode()).hexdigest()[:16]
    nii_cache_file = cache_dir / f'{atlas_id}_{network_type}_{safe_net_name}_{nii_cache_key}.nii.gz'

    mask_input = work_dir / f'{atlas_id}_{network_type}_{safe_net_name}.nii.gz'
    if nii_cache_file.exists():
        shutil.copy(str(nii_cache_file), mask_input)
    else:
        if not shutil.which('mrcalc'):
            return None, 'MRtrix3 (mrcalc) not available'
        with tempfile.TemporaryDirectory() as tmp:
            commands, tmp_prev = binary_network_mask_mrcalc_commands(target, parcel_indices_sorted, tmp)
            for cmd in commands:
                result = subprocess.run(cmd, capture_output=True, text=True)
                if result.returncode != 0:
                    return None, f'mrcalc binary mask failed: {result.stderr.strip()[-300:]}'
            shutil.copy2(tmp_prev, str(mask_input))  # type: ignore[arg-type]  # tmp_prev is set: parcel_indices_sorted is non-empty here

    obj, err = _run_nii2mesh_obj(mask_input, work_dir)
    return obj, err


def _ensure_network_mask_nifti_for_volume(sp: SubjectPaths, dseg_path: str, network_type: str,
                                          network_name: str, work_dir: Path) -> tuple[Optional[Path], str]:
    """Produce (and cache) the binary network mask NIfTI. Returns (mask_path, error).
    The path returned lives either in the persistent cache (processed/cache/parcellation) or in work_dir
    if freshly built — in both cases it remains valid until the caller finishes the export.
    """
    import re as _re
    import hashlib as _hashlib
    import csv as _csv
    if network_type not in ('7networks', '17networks'):
        return None, "network_type must be '7networks' or '17networks'"
    root = str(sp.main_folder)
    try:
        target = str(safe_join(root, dseg_path))
    except HTTPException:
        return None, 'Invalid path'
    if not target.endswith(('.nii', '.nii.gz')):
        return None, 'File type not allowed'
    if not os.path.isfile(target):
        return None, 'Parcellation file not found'
    m = _re.search(r'atlas-(.+?)_dseg\.nii\.gz$', os.path.basename(target))
    if not m:
        m = _re.search(r'seg-([A-Za-z0-9]+)_dseg\.nii\.gz$', os.path.basename(target))
    if not m:
        return None, 'Cannot determine atlas_id from filename'
    atlas_id = _re.sub(r'_space-.*$', '', m.group(1))
    dseg_mtime = os.path.getmtime(target)
    safe_net_name = _re.sub(r'[^A-Za-z0-9_-]', '_', network_name)
    cache_dir = sp.cache / 'parcellation'
    cache_dir.mkdir(parents=True, exist_ok=True)
    nii_cache_key = _hashlib.md5(f'{target}:{dseg_mtime}:{network_type}:{network_name}:binary'.encode()).hexdigest()[:16]
    nii_cache_file = cache_dir / f'{atlas_id}_{network_type}_{safe_net_name}_{nii_cache_key}.nii.gz'
    if nii_cache_file.exists():
        return nii_cache_file, ''
    tsv_candidates = list(sp.processed.rglob(f'atlas-{atlas_id}_dseg.tsv'))
    if not tsv_candidates:
        return None, f'TSV file not found for atlas {atlas_id}'
    tsv_path = tsv_candidates[0]
    try:
        with open(tsv_path, newline='') as fh:
            parcel_indices = parcel_indices_for_network(
                list(_csv.DictReader(fh, delimiter='\t')),
                network_type,
                network_name,
            )
    except Exception as e:
        return None, f'Failed to read TSV: {e}'
    if not parcel_indices:
        return None, f'No parcels found for network "{network_name}"'
    parcel_indices_sorted = sorted(parcel_indices)
    if not shutil.which('mrcalc'):
        return None, 'MRtrix3 (mrcalc) not available'
    # Build into work_dir first, then cache for future exports
    mask_in_work = work_dir / f'{atlas_id}_{network_type}_{safe_net_name}.nii.gz'
    with tempfile.TemporaryDirectory() as tmp:
        commands, tmp_prev = binary_network_mask_mrcalc_commands(target, parcel_indices_sorted, tmp)
        for cmd in commands:
            result = subprocess.run(cmd, capture_output=True, text=True)
            if result.returncode != 0:
                return None, f'mrcalc binary mask failed: {result.stderr.strip()[-300:]}'
        shutil.copy2(tmp_prev, str(mask_in_work))  # type: ignore[arg-type]  # tmp_prev is set: parcel_indices_sorted is non-empty here
        try:
            shutil.copy2(str(mask_in_work), str(nii_cache_file))
        except Exception:
            pass
    return mask_in_work, ''
