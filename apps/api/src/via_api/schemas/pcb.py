"""Design, revision, file and parsed-PCB schemas."""

from __future__ import annotations

import uuid
from datetime import datetime
from enum import StrEnum
from typing import Any

from pydantic import BaseModel, Field

from via_api.models.enums import AnalysisStatus, DesignFileKind, ProjectRole, RevisionStatus
from via_api.schemas.common import APIModel, Name
from via_api.schemas.projects import ProjectRef, UserRef


class FileOut(APIModel):
    id: uuid.UUID
    kind: DesignFileKind
    original_filename: str | None
    content_type: str
    size_bytes: int
    sha256: str
    created_at: datetime
    revision_id: uuid.UUID


class ProjectFileOut(FileOut):
    design_id: uuid.UUID
    design_name: str
    revision_number: int


class WarningOut(BaseModel):
    code: str
    message: str


class CountDifference(BaseModel):
    what: str = Field(description="components, pads, tracks, vias, zones, nets or copper_layers")
    kicad: int
    via: int | None


class KiCadReading(BaseModel):
    """What KiCad found when it opened a revision's file."""

    version: str | None
    opens: bool
    differences: list[CountDifference] = Field(description="Where KiCad counts something else than VIA read")


class ConversionOut(APIModel):
    #: What people call the format it came from, e.g. "EAGLE board".
    from_format: str = Field(validation_alias="from")
    #: What is different from the original, or missing.
    notes: list[WarningOut]


class RevisionOut(APIModel):
    id: uuid.UUID
    design_id: uuid.UUID
    project_id: uuid.UUID
    revision_number: int
    #: What somebody calls this version.
    name: str | None
    #: The revision it was made from, by a change set or a conversion. Null for an upload.
    parent_revision_id: uuid.UUID | None
    status: RevisionStatus
    source_format: str
    #: What people call that format, e.g. "EAGLE board".
    format_name: str
    #: Whether VIA can change boards of this format. If not, drafts, change sets and optimization answer 409.
    writable: bool
    #: "down" or "up": which way Y counts in the board's own tool. VIA's coordinates always count it down.
    y_axis: str
    source_sha256: str
    parser_version: str | None
    schema_version: str | None
    #: An older version of VIA read this file: what is read by now is missing (`POST /revisions/{id}/reimport`).
    outdated: bool
    imported_at: datetime | None
    error_code: str | None
    error_message: str | None
    warnings: list[WarningOut]
    object_counts: dict[str, Any]
    #: Null when KiCad hasn't opened the file.
    kicad: KiCadReading | None
    #: Null unless VIA made this KiCad board from a file of another tool (`POST /revisions/{id}/convert`).
    conversion: ConversionOut | None
    created_by: UserRef | None
    created_at: datetime
    source_file: FileOut | None


class RevisionUpdate(BaseModel):
    name: Name | None = Field(description="Null takes the name away")


class DesignOut(APIModel):
    id: uuid.UUID
    project_id: uuid.UUID
    name: str
    description: str
    created_by: UserRef | None
    created_at: datetime
    updated_at: datetime
    revision_count: int
    #: Latest successfully parsed revision (what the PCB endpoints show by default).
    current_revision: RevisionOut | None
    #: Most recent upload, whatever its status (shows processing/failure state).
    latest_revision: RevisionOut | None


class DesignDetail(DesignOut):
    revisions: list[RevisionOut]


class DesignUpdate(BaseModel):
    name: Name | None = None
    description: str | None = Field(default=None, max_length=2000)


class ImportResponse(BaseModel):
    design: DesignOut
    revision: RevisionOut


class FormatInfo(BaseModel):
    id: str
    name: str
    extensions: list[str]
    #: Whether VIA can change boards of this format, or only show and analyse them.
    writable: bool


class UploadLimits(BaseModel):
    max_upload_bytes: int
    formats: list[FormatInfo]


class GeometryOut(APIModel):
    outline_closed: bool
    min_x: float | None
    min_y: float | None
    max_x: float | None
    max_y: float | None
    width: float | None
    height: float | None
    area: float | None
    thickness: float | None
    copper_layer_count: int


class DesignRef(APIModel):
    id: uuid.UUID
    name: str
    project_id: uuid.UUID


class BoardSummary(BaseModel):
    design: DesignRef
    revision: RevisionOut
    title: str | None
    source: dict[str, Any]
    constraints: dict[str, Any]
    geometry: GeometryOut | None
    stats: dict[str, Any]
    warnings: list[WarningOut]


class ComponentOut(APIModel):
    id: uuid.UUID
    reference: str
    value: str | None
    footprint: str
    layer: str
    side: str
    x: float
    y: float
    rotation: float
    pad_count: int
    attributes: list[str]
    properties: dict[str, Any]


class NetOut(APIModel):
    id: uuid.UUID
    code: int
    name: str
    pad_count: int
    track_count: int
    via_count: int
    track_length: float


class LayerOut(APIModel):
    ordinal: int
    name: str
    kind: str
    side: str
    source_type: str | None
    user_name: str | None


class RevisionBrief(BaseModel):
    """The few revision fields a list row needs."""

    id: uuid.UUID
    revision_number: int
    status: RevisionStatus
    object_counts: dict[str, Any]
    created_at: datetime


class DesignAnalysisBrief(BaseModel):
    status: AnalysisStatus
    at: datetime
    revision_number: int
    #: Only for succeeded runs.
    finding_count: int | None = None


class DesignListItem(BaseModel):
    """A design in the cross-project list (GET /designs/browse)."""

    id: uuid.UUID
    name: str
    description: str
    project: ProjectRef
    my_role: ProjectRole
    project_archived: bool
    revision_count: int
    created_at: datetime
    updated_at: datetime
    current_revision: RevisionBrief | None
    latest_revision: RevisionBrief | None
    latest_analysis: DesignAnalysisBrief | None


class DesignSort(StrEnum):
    UPDATED = "updated"
    CREATED = "created"
    NAME = "name"


class DesignStatusFilter(StrEnum):
    """Status of the design's most recent upload."""

    ALL = "all"
    READY = "ready"
    PROCESSING = "processing"
    FAILED = "failed"
