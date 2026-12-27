"""Parcellation and network-streamline routes.

Extracted verbatim from ``app/routes/main.py``: parcellation atlas discovery,
Yeo network NIfTI extraction, network mesh conversion, and network streamline
extraction.

Shared helpers are not moved here; imports come only from ``..core``,
``..utils``, and ``..services.*`` so that no route module ever imports from
another route module (routes must never import from other routes).
"""
import os
import shutil
import subprocess

from fastapi import APIRouter, HTTPException
from fastapi.responses import FileResponse

from ..core import SubjectPaths
from ..services.mesh import _nii2mesh_command, NII2MESH_MISSING
from ..services.tck_matrix import validate_atlas_id
from ..utils import _safe_subject_root, safe_join, binary_network_mask_mrcalc_commands, parcel_indices_for_network

router = APIRouter()


def _copy_atomic(src, dst) -> None:
    """Fill a cache file via a ``.part`` sibling + ``os.replace`` so readers never see a partial file."""
    dst = str(dst)
    part = dst + '.part'
    try:
        shutil.copy2(str(src), part)
        os.replace(part, dst)
    finally:
        try:
            os.unlink(part)
        except OSError:
            pass

@router.get('/subjects/{subject_id}/parcellation-atlases')
def parcellation_atlases(subject_id: str):
    """Discover available parcellation atlases and their Yeo network mappings.

    Scans for dseg NIfTI files under processed/mrtrix_*/sub-{id}/dwi/ and
    pairs each with its TSV file (from processed/*/atlases/atlas-{id}/) to
    extract 7-network and 17-network Yeo labels.
    """
    sp = SubjectPaths(subject_id)
    if not sp.main_folder.exists():
        raise HTTPException(status_code=404, detail='Subject not found')

    atlases: list[dict] = []
    seen_atlas_ids: set[str] = set()

    # Find all dseg NIfTI files under processed (any recon subfolder)
    for dseg_path in sorted(sp.processed.rglob('*_dseg.nii.gz')):
        # Extract atlas id from filename, e.g. sub-{id}_space-ACPC_seg-4S256Parcels_dseg.nii.gz
        import re as _re
        m = _re.search(r'seg-([A-Za-z0-9]+)_dseg\.nii\.gz$', dseg_path.name)
        if not m:
            continue
        atlas_id = m.group(1)
        if atlas_id in seen_atlas_ids:
            continue
        seen_atlas_ids.add(atlas_id)

        # Relative path from subject root
        rel_path = str(dseg_path.relative_to(sp.main_folder))

        # Try to locate matching TSV (parcel → network mapping)
        networks_7: list[str] = []
        networks_17: list[str] = []
        tsv_candidates = list(sp.processed.rglob(f'atlas-{atlas_id}_dseg.tsv'))
        if tsv_candidates:
            tsv_path = tsv_candidates[0]
            try:
                import csv as _csv
                with open(tsv_path, newline='') as fh:
                    reader = _csv.DictReader(fh, delimiter='\t')
                    seen_7: set[str] = set()
                    seen_17: set[str] = set()
                    for row in reader:
                        net7 = (row.get('network_label') or '').strip()
                        net17 = (row.get('network_label_17network') or '').strip()
                        if net7 and net7 not in seen_7:
                            seen_7.add(net7)
                            networks_7.append(net7)
                        if net17 and net17 not in seen_17:
                            seen_17.add(net17)
                            networks_17.append(net17)
                networks_7.sort()
                networks_17.sort()
            except Exception as e:
                print(f'[parcellation-atlases] TSV read error for {atlas_id}: {e}')

        # Also collect parcel indices for each network (for custom colormap)
        networks_7_indices: dict[str, list[int]] = {}
        networks_17_indices: dict[str, list[int]] = {}
        if tsv_candidates:
            tsv_path = tsv_candidates[0]
            try:
                import csv as _csv
                with open(tsv_path, newline='') as fh:
                    reader = _csv.DictReader(fh, delimiter='\t')
                    for row in reader:
                        net7 = (row.get('network_label') or '').strip()
                        net17 = (row.get('network_label_17network') or '').strip()
                        try:
                            idx = int(float(row.get('index', '')))
                            if net7:
                                networks_7_indices.setdefault(net7, []).append(idx)
                            if net17:
                                networks_17_indices.setdefault(net17, []).append(idx)
                        except (ValueError, TypeError):
                            pass
            except Exception as e:
                print(f'[parcellation-atlases] TSV read error for {atlas_id}: {e}')

        atlases.append({
            'atlas_id': atlas_id,
            'dseg_path': rel_path,
            'networks_7': networks_7,
            'networks_17': networks_17,
            'networks_7_indices': networks_7_indices,
            'networks_17_indices': networks_17_indices,
        })

    atlases.sort(key=lambda a: a['atlas_id'])
    return {'atlases': atlases}


@router.get('/subjects/{subject_id}/parcellation-network')
def parcellation_network(subject_id: str, dseg_path: str, network_type: str, network_name: str):
    """Return a NIfTI image containing only the parcels that belong to the requested Yeo network.

    Uses mrcalc to zero-out all voxels not in the requested parcel label set.
    Results are cached under processed/cache/parcellation/.

    Args:
        dseg_path: relative path to the atlas dseg NIfTI (from subject root)
        network_type: '7networks' or '17networks'
        network_name: name of the network (e.g. 'DefaultMode')
    """
    import re as _re
    import csv as _csv
    import hashlib as _hashlib
    import tempfile as _tempfile

    if network_type not in ('7networks', '17networks'):
        raise HTTPException(status_code=400, detail='network_type must be 7networks or 17networks')

    root = _safe_subject_root(subject_id)
    sp = SubjectPaths(subject_id)

    target = str(safe_join(root, dseg_path))
    if not target.endswith(('.nii', '.nii.gz')):
        raise HTTPException(status_code=400, detail='File type not allowed')
    if not os.path.isfile(target):
        raise HTTPException(status_code=404, detail='Parcellation file not found')

    # Extract atlas_id from dseg filename
    m = _re.search(r'seg-([A-Za-z0-9]+)_dseg\.nii\.gz$', os.path.basename(target))
    if not m:
        raise HTTPException(status_code=400, detail='Cannot determine atlas_id from filename')
    atlas_id = m.group(1)

    # Locate TSV
    tsv_candidates = list(sp.processed.rglob(f'atlas-{atlas_id}_dseg.tsv'))
    if not tsv_candidates:
        raise HTTPException(status_code=404, detail=f'TSV file not found for atlas {atlas_id}')
    tsv_path = tsv_candidates[0]

    # Read voxel label IDs for this network. The dseg labels always use `index`;
    # 17-network columns only change network assignment labels.
    try:
        with open(tsv_path, newline='') as fh:
            parcel_indices = parcel_indices_for_network(
                list(_csv.DictReader(fh, delimiter='\t')),
                network_type,
                network_name,
            )
    except Exception as e:
        raise HTTPException(status_code=500, detail=f'Failed to read TSV: {e}')

    if not parcel_indices:
        raise HTTPException(status_code=404, detail=f'No parcels found for network "{network_name}" in {network_type}')

    # Sort parcel indices for stable binary-mask generation.
    parcel_indices_sorted = sorted(parcel_indices)

    # Cache key based on dseg path mtime + parcel set. The output is a binary mask:
    # all voxels from parcels in the requested network are value 1.
    dseg_mtime = os.path.getmtime(target)
    cache_key = _hashlib.md5(f'{target}:{dseg_mtime}:{network_type}:{network_name}:binary'.encode()).hexdigest()[:16]
    cache_dir = sp.cache / 'parcellation'
    cache_dir.mkdir(parents=True, exist_ok=True)
    safe_net_name = _re.sub(r'[^A-Za-z0-9_-]', '_', network_name)
    cache_file = cache_dir / f'{atlas_id}_{network_type}_{safe_net_name}_{cache_key}.nii.gz'

    if cache_file.exists():
        return FileResponse(
            str(cache_file), media_type='application/octet-stream', filename=cache_file.name,
            headers={'Cache-Control': 'no-store'},
        )

    # Build binary volume using mrcalc: OR all matching parcel masks into value 1.
    if not shutil.which('mrcalc'):
        raise HTTPException(status_code=500, detail='MRtrix3 (mrcalc) not available')

    with _tempfile.TemporaryDirectory() as tmp:
        commands, tmp_prev = binary_network_mask_mrcalc_commands(target, parcel_indices_sorted, tmp)
        for cmd in commands:
            result = subprocess.run(cmd, capture_output=True, text=True)
            if result.returncode != 0:
                raise HTTPException(status_code=500, detail=f'mrcalc binary mask failed: {result.stderr}')

        # Move to cache
        assert tmp_prev is not None
        _copy_atomic(tmp_prev, cache_file)

    return FileResponse(
        str(cache_file), media_type='application/octet-stream', filename=cache_file.name,
        headers={'Cache-Control': 'no-store'},
    )


@router.get('/subjects/{subject_id}/parcellation-network-mesh')
def parcellation_network_mesh(subject_id: str, dseg_path: str, network_type: str, network_name: str):
    """Return an OBJ mesh for a Yeo network parcellation.

    Uses the parcellation-network endpoint to generate the NIfTI, then converts it to a mesh using nii2mesh.
    Results are cached under processed/cache/parcellation/.

    Args:
        dseg_path: relative path to the atlas dseg NIfTI (from subject root)
        network_type: '7networks' or '17networks'
        network_name: name of the network (e.g. 'DefaultMode')
    """
    import re as _re
    import hashlib as _hashlib

    if network_type not in ('7networks', '17networks'):
        raise HTTPException(status_code=400, detail='network_type must be 7networks or 17networks')

    root = _safe_subject_root(subject_id)
    sp = SubjectPaths(subject_id)

    target = str(safe_join(root, dseg_path))
    if not target.endswith(('.nii', '.nii.gz')):
        raise HTTPException(status_code=400, detail='File type not allowed')
    if not os.path.isfile(target):
        raise HTTPException(status_code=404, detail='Parcellation file not found')

    # Extract atlas_id from dseg filename
    m = _re.search(r'seg-([A-Za-z0-9]+)_dseg\.nii\.gz$', os.path.basename(target))
    if not m:
        raise HTTPException(status_code=400, detail='Cannot determine atlas_id from filename')
    atlas_id = m.group(1)

    # Cache key for mesh (same binary mask as parcellation-network, with mesh suffix)
    dseg_mtime = os.path.getmtime(target)
    cache_key = _hashlib.md5(f'{target}:{dseg_mtime}:{network_type}:{network_name}:binary:mesh'.encode()).hexdigest()[:16]
    cache_dir = sp.cache / 'parcellation'
    cache_dir.mkdir(parents=True, exist_ok=True)
    safe_net_name = _re.sub(r'[^A-Za-z0-9_-]', '_', network_name)
    cache_file = cache_dir / f'{atlas_id}_{network_type}_{safe_net_name}_{cache_key}.obj'

    if cache_file.exists():
        return FileResponse(
            str(cache_file), media_type='application/octet-stream', filename=cache_file.name,
            headers={'Cache-Control': 'no-store'},
        )

    # Check for nii2mesh
    nii2mesh_cmd = _nii2mesh_command()
    if not nii2mesh_cmd:
        raise HTTPException(status_code=503, detail=NII2MESH_MISSING)

    # Generate the network parcellation NIfTI first (call internal logic or fetch from cache)
    # We'll call the parcellation-network endpoint logic inline
    import csv as _csv
    import tempfile as _tempfile

    # Locate TSV
    tsv_candidates = list(sp.processed.rglob(f'atlas-{atlas_id}_dseg.tsv'))
    if not tsv_candidates:
        raise HTTPException(status_code=404, detail=f'TSV file not found for atlas {atlas_id}')
    tsv_path = tsv_candidates[0]

    # Read voxel label IDs for this network. The dseg labels always use `index`;
    # 17-network columns only change network assignment labels.
    try:
        with open(tsv_path, newline='') as fh:
            parcel_indices = parcel_indices_for_network(
                list(_csv.DictReader(fh, delimiter='\t')),
                network_type,
                network_name,
            )
    except Exception as e:
        raise HTTPException(status_code=500, detail=f'Failed to read TSV: {e}')

    if not parcel_indices:
        raise HTTPException(status_code=404, detail=f'No parcels found for network "{network_name}" in {network_type}')

    # Sort parcel indices for stable binary-mask generation.
    parcel_indices_sorted = sorted(parcel_indices)

    # Cache key for NIfTI (same as parcellation-network)
    nii_cache_key = _hashlib.md5(f'{target}:{dseg_mtime}:{network_type}:{network_name}:binary'.encode()).hexdigest()[:16]
    nii_cache_file = cache_dir / f'{atlas_id}_{network_type}_{safe_net_name}_{nii_cache_key}.nii.gz'

    # Generate NIfTI if not cached
    if not nii_cache_file.exists():
        if not shutil.which('mrcalc'):
            raise HTTPException(status_code=500, detail='MRtrix3 (mrcalc) not available')

        with _tempfile.TemporaryDirectory() as tmp:
            commands, tmp_prev = binary_network_mask_mrcalc_commands(target, parcel_indices_sorted, tmp)
            for cmd in commands:
                result = subprocess.run(cmd, capture_output=True, text=True)
                if result.returncode != 0:
                    print(f'[parcellation-network-mesh] mrcalc binary mask failed: {result.stderr}')
                    raise HTTPException(status_code=500, detail=f'mrcalc binary mask failed: {result.stderr}')
            assert tmp_prev is not None
            _copy_atomic(tmp_prev, nii_cache_file)
            print(f'[parcellation-network-mesh] Generated NIfTI cache: {nii_cache_file}')

    # Convert NIfTI to mesh using nii2mesh
    print(f'[parcellation-network-mesh] Converting to mesh: {nii_cache_file} -> {cache_file}')
    with _tempfile.TemporaryDirectory() as tmp:
        temp_input = os.path.join(tmp, 'input.nii.gz')
        shutil.copy2(str(nii_cache_file), temp_input)

        # Convert to int16 first (same as nifti-mesh endpoint)
        try:
            convert_result = subprocess.run(
                ['mrconvert', temp_input, temp_input, '-datatype', 'int16', '-force'],
                check=True,
                capture_output=True,
                text=True,
                timeout=60
            )
            if convert_result.stderr:
                print(f'[parcellation-network-mesh] mrconvert stderr: {convert_result.stderr}')
        except subprocess.CalledProcessError as e:
            print(f'[parcellation-network-mesh] mrconvert failed: {e.stderr or e.stdout or str(e)}')
            raise HTTPException(status_code=500, detail=f'mrconvert failed: {e.stderr or e.stdout or str(e)}')

        # Run nii2mesh into a .part.obj sibling (format is inferred from the extension), then swap in.
        part_obj = str(cache_file)[:-len('.obj')] + '.part.obj'
        try:
            cmd = [nii2mesh_cmd, temp_input, '-i', 'm', '-l', '0', '-r', '0.15', '-s', '20', part_obj]
            print(f'[parcellation-network-mesh] Running nii2mesh: {" ".join(cmd)}')
            result = subprocess.run(
                cmd,
                check=True,
                capture_output=True,
                text=True,
                timeout=120
            )
            if result.stderr:
                print(f'[parcellation-network-mesh] nii2mesh stderr: {result.stderr}')
            print(f'[parcellation-network-mesh] nii2mesh stdout: {result.stdout}')
            if not os.path.exists(part_obj):
                raise HTTPException(status_code=500, detail='nii2mesh produced no output')
            os.replace(part_obj, str(cache_file))
        except subprocess.TimeoutExpired:
            print('[parcellation-network-mesh] nii2mesh timed out')
            raise HTTPException(status_code=504, detail='nii2mesh timed out')
        except subprocess.CalledProcessError as e:
            print(f'[parcellation-network-mesh] nii2mesh failed: returncode={e.returncode}, stderr={e.stderr}, stdout={e.stdout}')
            raise HTTPException(status_code=500, detail=f'nii2mesh failed: {e.stderr or e.stdout or str(e)}')
        finally:
            try:
                os.unlink(part_obj)
            except OSError:
                pass

    return FileResponse(
        str(cache_file), media_type='application/octet-stream', filename=cache_file.name,
        headers={'Cache-Control': 'no-store'},
    )


@router.get('/subjects/{subject_id}/network-streamlines')
def network_streamlines(subject_id: str, atlas_id: str, network_type: str, network_name: str, debug: bool = False):
    """Generate streamlines connecting parcels within a network.

    Uses tck2connectome to create assignments, then connectome2tck to extract
    streamlines between parcels in the specified network.

    Args:
        atlas_id: atlas identifier (e.g., '4S156Parcels')
        network_type: '7networks' or '17networks'
        network_name: name of the network
        debug: if True, return debug information instead of file
    """
    import re as _re
    import csv as _csv
    import hashlib as _hashlib
    import tempfile as _tempfile
    validate_atlas_id(atlas_id)  # 400 before the id reaches a glob or a cache path

    if debug:
        return {
            'subject_id': subject_id,
            'atlas_id': atlas_id,
            'network_type': network_type,
            'network_name': network_name,
            'message': 'Debug mode enabled - checking file locations'
        }

    if network_type not in ('7networks', '17networks'):
        raise HTTPException(status_code=400, detail='network_type must be 7networks or 17networks')

    root = _safe_subject_root(subject_id)
    sp = SubjectPaths(subject_id)

    # Find dseg file for the atlas
    dseg_pattern = f'*seg-{atlas_id}_dseg.nii.gz'
    dseg_candidates = list(sp.processed.rglob(dseg_pattern))
    if not dseg_candidates:
        dseg_candidates = list(sp.main_folder.rglob(dseg_pattern))
    if not dseg_candidates:
        raise HTTPException(status_code=404, detail=f'Parcellation file not found for atlas {atlas_id} (pattern: {dseg_pattern})')
    target = str(dseg_candidates[0])

    print(f'[network-streamlines] Found dseg: {target}')

    # Locate TSV
    tsv_candidates = list(sp.processed.rglob(f'atlas-{atlas_id}_dseg.tsv'))
    print(f'[network-streamlines] TSV candidates: {len(tsv_candidates)}')
    if not tsv_candidates:
        raise HTTPException(status_code=404, detail=f'TSV file not found for atlas {atlas_id}')
    tsv_path = tsv_candidates[0]
    print(f'[network-streamlines] TSV path: {tsv_path}')

    # Read voxel label IDs for this network. The dseg labels always use `index`;
    # 17-network columns only change network assignment labels.
    try:
        with open(tsv_path, newline='') as fh:
            parcel_indices = parcel_indices_for_network(
                list(_csv.DictReader(fh, delimiter='\t')),
                network_type,
                network_name,
            )
    except Exception as e:
        raise HTTPException(status_code=500, detail=f'Failed to read TSV: {e}')

    print(f'[network-streamlines] Found {len(parcel_indices)} parcel indices for network "{network_name}"')

    if not parcel_indices:
        raise HTTPException(status_code=404, detail=f'No parcels found for network "{network_name}" in {network_type}')

    # Find whole brain tractogram - try multiple patterns and locations
    tractogram_patterns = [
        '*ifod2_streamlines.tck',
        '*ifod2*.tck',
        '*whole_brain*.tck',
        '*streamlines.tck',
    ]
    tractogram_candidates = []
    for pattern in tractogram_patterns:
        tractogram_candidates = list(sp.main_folder.rglob(pattern))
        if tractogram_candidates:
            print(f'[network-streamlines] Found tractogram with pattern {pattern}')
            break

    # Also try processed directory specifically
    if not tractogram_candidates:
        tractogram_candidates = list(sp.processed.rglob('*ifod2_streamlines.tck'))
    if not tractogram_candidates:
        tractogram_candidates = list(sp.processed.rglob('*ifod2*.tck'))

    print(f'[network-streamlines] Total tractogram candidates: {len(tractogram_candidates)}')
    if not tractogram_candidates:
        raise HTTPException(status_code=404, detail='Whole brain tractogram not found (tried: ifod2_streamlines.tck, ifod2*.tck, whole_brain*.tck, streamlines.tck)')
    tractogram_path = tractogram_candidates[0]
    print(f'[network-streamlines] Tractogram path: {tractogram_path}')

    # Cache key based on tractogram mtime + dseg mtime + parcel set
    tractogram_mtime = os.path.getmtime(tractogram_path)
    dseg_mtime = os.path.getmtime(target)
    cache_key = _hashlib.md5(f'{tractogram_path}:{tractogram_mtime}:{target}:{dseg_mtime}:{network_type}:{network_name}'.encode()).hexdigest()[:16]
    cache_dir = sp.processed / 'network_streamlines'
    cache_dir.mkdir(parents=True, exist_ok=True)
    safe_net_name = _re.sub(r'[^A-Za-z0-9_-]', '_', network_name)
    cache_file = safe_join(cache_dir, f'{atlas_id}_{network_type}_{safe_net_name}_{cache_key}.tck')

    if cache_file.exists():
        return FileResponse(
            str(cache_file), media_type='application/octet-stream', filename=cache_file.name,
            headers={'Cache-Control': 'no-store'},
        )

    # Check for MRtrix3 tools
    if not shutil.which('tck2connectome'):
        raise HTTPException(status_code=500, detail='MRtrix3 (tck2connectome) not available')
    if not shutil.which('connectome2tck'):
        raise HTTPException(status_code=500, detail='MRtrix3 (connectome2tck) not available')

    with _tempfile.TemporaryDirectory() as tmp:
        # Step 1: Run tck2connectome to create assignments
        assignments_file = os.path.join(tmp, 'assignments.txt')
        connectome_file = os.path.join(tmp, 'connectome.csv')
        cmd = [
            'tck2connectome',
            str(tractogram_path),
            target,
            connectome_file,
            '-out_assignments', assignments_file,
            '-force'
        ]
        result = subprocess.run(cmd, capture_output=True, text=True)
        if result.returncode != 0:
            raise HTTPException(status_code=500, detail=f'tck2connectome failed: {result.stderr}')

        # Step 2: Run connectome2tck to extract streamlines between network parcels
        # Convert parcel indices to space-separated list
        nodes_str = ' '.join(map(str, parcel_indices))
        output_prefix = os.path.join(tmp, 'network_streamlines')
        cmd = [
            'connectome2tck',
            str(tractogram_path),
            assignments_file,
            output_prefix,
            '-nodes', nodes_str,
            '-exclusive',
            '-files', 'single',
            '-force'
        ]
        result = subprocess.run(cmd, capture_output=True, text=True)
        if result.returncode != 0:
            raise HTTPException(status_code=500, detail=f'connectome2tck failed: {result.stderr}')

        # Find the output TCK file (connectome2tck creates files like output_prefix_1.tck, output_prefix_2.tck, etc.)
        # We need to merge them or pick the main one
        from pathlib import Path as _Path
        output_files = sorted(_Path(tmp).glob(f'{os.path.basename(output_prefix)}_*.tck'))
        if not output_files:
            output_files = list(_Path(tmp).glob(f'{os.path.basename(output_prefix)}.tck'))

        if not output_files:
            raise HTTPException(status_code=500, detail='No output TCK files generated by connectome2tck')

        # If multiple files, merge them using tckedit
        if len(output_files) > 1:
            merged_file = os.path.join(tmp, 'merged.tck')
            cmd = ['tckedit'] + [str(f) for f in output_files] + [merged_file, '-force']
            result = subprocess.run(cmd, capture_output=True, text=True)
            if result.returncode != 0:
                raise HTTPException(status_code=500, detail=f'tckedit merge failed: {result.stderr}')
            final_tck = merged_file
        else:
            final_tck = str(output_files[0])

        # Move to cache
        _copy_atomic(final_tck, cache_file)

    return FileResponse(
        str(cache_file), media_type='application/octet-stream', filename=cache_file.name,
        headers={'Cache-Control': 'no-store'},
    )
