import re
import os
from pathlib import Path
from typing import Mapping, Sequence, Tuple, Optional

from fastapi import HTTPException

from .core import InvalidSubjectId, SubjectPaths, validate_subject_id

def safe_join(root: str | Path, rel: str) -> Path:
    """Join the request-supplied ``rel`` onto ``root`` and return a lexical path under the resolved root.

    Policy (lexical containment, symlinks followed):
      * NUL bytes, absolute request paths and any ``..`` component are rejected.
      * After ``normpath`` the candidate must still lie inside ``root`` (a pure
        string check; sibling-prefix directories such as ``subj-0011`` fail it).
      * Existing symlinks inside the subject tree ARE followed (by the OS on open)
        even when their target lies outside it: neuroimaging datasets commonly use
        datalad / git-annex / shared stores. Only the request path is untrusted.
    The returned path is ``resolved_root / normalized_rel``: symlinks inside the
    tree are NOT resolved, so names (git-annex hashes) and ``relpath``/
    ``relative_to(root)`` callers keep working. Raises HTTP 400.
    """
    bad = HTTPException(status_code=400, detail='Invalid path')
    if not isinstance(rel, str) or '\x00' in rel:
        raise bad
    if rel.startswith(('/', '\\')) or os.path.isabs(rel) or re.match(r'^[A-Za-z]:', rel):
        raise bad
    if '..' in re.split(r'[\\/]+', rel):
        raise bad
    try:
        root_p = Path(root).resolve()
    except (OSError, RuntimeError):
        raise bad
    norm = os.path.normpath(rel)
    cand = os.path.normpath(os.path.join(root_p, norm))
    root_s = str(root_p)
    if cand != root_s and not cand.startswith(root_s.rstrip(os.sep) + os.sep):
        raise bad
    return Path(cand)


def _safe_subject_root(subject_id: str) -> str:
    try:
        validate_subject_id(subject_id)
    except InvalidSubjectId as e:
        raise HTTPException(status_code=400, detail=str(e))
    sp = SubjectPaths(subject_id)
    root = sp.main_folder
    if not root.exists():
        raise HTTPException(status_code=404, detail='Subject not found')
    return str(root)

def sanitize_name(name: str) -> str:
    """Sanitize a string to be safe for use as a filename."""
    if not name:
        return ""
    # Replace whitespace with underscores
    name = re.sub(r'\s+', '_', name)
    # Remove or replace other problematic characters
    name = re.sub(r'[<>:"/\\|?*]', '_', name)
    # Remove multiple consecutive underscores
    name = re.sub(r'_+', '_', name)
    # Remove leading/trailing underscores
    name = name.strip('_')
    # "." / ".." (or only dots) would resolve to the parent directory when used as a path component.
    if not name.strip('.'):
        return ""
    return name

def parcel_indices_for_network(
    rows: Sequence[Mapping[str, str]],
    network_type: str,
    network_name: str,
) -> list[int]:
    """Return atlas voxel label IDs for a Yeo network.

    The atlas dseg volume is always keyed by `index`. The 17-network columns only
    change group assignment labels, not the voxel label IDs.
    """
    label_col = 'network_label' if network_type == '7networks' else 'network_label_17network'
    indices: list[int] = []

    for row in rows:
        if (row.get(label_col) or '').strip() != network_name:
            continue
        try:
            idx = row.get('index', '')
            if idx:
                indices.append(int(float(idx)))
        except (ValueError, TypeError):
            pass

    return indices

def binary_network_mask_mrcalc_commands(
    target: str,
    parcel_indices: Sequence[int],
    tmp_dir: str,
) -> tuple[list[list[str]], str | None]:
    """Build mrcalc commands for a binary mask containing all parcel indices."""
    indices = sorted(set(parcel_indices))
    commands: list[list[str]] = []
    tmp_prev: str | None = None

    for orig_idx in indices:
        tmp_out = os.path.join(tmp_dir, f'mask_{orig_idx}.nii.gz')
        if tmp_prev is None:
            cmd = [
                'mrcalc',
                target,
                str(orig_idx),
                '-eq',
                tmp_out,
                '-force',
                '-datatype',
                'uint8',
            ]
        else:
            cmd = [
                'mrcalc',
                tmp_prev,
                target,
                str(orig_idx),
                '-eq',
                '-or',
                tmp_out,
                '-force',
                '-datatype',
                'uint8',
            ]
        commands.append(cmd)
        tmp_prev = tmp_out

    return commands, tmp_prev

def get_roi_info(sp: SubjectPaths, tract_name: Optional[str] = None, group_name: Optional[str] = None) -> Tuple[str, str, str]:
    """
    Determine the target directory, folder name, and folder type based on tract_name or group_name.
    
    Returns:
        Tuple[str, str, str]: (roi_dir_path, folder_name, folder_type)
    """
    folder_type = 'manual_folder'
    folder_name = 'manual'

    if tract_name:
        folder_name = sanitize_name(tract_name)
        folder_type = 'tract_folder'
    elif group_name:
        folder_name = sanitize_name(group_name)
        folder_type = 'group_folder'

    if not folder_name:
        raise HTTPException(status_code=400, detail='Invalid tract or group name')
    roi_dir = str(safe_join(sp.roi, folder_name))
    return roi_dir, folder_name, folder_type

