from pydantic import BaseModel, Field
from typing import List, Literal, Optional, Dict, Any

class ModuleSelection(BaseModel):
    subject_id: str = Field(min_length=1, max_length=128)
    algorithm: Optional[str] = Field(default=None, max_length=64)
    modules: List[str] = Field(min_length=1, max_length=32)
    module_options: Optional[Dict[str, Any]] = None

class StartRunRequest(BaseModel):
    selection: ModuleSelection

class MultiSubjectRunRequest(BaseModel):
    subject_ids: List[str] = Field(min_length=1, max_length=500)
    modules: List[str] = Field(min_length=1, max_length=32)
    algorithm: Optional[str] = Field(default=None, max_length=64)
    module_options: Optional[Dict[str, Any]] = None

class StoragePurgeRequest(BaseModel):
    targets: List[Literal["cache", "tmp"]] = ["cache"]
