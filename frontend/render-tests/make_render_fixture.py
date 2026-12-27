"""Deterministic synthetic render cases: python make_render_fixture.py <out_dir>

Writes <out_dir>/case-{a,b}/{t1c,flair,labels,lesion,brainmask}.nii.gz (brainmask: a 24 mm sphere inside the brain), bundle.tck and glass-*.obj.
Labels: 1 necrosis, 2 enhancing rim, 3 oedema. Fixed RNG seeds; numpy+nibabel only.
Also <out_dir>/ct-{a,zero,cta}/ (ct.nii.gz, cta.nii.gz for the bone-free one): a synthetic head CT in Hounsfield units (air -1000, soft tissue ~40,
bone 400-1500, contrast-filled vessels 250-500), and the same head stored 0-based (HU + 1024, uint16).
"""
import sys
from pathlib import Path

import nibabel as nib
import numpy as np
from nibabel.streamlines import ArraySequence, Tractogram

N = 64
AFF = np.array([[2, 0, 0, -63], [0, 2, 0, -63], [0, 0, 2, -63], [0, 0, 0, 1]], dtype=float)

# Orientation case: array axes are permuted and flipped against RAS (x -> -y, y -> x, z -> -z),
# so a layer that is not reoriented the way NiiVue reorients it lands in the wrong place.
AFF_PERMUTED = np.array([[0, 2, 0, -63], [-2, 0, 0, 63], [0, 0, -2, 63], [0, 0, 0, 1]], dtype=float)

# 256^3 perf case (bench only): generated into the git-ignored .fixtures at test time, never committed.
AFF_256 = np.array([[0.5, 0, 0, -63.75], [0, 0.5, 0, -63.75], [0, 0, 0.5, -63.75], [0, 0, 0, 1]], dtype=float)
BIG_CASES = {"case-256": dict(centre=(38, 36, 34), radius=7.0, seed=11, affine=AFF_256, n=256, scalp=True)}

CASES = {
    # tumour centre (voxels), radius (voxels), RNG seed
    "case-a": dict(centre=(38, 36, 34), radius=7.0, seed=11),
    "case-b": dict(centre=(24, 40, 30), radius=5.0, seed=23),
    "case-c": dict(centre=(40, 22, 36), radius=7.0, seed=31, affine=AFF_PERMUTED),
    # Grid that is neither cubic nor a power of two (the empty-space bricks and mip levels must not care).
    "case-d": dict(centre=(38, 36, 34), radius=7.0, seed=47, crop=(61, 62, 57)),
}


# ct-cta: the same head with the skull removed (a bone-subtracted CTA, saved as cta.nii.gz so the filename says angiography).
CT_CASES = {
    "ct-a": dict(zero_based=False, seed=5),
    "ct-zero": dict(zero_based=True, seed=5),
    "ct-cta": dict(zero_based=False, seed=5, bone_free=True, fname="cta.nii.gz"),
}


def make_ct(out, zero_based, seed, n=N, affine=AFF, bone_free=False, fname="ct.nii.gz"):
    """Synthetic head CT (whole HU, int16; uint16 and +1024 when zero_based). A skin shell over a thin fat
    layer, a skull (cortical 1050 HU table, 520 HU diploe), brain at ~35 HU, CSF at ~8 HU, and a ring of
    contrast-filled vessels (~420 HU, 2 voxels radius) with branches inside the brain."""
    k = n / N
    rng = np.random.default_rng(seed)
    g = np.indices((n, n, n)).astype(np.float32)
    c = np.array([31.5 * k + (k - 1) / 2] * 3, dtype=np.float32).reshape(3, 1, 1, 1)
    semi = (np.array([26, 30, 24], dtype=np.float32) * k).reshape(3, 1, 1, 1)
    r = np.sqrt((((g - c) / semi) ** 2).sum(0))
    hu = np.full((n, n, n), -1000.0, np.float32)
    hu[r < 1.0] = 40.0                       # scalp / soft tissue
    hu[(r < 0.965) & (r >= 0.935)] = -90.0   # subcutaneous fat
    hu[(r < 0.92) & (r >= 0.78)] = 1050.0    # skull table
    hu[(r < 0.86) & (r >= 0.82)] = 520.0     # diploe
    if bone_free:
        hu[(r < 0.92) & (r >= 0.78)] = 40.0
    hu[r < 0.78] = 35.0                      # brain
    hu[r < 0.28] = 8.0                       # ventricles / CSF
    # Vessels: a ring (circle of Willis-like) plus three branches, tube radius ~2 voxels
    cc = np.array([31.5 * k + (k - 1) / 2] * 3, dtype=np.float32)
    th = np.linspace(0, 2 * np.pi, 160, endpoint=False)
    ring = np.stack([cc[0] + 9 * k * np.cos(th), cc[1] + 12 * k * np.sin(th), cc[2] - 6 * k + 0 * th], 1)
    pts = [ring]
    for a in (0.6, 2.4, 4.3):
        t = np.linspace(0, 1, 60)[:, None]
        start = np.array([cc[0] + 9 * k * np.cos(a), cc[1] + 12 * k * np.sin(a), cc[2] - 6 * k])
        end = start + np.array([np.cos(a) * 10 * k, np.sin(a) * 9 * k, 14 * k])
        pts.append(start + (end - start) * t + 1.5 * k * np.sin(3 * np.pi * t) * np.array([0, 0, 1]))
    P = np.concatenate(pts).astype(np.float32)
    ve = np.zeros((n, n, n), bool)
    for p in P:
        lo = np.maximum(np.floor(p - 3).astype(int), 0)
        hi = np.minimum(np.ceil(p + 4).astype(int), n)
        sub = g[:, lo[0]:hi[0], lo[1]:hi[1], lo[2]:hi[2]]
        d = np.sqrt(((sub - p.reshape(3, 1, 1, 1)) ** 2).sum(0))
        ve[lo[0]:hi[0], lo[1]:hi[1], lo[2]:hi[2]] |= d < 2.0 * k
    hu[ve & (r < 0.78)] = 420.0
    # Noise plus a slow gradient: a real CT has thousands of distinct values (a handful would read as a label map).
    hu += (rng.normal(0, 12, hu.shape).astype(np.float32) + 25 * np.sin(g[0] / (9 * k)) * np.cos(g[1] / (11 * k))) * (r < 1.0)
    arr = np.rint(hu)
    if zero_based:
        arr = (arr + 1024).clip(0, 65535).astype(np.uint16)
    else:
        arr = arr.astype(np.int16)
    out.mkdir(parents=True, exist_ok=True)
    nib.save(nib.Nifti1Image(arr, affine), str(out / fname))


def make_case(out, centre, radius, seed, affine=AFF, n=N, scalp=False, crop=None):
    """n scales the grid (same head in mm; 256 gives a 256^3 volume at half the voxel size).
    scalp adds a bright outer shell, as in a real T1 (rays saturate there, which sets the render cost).
    crop keeps only the first crop[i] voxels along each axis (same world positions, an odd-sized grid)."""
    k = n / N
    centre = tuple(c * k for c in centre)
    radius *= k
    rng = np.random.default_rng(seed)
    g = np.indices((n, n, n)).astype(np.float32)
    c = np.array([31.5 * k + (k - 1) / 2] * 3, dtype=np.float32).reshape(3, 1, 1, 1)
    semi = (np.array([26, 30, 24], dtype=np.float32) * k).reshape(3, 1, 1, 1)
    r = np.sqrt((((g - c) / semi) ** 2).sum(0))
    head = r < 1.0
    skull = head & (r > 0.9)
    scalp_shell = head & (r > 0.95) if scalp else np.zeros_like(head)
    skull &= ~scalp_shell
    brain = r <= 0.9

    d = np.sqrt(((g - np.array(centre, dtype=np.float32).reshape(3, 1, 1, 1)) ** 2).sum(0))
    necro = d < radius * 0.5
    enh = (d >= radius * 0.5) & (d < radius)
    oedema = (d >= radius) & (d < radius * 1.9) & brain

    t1 = np.zeros((n, n, n), np.float32)
    t1[brain] = 300
    t1[skull] = 120
    t1[scalp_shell] = 700
    t1 += (r < 0.45) * 40  # deep structures slightly brighter
    t1[oedema] = 240
    t1[enh] = 900
    t1[necro] = 120
    t1 += rng.normal(0, 8, t1.shape).astype(np.float32) * head

    fl = np.zeros((n, n, n), np.float32)
    fl[brain] = 250
    fl[skull] = 60
    fl[scalp_shell] = 500
    fl[oedema] = 800
    fl[enh | necro] = 500
    fl += rng.normal(0, 8, fl.shape).astype(np.float32) * head

    lab = np.zeros((n, n, n), np.uint8)
    lab[oedema] = 3
    lab[enh] = 2
    lab[necro] = 1

    # Brain mask: a sphere (12 voxels of the 64-grid, 24 mm) well inside the brain, smaller than the head (gate tests).
    sphere = (np.sqrt(((g - c) ** 2).sum(0)) <= 12 * k).astype(np.uint8)
    if crop:
        t1, fl, lab, sphere = (a[: crop[0], : crop[1], : crop[2]] for a in (t1, fl, lab, sphere))
    out.mkdir(parents=True, exist_ok=True)
    lesion = (lab == 1) | (lab == 2)  # binary mask (tumour core) for the binary-layer glass tests
    if crop:
        lesion = lesion[: crop[0], : crop[1], : crop[2]]
    for name, arr in (("t1c", t1), ("flair", fl), ("labels", lab), ("lesion", lesion.astype(np.uint8)), ("brainmask", sphere)):
        nib.save(nib.Nifti1Image(arr, affine), str(out / f"{name}.nii.gz"))

    # ~50 smooth streamlines arcing past the tumour (world mm)
    ctr_mm = affine[:3, :3] @ np.array(centre, float) + affine[:3, 3]
    t = np.linspace(0, 1, 40)
    lines = []
    for _ in range(50):
        off = rng.normal(0, 7, 3)
        bend = rng.uniform(10, 24)
        x = -50 + 100 * t + off[0]
        y = ctr_mm[1] + off[1] + bend * np.sin(np.pi * t)
        z = ctr_mm[2] + off[2] + 0.4 * bend * np.sin(2 * np.pi * t)
        lines.append(np.stack([x, y, z], 1).astype(np.float32))
    tg = Tractogram(streamlines=ArraySequence(lines), affine_to_rasmm=np.eye(4))
    nib.streamlines.save(tg, str(out / "bundle.tck"))

    # Glass surfaces (what /nifti-mesh returns), built analytically so the render
    # tests need no nii2mesh: one sphere per label and the head ellipsoid, in world mm.
    to_mm = lambda v: affine[:3, :3] @ np.asarray(v, float) + affine[:3, 3]
    write_ellipsoid(out / "glass-L1.obj", to_mm(centre), [radius * 0.5 * 2] * 3)
    write_ellipsoid(out / "glass-L2.obj", to_mm(centre), [radius * 2] * 3)
    write_ellipsoid(out / "glass-L3.obj", to_mm(centre), [radius * 1.9 * 2] * 3)
    write_ellipsoid(out / "glass-lesion.obj", to_mm(centre), [radius * 2] * 3)
    write_ellipsoid(out / "glass-head.obj", to_mm([31.5 * k + (k - 1) / 2] * 3), [26 * 2, 30 * 2, 24 * 2], n_lat=40, n_lon=64)


def write_ellipsoid(path, centre_mm, semi_mm, n_lat=28, n_lon=48):
    """Closed UV ellipsoid, outward-facing triangles, as a Wavefront OBJ."""
    verts = [centre_mm + np.array([0, 0, semi_mm[2]])]
    for i in range(1, n_lat):
        th = np.pi * i / n_lat
        for j in range(n_lon):
            ph = 2 * np.pi * j / n_lon
            verts.append(centre_mm + np.array([semi_mm[0] * np.sin(th) * np.cos(ph),
                                               semi_mm[1] * np.sin(th) * np.sin(ph),
                                               semi_mm[2] * np.cos(th)]))
    verts.append(centre_mm + np.array([0, 0, -semi_mm[2]]))
    south = len(verts) - 1
    ring = lambda i, j: 1 + (i - 1) * n_lon + (j % n_lon)
    faces = []
    for j in range(n_lon):
        faces.append((0, ring(1, j), ring(1, j + 1)))
    for i in range(1, n_lat - 1):
        for j in range(n_lon):
            a, b, c, d = ring(i, j), ring(i, j + 1), ring(i + 1, j + 1), ring(i + 1, j)
            faces += [(a, d, c), (a, c, b)]
    for j in range(n_lon):
        faces.append((south, ring(n_lat - 1, j + 1), ring(n_lat - 1, j)))
    lines = [f"v {x:.4f} {y:.4f} {z:.4f}" for x, y, z in verts]
    lines += [f"f {a + 1} {b + 1} {c + 1}" for a, b, c in faces]
    Path(path).write_text("\n".join(lines) + "\n")


if __name__ == "__main__":
    root = Path(sys.argv[1])
    for name, kw in (BIG_CASES if "--big" in sys.argv else CASES).items():
        make_case(root / name, **kw)
    if "--big" not in sys.argv:
        for name, kw in CT_CASES.items():
            make_ct(root / name, **kw)
    print(root)
