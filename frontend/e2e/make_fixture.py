"""Create a tiny synthetic subject library: python make_fixture.py <data_root> [subject_id]"""
import sys
from pathlib import Path

import nibabel as nib
import numpy as np
from nibabel.streamlines import ArraySequence, Tractogram

root = Path(sys.argv[1])
sid = sys.argv[2] if len(sys.argv) > 2 else "e2e-001"
subj = root / sid
anat = subj / f"sub-{sid}" / "anat"
dwi = subj / f"sub-{sid}" / "dwi"
tracts = subj / "processed" / "tracts"
for d in (anat, dwi, tracts):
    d.mkdir(parents=True, exist_ok=True)

rng = np.random.default_rng(0)
data = rng.random((16, 16, 16)).astype(np.float32) * 100
data[4:12, 4:12, 4:12] += 400
aff = np.diag([2.0, 2.0, 2.0, 1.0])
nib.save(nib.Nifti1Image(data, aff), anat / f"sub-{sid}_T1w.nii.gz")

lines = [np.array([[4 + i, 16, 16 + j] for i in range(0, 20, 2)], dtype=np.float32) for j in range(3)]
tg = Tractogram(streamlines=ArraySequence(lines), affine_to_rasmm=np.eye(4))
nib.streamlines.save(tg, str(tracts / "e2e_bundle.tck"))
print(subj)
