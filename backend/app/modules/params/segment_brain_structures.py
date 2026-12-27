"""segmentBrainStructures parameter specs (FastSurfer via Docker, SynthSeg).

Flags verified against upstream sources:
  FastSurfer v2.4.2 and v2.6.0 run_fastsurfer.sh (--3T, --vox_size <0.7-1|min>, --no_cereb, --no_hypothal,
    --device auto|cpu|cuda|cuda:N [|mps in 2.6.0], --seg_only)
  Docker Hub deepmi/fastsurfer tags: latest, cu126-v2.6.0, cuda-v2.5.4, cuda-v2.4.2 (bare "v2.x" tags do not exist;
    images are published per flavour).
  BBillot/SynthSeg scripts/commands/SynthSeg_predict.py (--parc, --robust, --vol FILE, --qc FILE)
The existing inputs `fastsurferOptions` (skipSurface) and `synthsegOptions` (useSynthSR) are not duplicated here.
"mps" is excluded: the FastSurfer container is Linux, which has no Apple GPU backend. Thread counts are not exposed.
"""
from . import ParamSpec, register_params

MODULE = "segmentBrainStructures"
FASTSURFER = "fastsurfer"
SYNTHSEG = "synthseg"

register_params(MODULE, [
    # FastSurfer
    ParamSpec("image_tag", "select", "latest", "expert", framework=FASTSURFER,
              options=["latest", "cu126-v2.6.0", "cuda-v2.5.4", "cuda-v2.4.2"],
              label="FastSurfer image tag",
              help="Docker tag of deepmi/fastsurfer. 'latest' follows upstream; pin a version for reproducibility."),
    ParamSpec("atlas_3t", "boolean", False, "basic", framework=FASTSURFER, cli="--3T", label="3T atlas",
              help="Use the 3T Talairach atlas (better eTIV estimates for 3T scans)."),
    ParamSpec("vox_size", "select", "1.0", "advanced", framework=FASTSURFER,
              options=["1.0", "min", "0.9", "0.8", "0.7"], unit="mm", cli="--vox_size", label="Voxel size",
              help="Processing resolution. 'min' uses the smallest input voxel size; values below 1.0 need high-res data."),
    ParamSpec("no_cereb", "boolean", True, "advanced", framework=FASTSURFER, cli="--no_cereb",
              label="Skip cerebellum segmentation", help="Skip the CerebNet cerebellum sub-segmentation (faster)."),
    ParamSpec("no_hypothal", "boolean", True, "advanced", framework=FASTSURFER, cli="--no_hypothal",
              label="Skip hypothalamus segmentation", help="Skip the HypVINN hypothalamus sub-segmentation (faster)."),
    ParamSpec("device", "select", "auto", "advanced", framework=FASTSURFER, options=["auto", "cpu", "cuda"],
              cli="--device", affects_output=False, label="Inference device",
              help="Network inference device. 'auto' lets FastSurfer choose (GPU if available, else CPU)."),
    # SynthSeg
    ParamSpec("robust", "boolean", False, "basic", framework=SYNTHSEG, cli="--robust", label="Robust mode",
              help="Use the robust model for clinical, low-quality or thick-slice scans (slower)."),
    ParamSpec("parc", "boolean", True, "advanced", framework=SYNTHSEG, cli="--parc", label="Cortical parcellation",
              help="Also parcellate the cortex."),
    ParamSpec("save_volumes", "boolean", False, "basic", framework=SYNTHSEG, cli="--vol", label="Save volumes CSV",
              help="Write regional volumes (mm3) to synthseg_volumes.csv next to the segmentation."),
    ParamSpec("save_qc", "boolean", False, "basic", framework=SYNTHSEG, cli="--qc", label="Save QC scores CSV",
              help="Write SynthSeg quality-control scores to synthseg_qc.csv next to the segmentation."),
])
