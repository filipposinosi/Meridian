import hashlib
import os
import subprocess
from pathlib import Path
from typing import Any, List, Optional, cast

import numpy as np

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from ..core import SubjectPaths, check_optional_dependency
from ..services.subject_tracts import list_tract_files
from ..utils import _safe_subject_root, safe_join

router = APIRouter()

# -------------------------------------------------------------
# DSI Studio integration
# -------------------------------------------------------------

class OpenDSIStudioRequest(BaseModel):
    subject_id: str
    # Subject-relative paths of the tracts currently loaded in the viewer.
    tract_paths: Optional[List[str]] = None


def convert_tract_to_trk(src: Path, ref_nifti: Path, out_dir: Path, root: Optional[Path] = None) -> Path:
    """Return a .trk for ``src`` referenced to ``ref_nifti`` (cached in ``out_dir``).

    .trk inputs are used as-is. .tck files are converted with nibabel and the
    output is reused while it is newer than both the source and the reference.
    """
    if src.suffix.lower() == ".trk":
        return src
    # Same-stem tracts in different folders must not share a cache file: key on the
    # subject-relative source path (``root``), falling back to the full path.
    try:
        rel = src.relative_to(root).as_posix() if root is not None else src.as_posix()
    except ValueError:
        rel = src.as_posix()
    out = out_dir / f"{src.stem}_{hashlib.sha1(rel.encode()).hexdigest()[:8]}.trk"
    if (out.exists() and out.stat().st_mtime >= src.stat().st_mtime
            and out.stat().st_mtime >= ref_nifti.stat().st_mtime):
        return out
    import nibabel as nib
    from nibabel.streamlines import Field, Tractogram, TrkFile

    ref = cast(Any, nib.load(str(ref_nifti)))  # nibabel stubs type this as FileBasedImage
    tck = nib.streamlines.load(str(src), lazy_load=False)
    tractogram = Tractogram(tck.streamlines, affine_to_rasmm=np.eye(4))
    header = TrkFile.create_empty_header()
    header[Field.VOXEL_TO_RASMM] = ref.affine
    header[Field.VOXEL_SIZES] = np.asarray(ref.header.get_zooms()[:3], dtype=np.float32)
    header[Field.DIMENSIONS] = np.asarray(ref.shape[:3], dtype=np.int16)
    header[Field.VOXEL_ORDER] = "".join(nib.aff2axcodes(ref.affine))
    out_dir.mkdir(parents=True, exist_ok=True)
    tmp = out.with_name(out.stem + ".tmp.trk")
    nib.streamlines.save(TrkFile(tractogram, header=header), str(tmp))
    os.replace(tmp, out)
    return out


def build_dsi_studio_args(dsi_cmd: str, nifti: Path, trks: List[Path], csv_dir: Path) -> List[str]:
    # The GUI runs a command CSV passed as argv (open_fib / open_tract rows); this is the path that
    # already loaded the volume. `--action=vis` refuses non-fib sources ("please load a fib file").
    lines = [f"open_fib,{nifti},,"] + [f"open_tract,{t},," for t in trks]
    csv_dir.mkdir(parents=True, exist_ok=True)
    csv_path = csv_dir / "dsi_studio_open.csv"
    csv_path.write_text("\n".join(lines) + "\n")
    return [dsi_cmd, str(csv_path)]


def _resolve_tracts(subject_id: str, paths: Optional[List[str]]) -> List[Path]:
    root = Path(_safe_subject_root(subject_id))
    if paths is None:
        paths = [t["path"] for t in list_tract_files(subject_id, root)]
    out: List[Path] = []
    for rel in paths:
        p = safe_join(root, rel)  # rejects traversal / absolute paths (HTTP 400)
        if p.suffix.lower() not in (".tck", ".trk"):
            raise HTTPException(status_code=400, detail="Unsupported tract type")
        if p.is_file():
            out.append(p)
    return out


@router.post("/dsi-studio/open")
def open_dsi_studio(req: OpenDSIStudioRequest):
    """Open DSI Studio on the anatomical volume plus the requested tracts (as .trk)."""
    import platform

    # Check if DSI Studio is installed
    dsi_status = check_optional_dependency("dsi_studio")
    if not dsi_status["installed"]:
        raise HTTPException(status_code=400, detail=f"DSI Studio not installed: {dsi_status.get('error')}")

    sp = SubjectPaths(req.subject_id)

    # Find NIFTI file (preprocessed or native anatomical)
    nifti_file = None
    # Try preprocessed first
    preproc_t1 = sp.structural_preproc
    if preproc_t1 and preproc_t1.exists():
        nifti_file = preproc_t1
    else:
        # Fallback to native anatomical
        native_t1 = sp.native_anat / f"sub-{req.subject_id}_T1w.nii.gz"
        if native_t1.exists():
            nifti_file = native_t1

    if not nifti_file:
        raise HTTPException(status_code=404, detail=f"No anatomical NIFTI file found (neither preprocessed nor native). Checked: preproc={bool(preproc_t1)}, native={sp.native_anat / f'sub-{req.subject_id}_T1w.nii.gz'}")

    sources = _resolve_tracts(req.subject_id, req.tract_paths)
    trks: List[Path] = []
    skipped: List[str] = []
    for src in sources:
        try:
            trks.append(convert_tract_to_trk(src, nifti_file, sp.tracts / "trk_dsi", sp.main_folder))
        except Exception as e:  # noqa: BLE001
            skipped.append(f"{src.name}: {e}")

    try:
        # Determine DSI Studio command based on OS
        os_name = platform.system().lower()
        if os_name == "darwin":  # macOS
            dsi_studio_cmd = "/Applications/dsi_studio.app/Contents/MacOS/dsi_studio"
        elif os_name == "linux":
            dsi_studio_cmd = "dsi_studio"
        else:
            raise HTTPException(status_code=400, detail="DSI Studio not supported on this platform")

        args = build_dsi_studio_args(dsi_studio_cmd, nifti_file.resolve(), [t.resolve() for t in trks], sp.tracts / "trk_dsi")
        subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

        return {"status": "success", "message": "DSI Studio opened", "csv_path": args[1],
                "tracts": [t.name for t in trks], "skipped": skipped}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to open DSI Studio: {str(e)}")
