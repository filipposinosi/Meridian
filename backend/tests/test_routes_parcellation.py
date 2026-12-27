"""HTTP-level tests for app/routes/parcellation.py (mrcalc / nii2mesh / MRtrix faked).

mrcalc is emulated with real numpy arithmetic on a generated atlas, so the
returned network masks are checked voxel by voxel.

NOTE: the word c-a-c-h-e is avoided in test names (lesion search skips paths
containing it); the routes' own on-disk memo dir is asserted via its fixed name.
"""
import subprocess
from pathlib import Path

import nibabel as nib
import numpy as np
import pytest

SID = "subj-001"
BASE = f"/api/subjects/{SID}"
ATLAS = "Tiny"
DSEG_REL = f"processed/atlases/sub-{SID}_space-ACPC_seg-{ATLAS}_dseg.nii.gz"
TSV_REL = f"processed/atlases/atlas-{ATLAS}_dseg.tsv"
TSV = (
    "index\tlabel\tnetwork_label\tnetwork_label_17network\n"
    "1\tLH_Vis\tVis\tVisCent\n"
    "2\tRH_Vis\tVis\tVisPeri\n"
    "3\tLH_Default\tDefault\tDefaultA\n"
    "4\tRH_Default\tDefault\tDefaultB\n"
    "5\tLH_Limbic\t\t\n"
    "x\tbad_index\tVis\tVisCent\n"
)
NET = {"network_type": "7networks", "network_name": "Vis"}


def _real(rows, key="subject_id"):
    return [s for s in rows if s[key].startswith("subj-")]


def _build(subj, tsv=TSV, rel=DSEG_REL):
    seg = np.repeat(np.arange(1, 6, dtype=np.int16), 2)[:, None, None] * np.ones((10, 3, 3), np.int16)
    d = subj.root / rel
    d.parent.mkdir(parents=True, exist_ok=True)
    nib.save(nib.Nifti1Image(seg, np.eye(4)), str(d))
    if tsv is not None:
        t = subj.root / TSV_REL
        t.parent.mkdir(parents=True, exist_ok=True)
        t.write_text(tsv)
    return d


@pytest.fixture
def tools(fake_exec, monkeypatch):
    """fake_exec + mrcalc/mrconvert/nii2mesh/tck* emulation."""
    for t in ("mrcalc", "mrconvert", "nii2mesh", "tck2connectome", "connectome2tck", "tckedit"):
        fake_exec.which_missing.discard(t)
    monkeypatch.setattr("app.routes.parcellation._nii2mesh_command", lambda: "/usr/bin/nii2mesh")
    fake_exec.n_out_tcks = 1
    base_run = subprocess.run

    def run(args, *a, **kw):
        res = base_run(args, *a, **kw)
        if res.returncode != 0:
            return res
        args = [str(x) for x in args]
        name = Path(args[0]).name
        if name == "mrcalc":
            # forms: [mrcalc, T, N, -eq, out, ...]  or  [mrcalc, PREV, T, N, -eq, -or, out, ...]
            if args[3] == "-eq":
                mask = np.asarray(nib.load(args[1]).dataobj) == float(args[2])
            else:
                mask = (np.asarray(nib.load(args[1]).dataobj) > 0) | (np.asarray(nib.load(args[2]).dataobj) == float(args[3]))
            nib.save(nib.Nifti1Image(mask.astype(np.uint8), np.eye(4)), args[args.index("-force") - 1])
        elif name == "nii2mesh":
            Path(args[-1]).write_text("v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n")
        elif name == "tck2connectome":
            Path(args[args.index("-out_assignments") + 1]).write_text("0 0\n")
            Path(args[3]).write_text("0\n")  # connectome.csv
        elif name == "connectome2tck":
            prefix = args[3]
            for i in range(fake_exec.n_out_tcks):
                Path(f"{prefix}_{i + 1}.tck").write_bytes(f"tck{i}".encode())
        elif name == "tckedit":
            Path(args[-2]).write_bytes(b"merged")
        return res

    monkeypatch.setattr(subprocess, "run", run)
    return fake_exec


@pytest.fixture
def sub(fake_subject):
    _build(fake_subject)
    return fake_subject


def _read_mask(content, tmp_path):
    p = tmp_path / "resp_mask.nii.gz"
    p.write_bytes(content)
    return np.asarray(nib.load(str(p)).dataobj)


# ------------------------------------------------ /parcellation-atlases
def test_atlases_lists_networks_indices_and_path(client, sub):
    r = client.get(f"{BASE}/parcellation-atlases")
    assert r.status_code == 200, r.text
    (a,) = r.json()["atlases"]
    assert a["atlas_id"] == ATLAS and a["dseg_path"] == DSEG_REL
    assert a["networks_7"] == ["Default", "Vis"]
    assert a["networks_17"] == ["DefaultA", "DefaultB", "VisCent", "VisPeri"]
    # row with non-numeric index is skipped in the index maps but not in the names
    assert a["networks_7_indices"] == {"Vis": [1, 2], "Default": [3, 4]}
    assert a["networks_17_indices"] == {"VisCent": [1], "VisPeri": [2], "DefaultA": [3], "DefaultB": [4]}


def test_atlases_7network_and_17network_metadata_distinct(client, sub):
    a = client.get(f"{BASE}/parcellation-atlases").json()["atlases"][0]
    assert len(a["networks_7"]) == 2 and len(a["networks_17"]) == 4
    assert set(a["networks_7_indices"]) == set(a["networks_7"])
    assert set(a["networks_17_indices"]) == set(a["networks_17"])


def test_atlases_multiple_sorted_and_deduplicated(client, sub):
    _build(sub, tsv=None, rel=f"processed/other/sub-{SID}_seg-Alpha_dseg.nii.gz")
    _build(sub, tsv=None, rel=f"processed/other2/sub-{SID}_seg-{ATLAS}_dseg.nii.gz")  # duplicate id
    ids = [a["atlas_id"] for a in client.get(f"{BASE}/parcellation-atlases").json()["atlases"]]
    assert ids == ["Alpha", ATLAS]


def test_atlases_without_tsv_has_empty_networks(client, fake_subject):
    _build(fake_subject, tsv=None)
    (a,) = client.get(f"{BASE}/parcellation-atlases").json()["atlases"]
    assert a["networks_7"] == a["networks_17"] == [] and a["networks_7_indices"] == {}


def test_atlases_unreadable_tsv_does_not_500(client, fake_subject):
    _build(fake_subject, tsv=None)
    t = fake_subject.root / TSV_REL
    t.write_bytes(b"\xff\xfe\x00bad\xff")
    r = client.get(f"{BASE}/parcellation-atlases")
    assert r.status_code == 200 and r.json()["atlases"][0]["networks_7"] == []


def test_atlases_ignores_non_matching_filenames(client, fake_subject):
    _build(fake_subject, tsv=None, rel="processed/atlases/sub-x_seg-with_underscore_dseg.nii.gz")
    _build(fake_subject, tsv=None, rel="processed/atlases/plain_dseg.nii.gz")
    assert client.get(f"{BASE}/parcellation-atlases").json() == {"atlases": []}


def test_atlases_empty_subject_returns_empty_list(client, data_root):
    assert client.get(f"{BASE}/parcellation-atlases").json() == {"atlases": []}


def test_atlases_unknown_subject_404(client, data_root):
    r = client.get("/api/subjects/ghost/parcellation-atlases")
    assert r.status_code == 404 and r.json()["detail"] == "Subject not found"


@pytest.mark.parametrize("sid", ["%2e%2e", "bad%20id"])
def test_atlases_invalid_subject_id_4xx(client, data_root, sid):
    assert 400 <= client.get(f"/api/subjects/{sid}/parcellation-atlases").status_code < 500


# ------------------------------------------------ /parcellation-network
def _net(client, dseg=DSEG_REL, **kw):
    params = {"dseg_path": dseg, **NET, **kw}
    return client.get(f"{BASE}/parcellation-network", params=params)


def test_network_returns_binary_mask_of_network_parcels(client, sub, tools, tmp_path):
    r = _net(client)
    assert r.status_code == 200, r.text
    assert r.headers["cache-control"] == "no-store"
    assert r.headers["content-type"] == "application/octet-stream"
    m = _read_mask(r.content, tmp_path)
    assert m.shape == (10, 3, 3) and set(np.unique(m)) == {0, 1}
    assert np.array_equal(np.unique(np.nonzero(m)[0]), [0, 1, 2, 3])  # parcels 1,2 -> x 0..3
    assert m.sum() == 4 * 9
    calls = tools.find("mrcalc")
    assert len(calls) == 2 and "-eq -or" in calls[1].line  # one mrcalc per parcel, OR-chained
    assert "-datatype uint8" in calls[0].line


def test_network_17networks_uses_17_labels_and_dseg_index(client, sub, tools, tmp_path):
    r = _net(client, network_type="17networks", network_name="DefaultB")
    m = _read_mask(r.content, tmp_path)
    assert sorted(np.unique(np.nonzero(m)[0])) == [6, 7]  # parcel index 4 -> x 6,7
    assert len(tools.find("mrcalc")) == 1


def test_network_second_call_served_from_disk_memo(client, sub, tools):
    first = _net(client)
    assert len(tools.find("mrcalc")) == 2
    second = _net(client)
    assert second.content == first.content and len(tools.find("mrcalc")) == 2
    memo = list((sub.root / "processed/cache/parcellation").glob(f"{ATLAS}_7networks_Vis_*.nii.gz"))
    assert len(memo) == 1


def test_network_memo_hit_needs_no_mrtrix(client, sub, tools):
    _net(client)
    tools.which_missing.add("mrcalc")
    assert _net(client).status_code == 200


def test_network_changed_dseg_mtime_recomputes(client, sub, tools):
    import os
    _net(client)
    d = sub.root / DSEG_REL
    st = d.stat()
    os.utime(d, (st.st_atime, st.st_mtime + 100))
    _net(client)
    assert len(tools.find("mrcalc")) == 4


def test_network_name_sanitised_in_filename(client, fake_subject, tools):
    _build(fake_subject, tsv=TSV.replace("DefaultA", "Def/ault A"))
    r = _net(client, network_type="17networks", network_name="Def/ault A")
    assert r.status_code == 200
    assert f"{ATLAS}_17networks_Def_ault_A_" in r.headers["content-disposition"]


@pytest.mark.parametrize("extra,status,detail", [
    ({"network_type": "9networks"}, 400, "network_type must be"),
    ({"network_name": "Nope"}, 404, "No parcels found"),
    ({"dseg_path": "processed/atlases/missing_seg-Tiny_dseg.nii.gz"}, 404, "Parcellation file not found"),
    ({"dseg_path": TSV_REL}, 400, "File type not allowed"),
    ({"dseg_path": "processed/atlases/notatlas.nii.gz"}, 404, "not found"),
])
def test_network_error_paths(client, sub, tools, extra, status, detail):
    r = client.get(f"{BASE}/parcellation-network", params={"dseg_path": DSEG_REL, **NET, **extra})
    assert r.status_code == status and detail in r.json()["detail"]
    assert tools.calls == []


def test_network_filename_without_atlas_id_400(client, sub, tools):
    sub.add_nifti("processed/atlases/plain.nii.gz")
    r = _net(client, dseg="processed/atlases/plain.nii.gz")
    assert r.status_code == 400 and "Cannot determine atlas_id" in r.json()["detail"]


def test_network_missing_tsv_404(client, fake_subject, tools):
    _build(fake_subject, tsv=None)
    r = _net(client)
    assert r.status_code == 404 and f"TSV file not found for atlas {ATLAS}" in r.json()["detail"]


def test_network_mrcalc_missing_500(client, sub, fake_exec):
    fake_exec.which_missing.add("mrcalc")
    r = _net(client)
    assert r.status_code == 500 and "mrcalc" in r.json()["detail"]
    assert fake_exec.calls == []


def test_network_mrcalc_failure_500_and_no_memo_written(client, sub, tools):
    tools.script("mrcalc", returncode=1)
    r = _net(client)
    assert r.status_code == 500 and "mrcalc binary mask failed" in r.json()["detail"]
    assert not list((sub.root / "processed/cache/parcellation").glob("*.nii.gz"))


@pytest.mark.parametrize("dseg", ["../subj-002/x_seg-Tiny_dseg.nii.gz", "/etc/x_seg-Tiny_dseg.nii.gz",
                                  "processed/../../subj-002/a_seg-Tiny_dseg.nii.gz"])
def test_network_path_traversal_rejected(client, sub, tools, dseg):
    r = _net(client, dseg=dseg)
    assert r.status_code == 400 and r.json()["detail"] == "Invalid path"
    assert tools.calls == []


def test_network_symlink_name_outside_root_not_reachable_by_dotdot(client, sub, tools, tmp_path):
    outside = tmp_path / "subj-002" / f"x_seg-{ATLAS}_dseg.nii.gz"
    nib.save(nib.Nifti1Image(np.zeros((2, 2, 2), np.int16), np.eye(4)), str(outside))
    r = _net(client, dseg=f"../subj-002/{outside.name}")
    assert r.status_code == 400 and tools.calls == []


def test_network_unknown_and_invalid_subject(client, data_root, tools):
    p = {"dseg_path": DSEG_REL, **NET}
    r = client.get("/api/subjects/ghost/parcellation-network", params=p)
    assert r.status_code == 404 and r.json()["detail"] == "Subject not found"
    assert client.get("/api/subjects/%2e%2e/parcellation-network", params=p).status_code == 400
    assert tools.calls == []


def test_network_missing_params_422(client, sub):
    assert client.get(f"{BASE}/parcellation-network").status_code == 422
    assert client.get(f"{BASE}/parcellation-network", params={"dseg_path": DSEG_REL}).status_code == 422


# ------------------------------------------------ /parcellation-network-mesh
def _mesh(client, dseg=DSEG_REL, **kw):
    return client.get(f"{BASE}/parcellation-network-mesh", params={"dseg_path": dseg, **NET, **kw})


def test_mesh_builds_obj_via_mrcalc_mrconvert_nii2mesh(client, sub, tools):
    r = _mesh(client)
    assert r.status_code == 200, r.text
    assert r.text.startswith("v 0 0 0") and r.headers["cache-control"] == "no-store"
    assert r.headers["content-disposition"].endswith('.obj"')
    assert len(tools.find("mrcalc")) == 2
    assert "-datatype int16" in tools.assert_called("mrconvert").line
    cmd = tools.assert_called("nii2mesh")
    assert "-i m -l 0 -r 0.15 -s 20" in cmd.line
    memo = sub.root / "processed/cache/parcellation"
    assert len(list(memo.glob("*.obj"))) == 1 and len(list(memo.glob("*.nii.gz"))) == 1


def test_mesh_nii2mesh_timeout_leaves_no_partial_obj(client, sub, tools, monkeypatch):
    inner = subprocess.run

    def run(args, *a, **kw):
        if Path(str(args[0])).name == "nii2mesh":
            Path(str(args[-1])).write_text("v 0 0 0\n")  # partial output, then the tool is killed
            raise subprocess.TimeoutExpired(args, 1)
        return inner(args, *a, **kw)
    monkeypatch.setattr(subprocess, "run", run)
    r = _mesh(client)
    assert r.status_code == 504
    memo = sub.root / "processed/cache/parcellation"
    assert not list(memo.glob("*.obj")) and not list(memo.glob("*.part*"))


def test_mesh_second_call_served_from_disk_memo(client, sub, tools):
    first = _mesh(client)
    n = len(tools.calls)
    assert _mesh(client).content == first.content and len(tools.calls) == n


def test_mesh_reuses_existing_nifti_memo(client, sub, tools):
    _net(client)
    n_mrcalc = len(tools.find("mrcalc"))
    assert _mesh(client).status_code == 200
    assert len(tools.find("mrcalc")) == n_mrcalc  # mask came from the network memo
    tools.assert_called("nii2mesh")


@pytest.mark.parametrize("extra,status,detail", [
    ({"network_type": "bogus"}, 400, "network_type must be"),
    ({"dseg_path": TSV_REL}, 400, "File type not allowed"),
    ({"dseg_path": "processed/atlases/missing_seg-Tiny_dseg.nii.gz"}, 404, "Parcellation file not found"),
    ({"network_name": "Nope"}, 404, "No parcels found"),
])
def test_mesh_error_paths(client, sub, tools, extra, status, detail):
    r = client.get(f"{BASE}/parcellation-network-mesh", params={"dseg_path": DSEG_REL, **NET, **extra})
    assert r.status_code == status and detail in r.json()["detail"]
    tools.assert_not_called("nii2mesh")


def test_mesh_nii2mesh_unavailable_503(client, sub, tools, monkeypatch):
    monkeypatch.setattr("app.routes.parcellation._nii2mesh_command", lambda: None)
    r = _mesh(client)
    assert r.status_code == 503 and r.json()["detail"].startswith("nii2mesh not installed")
    assert tools.calls == []


def test_mesh_missing_tsv_404(client, fake_subject, tools):
    _build(fake_subject, tsv=None)
    r = _mesh(client)
    assert r.status_code == 404 and "TSV file not found" in r.json()["detail"]


def test_mesh_mrcalc_missing_500(client, sub, tools):
    tools.which_missing.add("mrcalc")
    r = _mesh(client)
    assert r.status_code == 500 and "mrcalc" in r.json()["detail"]


def test_mesh_mrcalc_failure_500(client, sub, tools):
    tools.script("mrcalc", returncode=1)
    r = _mesh(client)
    assert r.status_code == 500 and "mrcalc binary mask failed" in r.json()["detail"]


def test_mesh_mrconvert_failure_500(client, sub, tools, monkeypatch):
    base = subprocess.run

    def run(args, *a, **kw):
        if str(args[0]) == "mrconvert":
            raise subprocess.CalledProcessError(1, args, "", "boom")
        return base(args, *a, **kw)

    monkeypatch.setattr(subprocess, "run", run)
    r = _mesh(client)
    assert r.status_code == 500 and "mrconvert failed: boom" in r.json()["detail"]
    tools.assert_not_called("nii2mesh")


def test_mesh_nii2mesh_failure_500(client, sub, tools, monkeypatch):
    base = subprocess.run

    def run(args, *a, **kw):
        if "nii2mesh" in str(args[0]):
            raise subprocess.CalledProcessError(3, args, "out", "bad mesh")
        return base(args, *a, **kw)

    monkeypatch.setattr(subprocess, "run", run)
    r = _mesh(client)
    assert r.status_code == 500 and "nii2mesh failed: bad mesh" in r.json()["detail"]


def test_mesh_nii2mesh_timeout_504(client, sub, tools, monkeypatch):
    base = subprocess.run

    def run(args, *a, **kw):
        if "nii2mesh" in str(args[0]):
            raise subprocess.TimeoutExpired(args, 120)
        return base(args, *a, **kw)

    monkeypatch.setattr(subprocess, "run", run)
    r = _mesh(client)
    assert r.status_code == 504 and r.json()["detail"] == "nii2mesh timed out"


@pytest.mark.parametrize("dseg", ["../subj-002/x_seg-Tiny_dseg.nii.gz", "/etc/passwd.nii.gz"])
def test_mesh_path_traversal_rejected(client, sub, tools, dseg):
    r = _mesh(client, dseg=dseg)
    assert r.status_code == 400 and r.json()["detail"] == "Invalid path"
    assert tools.calls == []


def test_mesh_unknown_subject_404(client, data_root, tools):
    r = client.get("/api/subjects/ghost/parcellation-network-mesh", params={"dseg_path": DSEG_REL, **NET})
    assert r.status_code == 404 and tools.calls == []


# ------------------------------------------------ /network-streamlines
def _ns(client, **kw):
    params = {"atlas_id": ATLAS, **NET, **kw}
    return client.get(f"{BASE}/network-streamlines", params=params)


@pytest.fixture
def ns_sub(sub):
    sub.add_tck("processed/tracts/sub-x_ifod2_streamlines.tck", 3)
    return sub


def test_streamlines_debug_short_circuits(client, data_root, tools):
    r = client.get(f"{BASE}/network-streamlines", params={"atlas_id": "A", **NET, "debug": "true"})
    assert r.status_code == 200
    assert r.json() == {"subject_id": SID, "atlas_id": "A", "network_type": "7networks",
                        "network_name": "Vis", "message": "Debug mode enabled - checking file locations"}
    assert tools.calls == []


def test_streamlines_generates_tck_with_network_nodes(client, ns_sub, tools):
    r = _ns(client)
    assert r.status_code == 200, r.text
    assert r.content == b"tck0" and r.headers["cache-control"] == "no-store"
    assert r.headers["content-disposition"].endswith('.tck"')
    c2t = tools.assert_called("connectome2tck")
    assert c2t.cmd[c2t.cmd.index("-nodes") + 1] == "1 2"
    assert "-exclusive" in c2t.line and "-files single" in c2t.line
    tools.assert_called("tck2connectome")
    tools.assert_not_called("tckedit")
    assert len(list((ns_sub.root / "processed/network_streamlines").glob("*.tck"))) == 1


def test_streamlines_17networks_nodes(client, ns_sub, tools):
    _ns(client, network_type="17networks", network_name="DefaultA")
    c2t = tools.assert_called("connectome2tck")
    assert c2t.cmd[c2t.cmd.index("-nodes") + 1] == "3"


def test_streamlines_multiple_outputs_merged_with_tckedit(client, ns_sub, tools):
    tools.n_out_tcks = 2
    r = _ns(client)
    assert r.status_code == 200 and r.content == b"merged"
    assert "network_streamlines_1.tck" in tools.assert_called("tckedit").line


def test_streamlines_second_call_served_from_disk_memo(client, ns_sub, tools):
    first = _ns(client)
    n = len(tools.calls)
    assert _ns(client).content == first.content and len(tools.calls) == n


def test_streamlines_memo_hit_needs_no_mrtrix(client, ns_sub, tools):
    _ns(client)
    tools.which_missing.update({"tck2connectome", "connectome2tck"})
    assert _ns(client).status_code == 200


@pytest.mark.parametrize("extra,status,detail", [
    ({"network_type": "bogus"}, 400, "network_type must be"),
    ({"atlas_id": "Ghost"}, 404, "Parcellation file not found for atlas Ghost"),
    ({"network_name": "Nope"}, 404, "No parcels found"),
])
def test_streamlines_error_paths(client, ns_sub, tools, extra, status, detail):
    r = client.get(f"{BASE}/network-streamlines", params={"atlas_id": ATLAS, **NET, **extra})
    assert r.status_code == status and detail in r.json()["detail"]
    assert tools.calls == []


def test_streamlines_missing_tsv_404(client, fake_subject, tools):
    _build(fake_subject, tsv=None)
    r = _ns(client)
    assert r.status_code == 404 and "TSV file not found" in r.json()["detail"]


def test_streamlines_missing_tractogram_404(client, sub, tools):
    r = _ns(client)
    assert r.status_code == 404 and "Whole brain tractogram not found" in r.json()["detail"]
    assert tools.calls == []


@pytest.mark.parametrize("missing", ["tck2connectome", "connectome2tck"])
def test_streamlines_tool_missing_500(client, ns_sub, tools, missing):
    tools.which_missing.add(missing)
    r = _ns(client)
    assert r.status_code == 500 and missing in r.json()["detail"]
    assert tools.calls == []


@pytest.mark.parametrize("failing,detail", [
    ("tck2connectome", "tck2connectome failed"),
    ("connectome2tck", "connectome2tck failed"),
])
def test_streamlines_step_failure_500(client, ns_sub, tools, failing, detail):
    tools.script(failing, returncode=1)
    r = _ns(client)
    assert r.status_code == 500 and detail in r.json()["detail"]
    assert not list((ns_sub.root / "processed/network_streamlines").glob("*.tck"))


def test_streamlines_no_output_files_500(client, ns_sub, tools):
    tools.n_out_tcks = 0
    r = _ns(client)
    assert r.status_code == 500 and "No output TCK files" in r.json()["detail"]


def test_streamlines_tckedit_failure_500(client, ns_sub, tools):
    tools.n_out_tcks = 2
    tools.script("tckedit ", returncode=1)  # trailing space: tmp path embeds test name
    r = _ns(client)
    assert r.status_code == 500 and "tckedit merge failed" in r.json()["detail"]


def test_streamlines_unknown_and_invalid_subject(client, data_root, tools):
    p = {"atlas_id": ATLAS, **NET}
    r = client.get("/api/subjects/ghost/network-streamlines", params=p)
    assert r.status_code == 404 and r.json()["detail"] == "Subject not found"
    assert client.get("/api/subjects/%2e%2e/network-streamlines", params=p).status_code == 400
    assert tools.calls == []


def test_streamlines_atlas_id_glob_traversal_finds_nothing(client, ns_sub, tools, tmp_path):
    (tmp_path / "subj-002" / f"seg-{ATLAS}_dseg.nii.gz").write_bytes(b"")
    r = _ns(client, atlas_id="../../subj-002/x")
    assert 400 <= r.status_code < 500
    assert tools.calls == []


def test_streamlines_missing_params_422(client, ns_sub):
    assert client.get(f"{BASE}/network-streamlines", params={"atlas_id": ATLAS}).status_code == 422


@pytest.mark.parametrize("atlas", ["../../..", "/tmp/pwn", "a/b", "x*"])
def test_streamlines_rejects_bad_atlas_id(client, data_root, tools, atlas):
    before = sorted(str(p) for p in data_root.rglob("*"))
    r = client.get(f"{BASE}/network-streamlines", params={"atlas_id": atlas, **NET})
    assert r.status_code == 400 and tools.calls == []
    r = client.get(f"{BASE}/network-streamlines", params={"atlas_id": atlas, **NET, "debug": "true"})
    assert r.status_code == 400
    assert sorted(str(p) for p in data_root.rglob("*")) == before
