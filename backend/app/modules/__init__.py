from .registry import register_module, MODULE_EXECUTORS

# Import concrete modules here to ensure registration side-effects
from . import preprocessing  # noqa: F401
from . import reconstruction  # noqa: F401
from . import autotracking  # noqa: F401
from . import segment_brain_structures  # noqa: F401
from . import track_bundles  # noqa: F401
from . import lesion_inpainting  # noqa: F401
from . import lesion_segmentation  # noqa: F401
from . import build_masks  # noqa: F401
