"""Autotracking parameter specs (BundleSeg via scilpy 2.3.0, TractSeg 2.10).

Flags verified against upstream argparse sources:
  scilpy 2.3.0 src/scilpy/cli/scil_tractogram_segment_with_bundleseg.py
    (--minimal_vote_ratio float 0..1 default 0.5; --seed int default 0;
     --exploration_mode / --modify_distance_thr float default 0.0, mutually exclusive)
  TractSeg v2.10 bin/TractSeg (--super_resolution, --single_orientation flags)
  TractSeg v2.10 bin/Tracking (--nr_fibers int, --tracking_format tck|trk|trk_legacy)
`--csd_type` is excluded: it only applies with --raw_diffusion_input, and Meridian feeds peaks.
Thread counts (--processes / --nr_cpus) are not exposed.
"""
from . import ParamSpec, register_params

MODULE = "autotracking"
BUNDLESEG = "BundleSeg"
TRACTSEG = "TractSeg"

register_params(MODULE, [
    # BundleSeg
    ParamSpec("minimal_vote_ratio", "number", 0.5, "basic", framework=BUNDLESEG, min=0.0, max=1.0, step=0.05,
              cli="--minimal_vote_ratio", label="Minimal vote ratio",
              help="Minimum fraction of atlases that must agree on a streamline. Higher is stricter."),
    ParamSpec("exploration_mode", "boolean", False, "expert", framework=BUNDLESEG, cli="--exploration_mode",
              label="Exploration mode",
              help="Replace every bundle pruning distance with a generous value (10). For diseased brains."),
    ParamSpec("modify_distance_thr", "number", 0.0, "expert", framework=BUNDLESEG, min=-10.0, max=10.0, step=0.5,
              unit="mm", visible_when={"field": "exploration_mode", "equals": False}, cli="--modify_distance_thr",
              label="Pruning distance shift",
              help="Added to every bundle pruning distance. Positive loosens (tumours, atrophy)."),
    ParamSpec("seed", "integer", 0, "expert", framework=BUNDLESEG, min=0, max=2147483647, step=1, cli="--seed",
              label="Random seed", help="Random number generator seed, for reproducibility."),
    # TractSeg
    ParamSpec("nr_fibers", "integer", 10000, "basic", framework=TRACTSEG, min=100, max=200000, step=100,
              cli="--nr_fibers", label="Streamlines per bundle",
              help="Streamlines generated per selected bundle (Tracking --nr_fibers)."),
    ParamSpec("tracking_format", "select", "tck", "advanced", framework=TRACTSEG, options=["tck", "trk"],
              cli="--tracking_format", label="Tracking output format",
              help="File format of bundle-specific streamlines."),
    ParamSpec("super_resolution", "boolean", False, "expert", framework=TRACTSEG, cli="--super_resolution",
              label="Super resolution", help="Keep the 1.25 mm output resolution instead of resampling."),
    ParamSpec("single_orientation", "boolean", False, "expert", framework=TRACTSEG, cli="--single_orientation",
              label="Single orientation",
              help="Skip the x/y/z fusion: about 3x faster, slightly less accurate."),
])
