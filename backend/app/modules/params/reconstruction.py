"""QSIRecon 1.0.1 parameter specs for the `reconstruction` module.

Defaults equal the values in the bundled recon-spec YAMLs (recon/algorithms) and the
hardcoded CLI flags, so untouched params leave the docker argv and YAML unchanged.
`step`/`angle`/`cutoff`/`fa_threshold` are nullable: None = key absent from the YAML
(tool default). Keys verified against PennLINC/qsirecon tag 1.0.1:
  qsirecon/cli/parser.py (--atlases, --output-resolution), workflows/recon/mrtrix.py
  (tckgen dict forwarded to TckGen), interfaces/mrtrix.py + nipype TractographyInputSpec
  (select, power, step_size, angle, cutoff, min/max_length, backtrack, crop_at_gmwmi),
  workflows/recon/dsi_studio.py + interfaces/dsi_studio.py (tracking kwargs,
  ratio_of_mean_diffusion_distance).
"""
from . import ParamSpec, register_params

MODULE = "reconstruction"
NOACT = "mrtrix_singleshell_ss3t_noACT"
ACT = "mrtrix_singleshell_ss3t_ACT-hsvs"
DSI = "dsi_studio_gqi"
MRTRIX_ONLY = {"field": "choice", "in": [NOACT, ACT]}

# Atlas names accepted by `--atlases` in the 1.0.1 builtin_workflows docs.
ATLASES = ["4S156Parcels", "4S256Parcels", "4S456Parcels", "Brainnetome246Ext",
           "AICHA384Ext", "Gordon333Ext", "AAL116"]
DEFAULT_ATLASES = ["4S156Parcels", "4S256Parcels", "4S456Parcels", "Brainnetome246Ext"]

register_params(MODULE, [
    # shared
    ParamSpec("output_resolution", "number", 1.0, "advanced", min=0.5, max=4.0, step=0.25, unit="mm",
              cli="--output-resolution", label="Output resolution",
              help="Isotropic voxel size the data is resampled to for reconstruction."),
    ParamSpec("atlases", "multiselect", list(DEFAULT_ATLASES), "advanced", options=list(ATLASES), min=1, cli="--atlases",
              label="Connectivity atlases",
              help="Atlases used for connectomes. At least one atlas is required."),
    ParamSpec("min_length", "integer", 30, "advanced", min=0, max=200, step=5, unit="mm",
              label="Minimum streamline length", help="Streamlines shorter than this are discarded."),
    ParamSpec("max_length", "integer", 250, "advanced", min=50, max=500, step=10, unit="mm",
              label="Maximum streamline length", help="Streamlines longer than this are discarded."),
    # MRtrix3 specs (tckgen node)
    ParamSpec("streamline_count", "integer", 2500000, "basic", min=10000, max=20000000, step=10000,
              visible_when=MRTRIX_ONLY, label="Streamline count",
              help="Number of streamlines to select (tckgen -select)."),
    ParamSpec("power", "number", 0.33, "expert", min=0.0, max=2.0, step=0.01, visible_when=MRTRIX_ONLY,
              label="iFOD2 power", help="Exponent applied to the FOD amplitude when sampling (tckgen -power)."),
    ParamSpec("step", "number", None, "expert", min=0.01, max=5.0, step=0.05, unit="mm", nullable=True,
              visible_when=MRTRIX_ONLY, label="Step size",
              help="Tracking step size (tckgen -step). Empty keeps the MRtrix default."),
    ParamSpec("angle", "number", None, "expert", min=1.0, max=90.0, step=1.0, unit="deg", nullable=True,
              visible_when=MRTRIX_ONLY, label="Maximum angle",
              help="Maximum angle between steps (tckgen -angle). Empty keeps the MRtrix default."),
    ParamSpec("cutoff", "number", None, "expert", min=0.0, max=1.0, step=0.01, nullable=True,
              visible_when=MRTRIX_ONLY, label="FOD cutoff",
              help="FOD amplitude at which tracking stops (tckgen -cutoff). Empty keeps the MRtrix default."),
    ParamSpec("backtrack", "boolean", True, "advanced", framework=ACT, group="act",
              label="Backtracking", help="Allow tracking to back up when a streamline ends in an invalid region (ACT)."),
    ParamSpec("crop_at_gmwmi", "boolean", True, "advanced", framework=ACT, group="act",
              label="Crop at GM/WM interface", help="Crop streamline endpoints at the grey/white matter interface (ACT)."),
    # DSI Studio GQI specs
    ParamSpec("fiber_count", "integer", 5000000, "basic", min=10000, max=20000000, step=10000, framework=DSI,
              label="Fiber count", help="Number of streamlines to generate."),
    ParamSpec("turning_angle", "number", 35, "advanced", min=1.0, max=90.0, step=1.0, unit="deg", framework=DSI,
              label="Turning angle", help="Maximum turning angle (0 would randomise in DSI Studio, so it is excluded)."),
    ParamSpec("step_size", "number", 1.0, "advanced", min=0.1, max=5.0, step=0.1, unit="mm", framework=DSI,
              label="Step size", help="Streamline propagation step size."),
    ParamSpec("smoothing", "number", 0.0, "expert", min=0.0, max=1.0, step=0.05, framework=DSI,
              label="Smoothing", help="Streamline smoothing fraction."),
    ParamSpec("fa_threshold", "number", None, "expert", min=0.0, max=1.0, step=0.01, nullable=True, framework=DSI,
              label="FA/QA threshold", help="Termination threshold. Empty lets DSI Studio choose automatically."),
    ParamSpec("gqi_diffusion_ratio", "number", 1.25, "expert", min=0.1, max=2.0, step=0.05, framework=DSI,
              label="GQI diffusion sampling ratio",
              help="Ratio of mean diffusion distance (1.25 for in vivo; lower for ex vivo)."),
])
