"""Standalone SynthStrip skull-stripping defaults (freesurfer/synthstrip:1.8 via Docker).

Flags verified against SynthStrip 1.8: ``--no-csf`` (exclude CSF from the mask), ``--model FILE``
(alternative weights, used for the infant model) and ``-b/--border`` (mask border in mm, default 1).
These are module defaults only; the viewer route reads them from ``settings.modules.synthstrip``.
"""
from . import ParamSpec, register_params

MODULE = "synthstrip"

register_params(MODULE, [
    ParamSpec("no_csf", "boolean", False, "basic", cli="--no-csf",
              visible_when={"field": "paediatric", "equals": False},
              label="Exclude CSF",
              help="Strip the CSF around the brain too. Implied by the paediatric model, so hidden when it is on."),
    ParamSpec("paediatric", "boolean", False, "basic", cli="--model",
              label="Paediatric model",
              help="Use the infant model (synthstrip.infant.1.pt). It is a no-CSF model."),
    ParamSpec("border", "number", 1, "advanced", min=0, max=10, step=0.5, unit="mm", cli="-b",
              label="Mask border",
              help="Distance in mm the mask extends beyond the brain surface."),
])
