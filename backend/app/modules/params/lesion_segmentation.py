"""lesionSegmentation parameter specs (GlioMODA Python API).

Verified against BrainLesion/GlioMODA v0.0.4 gliomoda/inferer.py:
  Inferer(device="cuda", cuda_visible_devices="0"); infer(..., use_ResEncL=False)
  ResEncL needs all 4 modalities; otherwise model_handler falls back to the default model with a warning.
"auto" device = do not pass `device` (library default, "cuda"). There are no thresholds in the API.
"""
from . import ParamSpec, register_params

MODULE = "lesionSegmentation"

register_params(MODULE, [
    ParamSpec("use_resencl", "boolean", False, "advanced", label="ResEnc-L model",
              help="Use the larger ResEnc-L nnU-Net model. Only applies when all four modalities are available."),
    ParamSpec("device", "select", "auto", "advanced", options=["auto", "cpu", "cuda"], affects_output=False,
              label="Inference device", help="Torch device. 'auto' uses the GlioMODA default (cuda)."),
])
