"""lesionInpainting parameter specs (deepmi/lit:0.5.0 via Docker).

Verified against Deep-MI/LIT tag v0.5.0 run_lit.sh (container ENTRYPOINT): accepts -i, -m, -o/--sd, --dilate,
--fs_license, --fastsurfer. There is NO --device flag at 0.5.0 (unknown args are ignored), so a device param
is excluded.
"""
from . import ParamSpec, register_params

MODULE = "lesionInpainting"

register_params(MODULE, [
    ParamSpec("dilate", "integer", 3, "advanced", min=0, max=10, step=1, unit="voxels", cli="--dilate",
              label="Mask dilation",
              help="Dilation iterations applied to the lesion mask. Under-segmentation hurts; over-segmentation is harmless."),
])
