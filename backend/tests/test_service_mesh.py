"""Unit tests for app.services.mesh parsers, writers, converters and nii2mesh runner."""
import json
import subprocess
from types import SimpleNamespace

import numpy as np
import pytest

from app.services import mesh

V = np.array([[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1]], dtype=np.float32)
F = np.array([[0, 1, 2], [0, 1, 3], [0, 2, 3]], dtype=np.uint32)


# ----------------------------------------------------------- nii2mesh cmd

def test_nii2mesh_command_prefers_managed_tool(monkeypatch, tmp_path):
    exe = tmp_path / "src" / "nii2mesh"
    exe.parent.mkdir()
    exe.write_text("#!/bin/sh\n")
    exe.chmod(0o755)
    monkeypatch.setattr(mesh, "TOOL_PATHS", SimpleNamespace(installed_tool=lambda n: tmp_path))
    monkeypatch.setattr(mesh.shutil, "which", lambda n: "/path/nii2mesh")
    assert mesh._nii2mesh_command() == str(exe)
    exe.chmod(0o644)  # not executable -> PATH fallback
    assert mesh._nii2mesh_command() == "/path/nii2mesh"
    monkeypatch.setattr(mesh, "TOOL_PATHS", SimpleNamespace(installed_tool=lambda n: None))
    monkeypatch.setattr(mesh.shutil, "which", lambda n: None)
    assert mesh._nii2mesh_command() is None


def test_run_nii2mesh_not_installed(monkeypatch, tmp_path):
    monkeypatch.setattr(mesh, "_nii2mesh_command", lambda: None)
    assert mesh._run_nii2mesh_obj(tmp_path / "a.nii.gz", tmp_path) == (None, "nii2mesh not installed")


def test_run_nii2mesh_success_argv(monkeypatch, fake_exec, tmp_path):
    monkeypatch.setattr(mesh, "_nii2mesh_command", lambda: "/bin/nii2mesh")
    out = tmp_path / "seg.obj"
    fake_exec.script("nii2mesh", creates=[out])
    obj, err = mesh._run_nii2mesh_obj(tmp_path / "seg.nii.gz", tmp_path)
    assert (obj, err) == (out, "")
    mr = fake_exec.assert_called("mrconvert").cmd
    assert mr[-2:] == ["-datatype", "int16"] and mr[2].endswith("seg_int16.nii.gz")
    n2m = fake_exec.assert_called("/bin/nii2mesh").cmd
    assert n2m[2:] == ["-i", "m", "-l", "0", "-r", "0.15", "-s", "20", str(out)]


def test_run_nii2mesh_preserves_float32_for_non_integer_maps(monkeypatch, fake_exec, tmp_path):
    import nibabel as nib
    monkeypatch.setattr(mesh, "_nii2mesh_command", lambda: "/bin/nii2mesh")
    fa_path = tmp_path / "scalar_fa.nii.gz"
    nib.save(nib.Nifti1Image(np.array([[[0.25, 0.75]]], dtype=np.float32), np.eye(4)), str(fa_path))
    mask_path = tmp_path / "mask.nii.gz"
    nib.save(nib.Nifti1Image(np.array([[[0.0, 1.0]]], dtype=np.float32), np.eye(4)), str(mask_path))
    assert mesh.is_float_map(str(fa_path)) is True
    assert mesh.is_float_map(str(mask_path)) is False
    out = tmp_path / "scalar_fa.obj"
    fake_exec.script("nii2mesh", creates=[out])
    obj, err = mesh._run_nii2mesh_obj(fa_path, tmp_path)
    assert (obj, err) == (out, "")
    mr = fake_exec.assert_called("mrconvert").cmd
    assert mr[-2:] == ["-datatype", "float32"] and mr[2].endswith("scalar_fa_float32.nii.gz")


def test_run_nii2mesh_no_output(monkeypatch, fake_exec, tmp_path):
    monkeypatch.setattr(mesh, "_nii2mesh_command", lambda: "/bin/nii2mesh")
    assert mesh._run_nii2mesh_obj(tmp_path / "seg.nii", tmp_path) == (None, "nii2mesh produced no output")


@pytest.mark.parametrize("fail_on,exc,msg", [
    ("mrconvert", subprocess.TimeoutExpired("x", 1), "mrconvert timed out"),
    ("mrconvert", subprocess.CalledProcessError(1, "x", stderr="bad\n"), "mrconvert failed: bad"),
    ("nii2mesh", subprocess.TimeoutExpired("x", 1), "nii2mesh timed out"),
    ("nii2mesh", subprocess.CalledProcessError(1, "x", stderr="oops"), "nii2mesh failed: oops"),
])
def test_run_nii2mesh_error_paths(monkeypatch, tmp_path, fail_on, exc, msg):
    monkeypatch.setattr(mesh, "_nii2mesh_command", lambda: "/bin/nii2mesh")
    work = tmp_path / "work"
    work.mkdir()

    def run(argv, **kw):
        if fail_on in argv[0]:
            raise exc
        return SimpleNamespace(returncode=0)
    monkeypatch.setattr(mesh.subprocess, "run", run)
    obj, err = mesh._run_nii2mesh_obj(tmp_path / "s.mgz", work)
    assert obj is None and err == msg
    assert work.exists()  # caller-owned work dir is never removed


def test_run_nii2mesh_timeout_cleans_own_files_only(monkeypatch, tmp_path):
    monkeypatch.setattr(mesh, "_nii2mesh_command", lambda: "/bin/nii2mesh")
    work = tmp_path / "work"
    work.mkdir()
    (work / "keep.txt").write_text("x")

    def run(argv, **kw):
        if "mrconvert" in argv[0]:
            (work / "s_int16.nii.gz").write_text("t")
            return SimpleNamespace(returncode=0)
        (work / "s.obj").write_text("partial")
        raise subprocess.TimeoutExpired("x", 1)
    monkeypatch.setattr(mesh.subprocess, "run", run)
    assert mesh._run_nii2mesh_obj(tmp_path / "s.mgz", work) == (None, "nii2mesh timed out")
    assert sorted(p.name for p in work.iterdir()) == ["keep.txt"]


# ----------------------------------------------------------------- parsers

def test_parse_ply_ascii_with_quad(tmp_path):
    p = tmp_path / "a.ply"
    p.write_text(
        "ply\nformat ascii 1.0\nelement vertex 4\nproperty float x\nproperty float y\nproperty float z\n"
        "element face 2\nproperty list uchar int vertex_indices\nend_header\n"
        "0 0 0\n1 0 0\n1 1 0\n0 1 0\n4 0 1 2 3\n2 0 1\n"
    )
    v, f = mesh._parse_ply_mesh(p)
    assert v.shape == (4, 3)
    assert f.tolist() == [[0, 1, 2], [0, 2, 3]]  # quad fan-triangulated, degenerate skipped


@pytest.mark.parametrize("fmt", ["binary_little_endian", "binary_big_endian"])
def test_parse_ply_binary_roundtrip(tmp_path, fmt):
    endian = "<" if fmt == "binary_little_endian" else ">"
    p = tmp_path / "b.ply"
    head = (f"ply\nformat {fmt} 1.0\nelement vertex 4\nproperty float x\nproperty float y\nproperty float z\n"
            "element face 2\nproperty list uchar int vertex_indices\nend_header\n").encode()
    body = V.astype(endian + "f4").tobytes()
    body += bytes([3]) + np.array([0, 1, 2], dtype=endian + "i4").tobytes()
    body += bytes([2]) + np.array([0, 1], dtype=endian + "i4").tobytes()  # skipped
    p.write_bytes(head + body)
    v, f = mesh._parse_ply_mesh(p)
    assert np.allclose(v, V) and f.tolist() == [[0, 1, 2]]


def test_parse_ply_errors(tmp_path):
    p = tmp_path / "x.ply"
    p.write_bytes(b"ply\nformat ascii 1.0\n")
    with pytest.raises(ValueError, match="end_header"):
        mesh._parse_ply_mesh(p)
    p.write_bytes(b"ply\nend_header")
    with pytest.raises(ValueError, match="not terminated"):
        mesh._parse_ply_mesh(p)


def test_stl_binary_write_and_parse_roundtrip(tmp_path):
    p = tmp_path / "m.stl"
    mesh._write_stl_binary(p, V, F)
    v, f = mesh._parse_stl_mesh(p)
    assert v.shape[0] == 4 and f.shape == (3, 3)
    assert {tuple(x) for x in v.tolist()} == {tuple(x) for x in V.tolist()}


def test_stl_binary_short_and_truncated(tmp_path):
    p = tmp_path / "s.stl"
    p.write_bytes(b"\0" * 10)
    v, f = mesh._parse_stl_mesh(p)
    assert v.shape == (0, 3) and f.shape == (0, 3)
    good = tmp_path / "g.stl"
    mesh._write_stl_binary(good, V, F)
    p.write_bytes(good.read_bytes()[:-60])  # header claims 3 facets, fewer present
    v, f = mesh._parse_stl_mesh(p)
    assert f.shape[0] < 3


def test_stl_ascii(tmp_path):
    p = tmp_path / "a.stl"
    p.write_text(
        "solid t\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\n"
        "endloop\nendfacet\nfacet normal 0 0 1\nouter loop\nvertex 1 0 0\nvertex 0 1 0\nvertex 1 1 0\n"
        "endloop\nendfacet\nendsolid\n"
    )
    v, f = mesh._parse_stl_mesh(p)
    assert v.shape[0] == 4 and f.shape == (2, 3)


def test_parse_obj_handles_slashes_negative_and_bad_lines(tmp_path):
    p = tmp_path / "a.obj"
    p.write_text(
        "v 0 0 0\nv 1 0 0\nv 0 1 0\nv 1 1 0\nv bad\nv 1 2\n"
        "f 1/1/1 2/2/2 3/3/3\nf -4 -3 -1 -2\nf 1 1 2\nf x y z\n"
    )
    v, f = mesh._parse_obj_mesh(p)
    assert v.shape == (4, 3)
    assert [0, 1, 2] in f.tolist()
    assert all(len(set(t)) == 3 for t in f.tolist())  # degenerate removed


def test_parse_any_mesh_dispatch(tmp_path):
    stl = tmp_path / "m.STL"
    mesh._write_stl_binary(stl, V, F)
    assert mesh._parse_any_mesh(stl)[1].shape == (3, 3)
    ply = tmp_path / "m.ply"
    mesh._write_ply_binary(ply, V, F)
    assert mesh._parse_any_mesh(ply)[1].tolist() == F.tolist()
    obj = tmp_path / "m.vtk"
    obj.write_text("v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n")
    assert mesh._parse_any_mesh(obj)[1].tolist() == [[0, 1, 2]]


def test_flip_mesh_xy_does_not_mutate():
    out = mesh._flip_mesh_xy(V)
    assert out[1].tolist() == [-1, -0, 0] and V[1, 0] == 1
    assert (out[:, 2] == V[:, 2]).all()


def test_write_gltf_embedded(tmp_path):
    p = tmp_path / "m.gltf"
    mesh._write_gltf_embedded(p, V, F)
    g = json.loads(p.read_text())
    assert g["accessors"][0]["count"] == 4 and g["accessors"][2]["count"] == 9
    assert g["buffers"][0]["uri"].startswith("data:application/octet-stream;base64,")


# ------------------------------------------------------- _convert_mesh_file

def _obj(tmp_path, name="m.obj"):
    p = tmp_path / name
    p.write_text("".join(f"v {x} {y} {z}\n" for x, y, z in V) + "".join(f"f {a+1} {b+1} {c+1}\n" for a, b, c in F))
    return p


@pytest.mark.parametrize("fmt", ["stl", "ply", "gltf", "obj"])
def test_convert_obj_to_each_format_flips_xy(tmp_path, fmt):
    src = _obj(tmp_path)
    out = tmp_path / f"out.{fmt}"
    assert mesh._convert_mesh_file(src, fmt, out) == out
    assert out.exists()
    if fmt != "gltf":
        v, f = mesh._parse_any_mesh(out)
        assert f.shape[0] == 3
        assert np.allclose(sorted(v[:, 0]), sorted(-V[:, 0]))


def test_convert_ply_source_to_obj_and_stl(tmp_path):
    src = tmp_path / "m.ply"
    mesh._write_ply_binary(src, V, F)
    out = tmp_path / "o.obj"
    mesh._convert_mesh_file(src, "obj", out)
    assert out.read_text().count("\nf ") + out.read_text().startswith("f ") >= 3
    out2 = tmp_path / "o.stl"
    mesh._convert_mesh_file(src, "STL", out2)
    assert out2.stat().st_size == 84 + 50 * 3


def test_convert_same_format_fast_path_and_unparseable_fallback(tmp_path):
    src = tmp_path / "m.stl"
    mesh._write_stl_binary(src, V, F)
    out = tmp_path / "o.stl"
    mesh._convert_mesh_file(src, "stl", out)
    assert mesh._parse_any_mesh(out)[0].shape[0] == 4
    empty = tmp_path / "e.ply"
    empty.write_bytes(b"garbage")
    out2 = tmp_path / "copy.ply"
    mesh._convert_mesh_file(empty, "ply", out2)  # parse fails -> raw copy
    assert out2.read_bytes() == b"garbage"
    # other format fast path (e.g. .gltf -> gltf with parser failure) copies
    g = tmp_path / "g.gltf"
    g.write_text("{}")
    out3 = tmp_path / "g2.gltf"
    mesh._convert_mesh_file(g, "gltf", out3)
    assert out3.read_text() == "{}"


def test_convert_errors(tmp_path):
    empty = tmp_path / "e.obj"
    empty.write_text("# nothing\n")
    out = tmp_path / "o.stl"
    with pytest.raises(ValueError, match="no geometry"):
        mesh._convert_mesh_file(empty, "stl", out)
    with pytest.raises(ValueError, match="Unsupported"):
        mesh._convert_mesh_file(_obj(tmp_path), "fbx", tmp_path / "o.fbx")
