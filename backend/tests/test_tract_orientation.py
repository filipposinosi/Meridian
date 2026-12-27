import numpy as np
import nibabel as nib
from nibabel.streamlines import Tractogram

from app.services.tract_orientation import is_reversed, orient_resampled_tck


def test_streamlines_and_subjects_get_one_direction(tmp_path):
    y = np.linspace(-40, 40, 9)
    rng = np.random.default_rng(0)
    # a curved bundle whose streamlines start at a random end
    lines = [np.c_[np.full(9, x), y, 10 - y ** 2 / 100].astype("f4")[::rng.choice([1, -1])] for x in range(20)]
    assert len({line[0, 1] > 0 for line in lines}) == 2
    path = tmp_path / "t.tck"
    nib.streamlines.save(Tractogram(lines, affine_to_rasmm=np.eye(4)), str(path))

    centroid = orient_resampled_tck(path)

    assert all(s[0][1] < s[-1][1] for s in nib.streamlines.load(str(path)).streamlines)
    assert centroid[0][1] < centroid[-1][1]
    assert is_reversed(centroid[::-1], centroid) and not is_reversed(centroid, centroid)
    assert not is_reversed(None, centroid)
