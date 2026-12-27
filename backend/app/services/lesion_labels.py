"""GlioMODA lesion labels: the one place that says which label values make up which region."""
from __future__ import annotations

from pathlib import Path
from threading import Lock
from typing import Any, Callable

import nibabel as nib
import numpy as np

# Labels as defined by every GlioMODA model (weights/*/dataset.json): 1 necrotic / non-enhancing core,
# 2 edema, 3 enhancing tumour; "tumor core" is [1, 3]. Regions overlap on purpose.
LESION_REGIONS: dict[str, tuple[int, ...]] = {
    "tumorcore": (1, 3),
    "edema": (2,),
    "enhancing": (3,),
    "necrosis": (1,),
}

# Written next to the per-region masks. Masks without it come from builds that wrote label 1 alone as
# "tumorcore" and label 3 (enhancing) as "necrosis".
SPLIT_MARKER = ".gliomoda-regions-v2"

_SPLIT_LOCK = Lock()


def _region_path(output_dir: Path, subject_id: str, region: str) -> Path:
    return output_dir / f"sub-{subject_id}_space-qsiprep_desc-gliomoda_{region}.nii.gz"


def split_lesion_regions(
    source: Path, output_dir: Path, subject_id: str, log: Callable[[str], None] = lambda _m: None
) -> list[dict[str, str]]:
    """Split a multi-label GlioMODA mask into one binary mask per region. Regions without voxels get no
    file, and a file left by an earlier split is removed."""
    img: Any = nib.load(str(source))
    data = np.asarray(img.dataobj)
    header = img.header.copy()
    header.set_data_dtype(np.uint8)
    created = []
    for region, labels in LESION_REGIONS.items():
        out_path = _region_path(output_dir, subject_id, region)
        mask = np.isin(data, labels).astype(np.uint8)
        if not mask.any():
            log(f"Region {region} has no voxels, skipping")
            out_path.unlink(missing_ok=True)
            continue
        nib.save(nib.Nifti1Image(mask, img.affine, header), str(out_path))
        created.append({"label": region, "path": str(out_path)})
        log(f"Created lesion mask ({region}): {out_path}")
    (output_dir / SPLIT_MARKER).touch()
    return created


def refresh_outdated_split(segmentations: Path, processed: Path, subject_id: str) -> None:
    """Rebuild per-region masks written with the old, wrong label names from the multi-label mask
    kept beside them. Cheap when there is nothing to do; never raises."""
    folders = (segmentations / "lesion", processed / "lesion_segmentation")
    with _SPLIT_LOCK:
        for folder in folders:
            if (folder / SPLIT_MARKER).exists():
                continue
            if not any(_region_path(folder, subject_id, region).exists() for region in LESION_REGIONS):
                continue
            source = next((p for f in (folder, *folders)
                           for p in sorted(f.glob("*_desc-gliomoda_lesion.nii.gz"))), None)
            if source is None:
                print(f"[lesion-labels] {folder}: masks use outdated label names and the multi-label "
                      "mask is missing; re-run lesion segmentation")
                continue
            try:
                split_lesion_regions(source, folder, subject_id)
            except Exception as exc:
                print(f"[lesion-labels] could not rebuild {folder}: {exc}")
