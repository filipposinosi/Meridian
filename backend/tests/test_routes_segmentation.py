"""HTTP-level tests for app/routes/segmentation.py."""
import nibabel as nib
import numpy as np

from tests.conftest import make_segmentation

SID = "subj-001"
BASE = f"/api/subjects/{SID}"


def test_segmentation_stats_counts_and_volumes(client, fake_subject):
    make_segmentation(fake_subject.root, [2, 17, 41], [30, 10, 20], zooms=(2.0, 1.0, 1.0))
    r = client.get(f"{BASE}/segmentation-stats")
    assert r.status_code == 200
    body = r.json()
    assert body["found"] is True and body["path"].endswith("synthseg_parc.nii.gz")
    assert body["structure_count"] == 3
    by_id = {s["label_id"]: s for s in body["structures"]}
    assert by_id[2]["voxel_count"] == 30 and by_id[2]["volume_mm3"] == 60.0
    assert by_id[17]["voxel_count"] == 10 and by_id[17]["volume_mm3"] == 20.0
    assert [s["label_id"] for s in body["structures"]] == [2, 41, 17]  # volume desc
    assert all(s["name"] for s in body["structures"])
    top = client.get(f"{BASE}/segmentation-stats", params={"top": 1}).json()
    assert len(top["structures"]) == 1 and top["structure_count"] == 3


def test_segmentation_stats_not_found_and_errors(client, fake_subject):
    r = client.get(f"{BASE}/segmentation-stats")
    assert r.status_code == 200 and r.json()["found"] is False and r.json()["structures"] == []
    assert client.get("/api/subjects/nope/segmentation-stats").status_code == 404
    (fake_subject.root / "processed/segmentations/aseg.nii.gz").write_bytes(b"garbage")
    assert client.get(f"{BASE}/segmentation-stats").status_code == 500


def test_lesion_volume(client, fake_subject):
    r = client.get(f"{BASE}/lesion-volume")
    assert r.json() == {"subject_id": SID, "found": False, "volume_cm3": None, "path": None}
    arr = np.zeros((10, 10, 10), dtype=np.float32)
    arr[:5, :5, :4] = 1  # 100 voxels
    path = fake_subject.root / "processed/segmentations/lesion_mask.nii.gz"
    nib.save(nib.Nifti1Image(arr, np.diag([2.0, 2.0, 5.0, 1.0])), str(path))
    body = client.get(f"{BASE}/lesion-volume").json()
    assert body["found"] is True and body["voxel_count"] == 100
    assert body["volume_cm3"] == 2.0 and body["path"].endswith("lesion_mask.nii.gz")
    assert client.get("/api/subjects/nope/lesion-volume").status_code == 404
    path.write_bytes(b"junk")
    assert client.get(f"{BASE}/lesion-volume").status_code == 500
