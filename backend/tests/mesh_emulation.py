"""Emulation of mrconvert / nii2mesh / mrcalc / Slicer on top of ``fake_exec``.

Shared by test_routes_mesh_viewer.py and test_routes_scene_export.py. The
emulated tools do real work on the generated data so tests can check results:

* mrconvert: copies input to output
* mrcalc:    binary mask arithmetic (``== idx`` and ``| prev``) as uint8 NIfTI
* nii2mesh:  writes the axis-aligned box (8 vertices, 12 triangles) around the
             non-zero voxels; OBJ or ascii PLY by output suffix
* Slicer:    writes ``<desc>.dcm`` into each output dir named in the script
"""
import re
import shutil
import subprocess
from pathlib import Path

import nibabel as nib
import numpy as np

_TRIS = [(0, 2, 1), (0, 3, 2), (4, 5, 6), (4, 6, 7), (0, 1, 5), (0, 5, 4),
         (1, 2, 6), (1, 6, 5), (2, 3, 7), (2, 7, 6), (3, 0, 4), (3, 4, 7)]


def box_vertices(lo, hi):
    (x0, y0, z0), (x1, y1, z1) = lo, hi
    return [(x0, y0, z0), (x1, y0, z0), (x1, y1, z0), (x0, y1, z0),
            (x0, y0, z1), (x1, y0, z1), (x1, y1, z1), (x0, y1, z1)]


def write_box_mesh(out, lo, hi):
    out = Path(out)
    verts = box_vertices(lo, hi)
    if out.name.endswith(".ply"):
        lines = ["ply", "format ascii 1.0", f"element vertex {len(verts)}",
                 "property float x", "property float y", "property float z",
                 f"element face {len(_TRIS)}", "property list uchar int vertex_indices", "end_header"]
        lines += [f"{x} {y} {z}" for x, y, z in verts]
        lines += [f"3 {a} {b} {c}" for a, b, c in _TRIS]
    else:
        lines = [f"v {x} {y} {z}" for x, y, z in verts]
        lines += [f"f {a + 1} {b + 1} {c + 1}" for a, b, c in _TRIS]
    out.write_text("\n".join(lines) + "\n")


def mask_bbox(path):
    """(lo, hi) voxel bbox of non-zero voxels (hi exclusive), or None."""
    data = np.asarray(nib.load(str(path)).dataobj)
    idx = np.argwhere(data != 0)
    if idx.size == 0:
        return None
    return tuple(int(v) for v in idx.min(axis=0)), tuple(int(v) + 1 for v in idx.max(axis=0))


def install(fake_exec, monkeypatch):
    """Wrap the already-faked subprocess.run; make nii2mesh resolvable via PATH."""
    from app.services import mesh as mesh_service

    monkeypatch.setattr(type(mesh_service.TOOL_PATHS), "installed_tool", lambda self, name: None)
    from app.services import tract_export
    monkeypatch.setattr(tract_export, "_find_slicer_executable", lambda: None)
    for t in ("mrconvert", "nii2mesh", "mrcalc"):
        fake_exec.which_missing.discard(t)
    fake_exec.timeouts = set()
    base_run = subprocess.run

    def run(args, *a, **kw):
        res = base_run(args, *a, **kw)  # records the call; raises on check=True failure
        name = Path(str(args[0])).name
        if name in fake_exec.timeouts:
            raise subprocess.TimeoutExpired(args, 1)
        if res.returncode != 0:
            return res
        args = [str(x) for x in args]
        if name == "mrconvert":
            shutil.copyfile(args[1], args[2])
        elif name == "mrcalc":
            out = args[args.index("-force") - 1]
            if args[-1] == "uint8" and "-or" in args:
                prev, tgt, idx = args[1], args[2], int(args[3])
                m = np.asarray(nib.load(prev).dataobj).astype(bool) | (np.asarray(nib.load(tgt).dataobj) == idx)
                aff = nib.load(tgt).affine
            else:
                tgt, idx = args[1], int(args[2])
                m = np.asarray(nib.load(tgt).dataobj) == idx
                aff = nib.load(tgt).affine
            nib.save(nib.Nifti1Image(m.astype(np.uint8), aff), out)
        elif name == "nii2mesh":
            if getattr(fake_exec, "skip_mesh_output", False) or Path(args[1]).name in getattr(fake_exec, "skip_inputs", ()):
                return res
            box = None
            try:
                box = mask_bbox(args[1])
                if box is not None:  # cropped inputs carry their offset in the affine (translation-only in tests)
                    t = np.rint(nib.load(args[1]).affine[:3, 3]).astype(int)
                    box = tuple(tuple(int(a) + int(b) for a, b in zip(corner, t)) for corner in box)
                loaded = True
            except Exception:
                loaded = False
            if not loaded:
                write_box_mesh(args[-1], (0, 0, 0), (1, 1, 1))
            elif box is None:
                Path(args[-1]).write_text("")
            else:
                write_box_mesh(args[-1], *box)
        elif name == "Slicer":
            script = Path(args[args.index("--python-script") + 1]).read_text()
            for _nifti, out_dir, desc, _n in re.findall(r'\("([^"]+)", "([^"]+)", "([^"]+)", (\d+)\)', script):
                Path(out_dir).mkdir(parents=True, exist_ok=True)
                (Path(out_dir) / f"{desc}.dcm").write_bytes(b"DICM")
        elif name == "tckconvert":
            Path(args[2]).write_bytes(b"# vtk DataFile")
        elif name == "scil_tractogram_to_volume.py":
            nib.save(nib.Nifti1Image(np.ones((2, 2, 2), np.uint8), np.eye(4)), args[3])
        return res

    monkeypatch.setattr(subprocess, "run", run)
    return fake_exec


def enable_slicer(monkeypatch):
    from app.services import tract_export
    monkeypatch.setattr(tract_export, "_find_slicer_executable", lambda: "/fake/bin/Slicer")


def parse_obj(text):
    v = [tuple(map(float, ln.split()[1:4])) for ln in text.splitlines() if ln.startswith("v ")]
    f = [tuple(int(t.split("/")[0]) - 1 for t in ln.split()[1:4]) for ln in text.splitlines() if ln.startswith("f ")]
    return np.array(v).reshape(-1, 3), np.array(f).reshape(-1, 3)
