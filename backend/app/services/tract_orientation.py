"""Give every streamline of a bundle the same direction, so along-tract averages mean something."""
from __future__ import annotations

from pathlib import Path
from typing import Any

import nibabel as nib
import numpy as np
from nibabel.streamlines import Tractogram


def _closer_reversed(points: np.ndarray, reference: np.ndarray) -> np.ndarray:
    """For each (n, 3) curve in ``points``: is it nearer to ``reference`` when read backwards?"""
    direct = np.linalg.norm(points - reference, axis=-1).mean(axis=-1)
    flipped = np.linalg.norm(points[..., ::-1, :] - reference, axis=-1).mean(axis=-1)
    return flipped < direct


def orient_streamlines(points: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Orient equally resampled streamlines (N, n, 3). Returns (oriented points, centroid).

    Tractography direction is arbitrary, so each streamline is flipped to match the running centroid.
    The bundle as a whole starts at its lower-coordinate end along the axis its ends differ most on.
    """
    points = points.copy()
    reference = points[0]
    for _ in range(10):
        flip = _closer_reversed(points, reference)
        points[flip] = points[flip][:, ::-1]
        reference = points.mean(axis=0)
        if not flip.any():
            break
    ends = reference[-1] - reference[0]
    if ends[int(np.argmax(np.abs(ends)))] < 0:
        points, reference = points[:, ::-1], reference[::-1]
    return points, reference


def orient_resampled_tck(path: Path) -> list[list[float]]:
    """Orient a ``tckresample -num_points`` output in place; returns its centroid ([] when empty)."""
    tck: Any = nib.streamlines.load(str(path))
    streamlines = [np.asarray(s) for s in tck.streamlines]
    if not streamlines:
        return []
    points, centroid = orient_streamlines(np.stack(streamlines))
    nib.streamlines.save(Tractogram(list(points), affine_to_rasmm=np.eye(4)), str(path))
    return centroid.tolist()


def is_reversed(centroid: list[list[float]] | None, reference: list[list[float]] | None) -> bool:
    """Do two subjects' profiles of one bundle run in opposite directions? Subjects share the ACPC frame."""
    if not centroid or not reference or len(centroid) != len(reference):
        return False
    return bool(_closer_reversed(np.asarray(centroid), np.asarray(reference)))
