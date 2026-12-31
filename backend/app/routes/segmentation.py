from pathlib import Path
from typing import Any

from fastapi import APIRouter, HTTPException
import nibabel as nib
import numpy as np

from ..core import SubjectPaths
from ..services.derived_files import is_derived_copy
from ..services.freesurfer_lut import _load_freesurfer_lut
from ..services.lesion_labels import refresh_outdated_split

router = APIRouter()

def _is_inpainting_output(path: Path, base: Path) -> bool:
    try:
        parts = [x.lower() for x in path.relative_to(base).parts]
    except ValueError:
        parts = [x.lower() for x in path.parts]
    return any(x == "lit" or x.startswith("inpaint") for x in parts[:-1]) or "inpaint" in parts[-1]


@router.get('/subjects/{subject_id}/segmentation-stats')
def segmentation_stats(subject_id: str, top: int = 15):
    """Per-structure voxel counts and volumes (mm3) from the subject's brain segmentation, largest first."""
    sp = SubjectPaths(subject_id)
    if not sp.main_folder.exists():
        raise HTTPException(status_code=404, detail="Subject not found")

    seg_keywords = ("aseg", "aparc", "synthseg")
    candidates: list[Path] = []
    for root in (sp.segmentations, sp.freesurfer, sp.processed):
        if root.exists():
            for p in root.rglob("*"):
                name = p.name.lower()
                if (name.endswith((".nii", ".nii.gz", ".mgz")) and any(k in name for k in seg_keywords)
                        and not is_derived_copy(p, sp.main_folder)):
                    candidates.append(p)

    if not candidates:
        return {"subject_id": subject_id, "found": False, "structures": []}

    candidates.sort(key=lambda p: (0 if "aseg" in p.name.lower() else 1, len(str(p))))
    seg_file = candidates[0]

    try:
        img: Any = nib.load(str(seg_file))
        data = np.asarray(img.dataobj)
        zooms = img.header.get_zooms()[:3]
        voxel_mm3 = float(zooms[0]) * float(zooms[1]) * float(zooms[2])
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to read segmentation: {e}")

    lut = _load_freesurfer_lut()
    label_ids, voxel_counts = np.unique(data.astype(np.int32), return_counts=True)
    structures: list[dict[str, Any]] = []
    for label_id, voxel_count in zip(label_ids.tolist(), voxel_counts.tolist()):
        if label_id == 0:
            continue
        structures.append({
            "label_id": label_id,
            "name": lut.get(label_id, f"label-{label_id}"),
            "voxel_count": voxel_count,
            "volume_mm3": round(voxel_count * voxel_mm3, 1),
        })
    structures.sort(key=lambda s: s["volume_mm3"], reverse=True)

    try:
        rel = str(seg_file.relative_to(sp.main_folder))
    except ValueError:
        rel = seg_file.name

    return {
        "subject_id": subject_id,
        "found": True,
        "path": rel,
        "structure_count": len(structures),
        "structures": structures[:max(1, top)],
    }


@router.get("/subjects/{subject_id}/lesion-volume")
def lesion_volume(subject_id: str):
    """Compute lesion volume in cm³ from the subject's lesion mask, if present."""
    sp = SubjectPaths(subject_id)
    if not sp.main_folder.exists():
        raise HTTPException(status_code=404, detail="Subject not found")

    refresh_outdated_split(sp.segmentations, sp.processed, subject_id)
    lesion_keywords = ("tumorcore", "tumourcore", "tumor_core", "tumour_core", "lesion")
    candidates: list[Path] = []
    if sp.processed.exists():
        for p in sp.processed.rglob("*.nii*"):
            name = p.name.lower()
            if (name.endswith((".nii", ".nii.gz")) and any(k in name for k in lesion_keywords)
                    and not is_derived_copy(p, sp.main_folder)
                    and not _is_inpainting_output(p, sp.main_folder)):
                candidates.append(p)

    if not candidates:
        return {"subject_id": subject_id, "found": False, "volume_cm3": None, "path": None}

    # Prefer a tumorcore mask, then the masks the lesion module writes (desc-gliomoda), then the shortest path.
    candidates.sort(key=lambda p: (
        0 if "tumorcore" in p.name.lower() else 1,
        0 if "desc-gliomoda" in p.name.lower() else 1,
        len(str(p)), str(p),
    ))
    lesion_file = candidates[0]

    try:
        import nibabel as nib
        img: Any = nib.load(str(lesion_file))
        data = img.get_fdata()
        voxel_count = int((data > 0).sum())
        zooms = img.header.get_zooms()[:3]
        voxel_mm3 = float(zooms[0]) * float(zooms[1]) * float(zooms[2])
        volume_cm3 = voxel_count * voxel_mm3 / 1000.0
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to compute lesion volume: {e}")

    try:
        rel = str(lesion_file.relative_to(sp.main_folder))
    except ValueError:
        rel = lesion_file.name
    return {
        "subject_id": subject_id,
        "found": True,
        "volume_cm3": round(volume_cm3, 1),
        "voxel_count": voxel_count,
        "path": rel,
    }
