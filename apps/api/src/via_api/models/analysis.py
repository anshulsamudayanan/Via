"""Analysis findings, their evidence and their review history (Stage 2).

Findings belong to one analysis run on one exact revision and are never updated by a
later run: re-running creates a new run with new rows. Only the review state (open /
reviewed / dismissed) changes, and every change is appended to ``finding_review_events``.
"""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any

from sqlalchemy import (
    Boolean,
    CheckConstraint,
    DateTime,
    Float,
    ForeignKey,
    Index,
    Integer,
    SmallInteger,
    String,
    Text,
    UniqueConstraint,
)
from sqlalchemy.dialects.postgresql import ARRAY, JSONB
from sqlalchemy.orm import Mapped, mapped_column

from via_api.models.base import Base, CreatedAt, Timestamps, UUIDPk, str_enum
from via_api.models.enums import ChangeSetStatus, ChangeStatus, FindingStatus
from via_pcb.analysis import Category, Severity, Source, Verification


class AnalysisFinding(UUIDPk, Timestamps, Base):
    __tablename__ = "analysis_findings"

    run_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("analysis_runs.id", ondelete="CASCADE"), index=True)
    # Denormalized for authorization and cross-revision comparison (single indexed lookups).
    project_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"), index=True)
    design_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("designs.id", ondelete="CASCADE"))
    revision_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("design_revisions.id", ondelete="CASCADE"), index=True)

    check_id: Mapped[str] = mapped_column(String(64))
    check_version: Mapped[str] = mapped_column(String(32))
    rule: Mapped[str] = mapped_column(String(64))
    category: Mapped[Category] = mapped_column(str_enum(Category, "finding_category"))
    severity: Mapped[Severity] = mapped_column(str_enum(Severity, "finding_severity"))
    #: 0 = critical ... 4 = info, for sorting by severity.
    severity_rank: Mapped[int] = mapped_column(SmallInteger)
    source: Mapped[Source] = mapped_column(str_enum(Source, "finding_source"))
    verification: Mapped[Verification] = mapped_column(str_enum(Verification, "finding_verification"))
    confidence: Mapped[float] = mapped_column(Float)

    title: Mapped[str] = mapped_column(String(300))
    description: Mapped[str] = mapped_column(Text)
    explanation: Mapped[str] = mapped_column(Text)
    suggested_resolution: Mapped[str | None] = mapped_column(Text)
    #: [{kind, id, label}] referencing objects of the analysed design by stable id.
    objects: Mapped[list[dict[str, Any]]] = mapped_column(JSONB, default=list, server_default="[]")
    components: Mapped[list[str]] = mapped_column(ARRAY(String(100)), default=list, server_default="{}")
    nets: Mapped[list[str]] = mapped_column(ARRAY(String(255)), default=list, server_default="{}")
    #: {bbox, points, layers} in board coordinates (mm), when the finding has a location.
    region: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
    fingerprint: Mapped[str] = mapped_column(String(64))

    status: Mapped[FindingStatus] = mapped_column(
        str_enum(FindingStatus, "finding_status"), default=FindingStatus.OPEN, server_default=FindingStatus.OPEN.value
    )
    status_reason: Mapped[str | None] = mapped_column(Text)
    status_changed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    status_changed_by_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))
    #: When the review state was carried over from the same issue in an earlier run.
    inherited_from_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("analysis_findings.id", ondelete="SET NULL"))


Index("ix_analysis_findings_run_severity", AnalysisFinding.run_id, AnalysisFinding.severity_rank)
Index("ix_analysis_findings_design_fingerprint", AnalysisFinding.design_id, AnalysisFinding.fingerprint)
Index("ix_analysis_findings_components", AnalysisFinding.components, postgresql_using="gin")
Index("ix_analysis_findings_nets", AnalysisFinding.nets, postgresql_using="gin")


class FindingEvidence(UUIDPk, CreatedAt, Base):
    __tablename__ = "finding_evidence"
    __table_args__ = (UniqueConstraint("finding_id", "ordinal"),)

    finding_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("analysis_findings.id", ondelete="CASCADE"))
    ordinal: Mapped[int] = mapped_column(Integer)
    kind: Mapped[str] = mapped_column(String(32))
    label: Mapped[str] = mapped_column(String(200))
    value: Mapped[str] = mapped_column(Text)
    numeric_value: Mapped[float | None] = mapped_column(Float)
    unit: Mapped[str | None] = mapped_column(String(32))
    expected: Mapped[str | None] = mapped_column(Text)


class FindingReviewEvent(UUIDPk, CreatedAt, Base):
    """Append-only history of review state changes."""

    __tablename__ = "finding_review_events"

    finding_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("analysis_findings.id", ondelete="CASCADE"), index=True)
    actor_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))
    from_status: Mapped[FindingStatus] = mapped_column(str_enum(FindingStatus, "from_status"))
    to_status: Mapped[FindingStatus] = mapped_column(str_enum(FindingStatus, "to_status"))
    reason: Mapped[str | None] = mapped_column(Text)
    #: True when this event copied the state of the same issue from an earlier run.
    carried_over: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")


class ManufacturingProfileRow(UUIDPk, Timestamps, Base):
    """A project's own fabrication profile. Analysis runs copy the values they use into their config."""

    __tablename__ = "manufacturing_profiles"
    __table_args__ = (UniqueConstraint("project_id", "name"),)

    project_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"), index=True)
    name: Mapped[str] = mapped_column(String(100))
    description: Mapped[str] = mapped_column(Text, default="", server_default="")
    #: {min_track_width, min_clearance, ...} in mm, validated against via_pcb's ManufacturingProfile.
    values: Mapped[dict[str, Any]] = mapped_column(JSONB)
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))


class AIOutput(UUIDPk, CreatedAt, Base):
    """Every model output VIA requested, accepted or rejected by verification (audit trail).

    Records what was asked, which prompt version and model answered, a hash of the exact context sent,
    and the verification result. Rejected outputs are kept for audit but never shown as answers.
    """

    __tablename__ = "ai_outputs"

    project_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"), index=True)
    design_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("designs.id", ondelete="CASCADE"))
    revision_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("design_revisions.id", ondelete="CASCADE"))
    analysis_run_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("analysis_runs.id", ondelete="SET NULL"))
    kind: Mapped[str] = mapped_column(String(32))  # explanation | design_review
    question: Mapped[str | None] = mapped_column(Text)
    focus: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
    provider: Mapped[str] = mapped_column(String(64))
    model: Mapped[str] = mapped_column(String(128))
    prompt_version: Mapped[str] = mapped_column(String(32))
    context_sha256: Mapped[str] = mapped_column(String(64))
    output: Mapped[dict[str, Any]] = mapped_column(JSONB)
    accepted: Mapped[bool] = mapped_column(Boolean)
    verification: Mapped[dict[str, Any]] = mapped_column(JSONB)
    input_tokens: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    output_tokens: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))


class RecommendationRow(UUIDPk, Timestamps, Base):
    """An AI-suggested improvement from an accepted design review. Always an unverified suggestion."""

    __tablename__ = "recommendations"

    ai_output_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("ai_outputs.id", ondelete="CASCADE"), index=True)
    project_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"), index=True)
    design_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("designs.id", ondelete="CASCADE"), index=True)
    revision_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("design_revisions.id", ondelete="CASCADE"))
    problem: Mapped[str] = mapped_column(Text)
    proposed_change: Mapped[str] = mapped_column(Text)
    rationale: Mapped[str] = mapped_column(Text)
    #: {expected_benefits, trade_offs, required_validation, references, numbers_used, uncertainty}
    details: Mapped[dict[str, Any]] = mapped_column(JSONB)
    evidence_finding_ids: Mapped[list[str]] = mapped_column(ARRAY(String(64)), default=list, server_default="{}")
    confidence: Mapped[str] = mapped_column(String(16))
    status: Mapped[str] = mapped_column(String(16), default="open", server_default="open")  # open | accepted | rejected
    status_reason: Mapped[str | None] = mapped_column(Text)


class ComponentRecord(UUIDPk, Timestamps, Base):
    """Stored information about a part used in a project. Specs carry their source and verification status;
    VIA never fills them in itself."""

    __tablename__ = "component_records"
    __table_args__ = (UniqueConstraint("project_id", "manufacturer", "part_number"),)

    project_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"), index=True)
    manufacturer: Mapped[str] = mapped_column(String(200))
    part_number: Mapped[str] = mapped_column(String(200))
    description: Mapped[str | None] = mapped_column(Text)
    package: Mapped[str | None] = mapped_column(String(200))
    #: [{name, value, unit, source, verified}]
    specs: Mapped[list[dict[str, Any]]] = mapped_column(JSONB, default=list, server_default="[]")
    #: [{url, title, revision, source}]
    datasheets: Mapped[list[dict[str, Any]]] = mapped_column(JSONB, default=list, server_default="[]")
    source: Mapped[str] = mapped_column(String(200))
    verification: Mapped[str] = mapped_column(String(16), default="unverified", server_default="unverified")
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))


class OptimizationCandidate(UUIDPk, Timestamps, Base):
    """A proposed change set from an optimization run, with its measured effect and validation."""

    __tablename__ = "optimization_candidates"
    __table_args__ = (UniqueConstraint("run_id", "key"),)

    run_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("analysis_runs.id", ondelete="CASCADE"), index=True)
    project_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"), index=True)
    design_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("designs.id", ondelete="CASCADE"), index=True)
    revision_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("design_revisions.id", ondelete="CASCADE"))
    key: Mapped[str] = mapped_column(String(64))
    algorithm: Mapped[str] = mapped_column(String(64))
    algorithm_version: Mapped[str] = mapped_column(String(32))
    objectives: Mapped[list[str]] = mapped_column(ARRAY(String(32)))
    title: Mapped[str] = mapped_column(String(300))
    summary: Mapped[str] = mapped_column(Text)
    metrics_before: Mapped[dict[str, Any]] = mapped_column(JSONB)
    metrics_after: Mapped[dict[str, Any]] = mapped_column(JSONB)
    expected_benefits: Mapped[list[str]] = mapped_column(JSONB)
    trade_offs: Mapped[list[str]] = mapped_column(JSONB)
    validation: Mapped[dict[str, Any]] = mapped_column(JSONB)
    pareto: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    #: proposed | awaiting_validation | validated | rejected | accepted
    status: Mapped[str] = mapped_column(String(32))
    status_reason: Mapped[str | None] = mapped_column(Text)
    decided_by_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))
    decided_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    details: Mapped[dict[str, Any]] = mapped_column(JSONB, default=dict, server_default="{}")
    warnings: Mapped[list[str]] = mapped_column(JSONB, default=list, server_default="[]")
    limitations: Mapped[list[str]] = mapped_column(JSONB, default=list, server_default="[]")
    execution: Mapped[dict[str, Any]] = mapped_column(JSONB, default=dict, server_default="{}")
    #: Weighted preference (display order only); null when the run had no weights or the candidate isn't ranked
    score: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
    candidate_hash: Mapped[str] = mapped_column(String(64), default="", server_default="")


class ChangeSet(UUIDPk, Timestamps, Base):
    """Changes the user chose to apply to one base revision, and what happened when they did.

    Applying patches the original file (``via_pcb.patch``), verifies it and imports it as a new
    revision whose ``parent_revision_id`` is the base. Rolling back makes the base current again;
    nothing is deleted, so the history stays complete.
    """

    __tablename__ = "change_sets"

    project_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"), index=True)
    design_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("designs.id", ondelete="CASCADE"), index=True)
    base_revision_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("design_revisions.id", ondelete="CASCADE"))
    result_revision_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("design_revisions.id", ondelete="SET NULL"))
    export_run_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("analysis_runs.id", ondelete="SET NULL"))
    title: Mapped[str] = mapped_column(String(200))
    status: Mapped[ChangeSetStatus] = mapped_column(
        str_enum(ChangeSetStatus, "change_set_status"),
        default=ChangeSetStatus.DRAFT,
        server_default=ChangeSetStatus.DRAFT.value,
    )
    #: {applied: [...], refused: [{change_id, reason}], board_member, sha256, size_bytes}
    result: Mapped[dict[str, Any]] = mapped_column(JSONB, default=dict, server_default="{}")
    error_code: Mapped[str | None] = mapped_column(String(64))
    error_message: Mapped[str | None] = mapped_column(Text)
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))
    applied_by_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))
    applied_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    rolled_back_by_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))
    rolled_back_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class DesignChange(UUIDPk, Timestamps, Base):
    """One explicit change (move, rotate, width, via, outline...).

    Belongs either to an optimization candidate (a proposal) or to a change set (a copy the user
    chose to apply, with ``origin_candidate_id`` pointing back at the proposal when there was one).
    """

    __tablename__ = "design_changes"
    __table_args__ = (
        UniqueConstraint("candidate_id", "ordinal"),
        UniqueConstraint("change_set_id", "ordinal"),
        CheckConstraint("(candidate_id IS NULL) <> (change_set_id IS NULL)", name="one_owner"),
    )

    candidate_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("optimization_candidates.id", ondelete="CASCADE"), index=True
    )
    change_set_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("change_sets.id", ondelete="CASCADE"), index=True
    )
    origin_candidate_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("optimization_candidates.id", ondelete="SET NULL")
    )
    status: Mapped[ChangeStatus] = mapped_column(
        str_enum(ChangeStatus, "change_status"),
        default=ChangeStatus.PROPOSED,
        server_default=ChangeStatus.PROPOSED.value,
    )
    status_reason: Mapped[str | None] = mapped_column(Text)
    project_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"), index=True)
    design_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("designs.id", ondelete="CASCADE"), index=True)
    revision_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("design_revisions.id", ondelete="CASCADE"))
    ordinal: Mapped[int] = mapped_column(Integer)
    kind: Mapped[str] = mapped_column(String(32))
    target: Mapped[dict[str, Any]] = mapped_column(JSONB)
    before: Mapped[dict[str, Any]] = mapped_column(JSONB)
    after: Mapped[dict[str, Any]] = mapped_column(JSONB)
    reason: Mapped[str] = mapped_column(Text)
    source: Mapped[str] = mapped_column(String(32))
    finding_ids: Mapped[list[str]] = mapped_column(ARRAY(String(64)), default=list, server_default="{}")
    exportable: Mapped[bool] = mapped_column(Boolean)


class DesignDraft(UUIDPk, Timestamps, Base):
    """One user's unsaved Studio edits to one revision. Nobody else can see them.

    The transactions before ``cursor`` are in effect; undo and redo only move the cursor. Saving turns
    them into a change set, and the draft is removed once that has been applied.
    """

    __tablename__ = "design_drafts"
    __table_args__ = (UniqueConstraint("user_id", "base_revision_id"), CheckConstraint("cursor >= 0", name="cursor"))

    project_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"), index=True)
    design_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("designs.id", ondelete="CASCADE"), index=True)
    base_revision_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("design_revisions.id", ondelete="CASCADE"))
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    #: Changes with every write, so that two open tabs can't overwrite each other's edits.
    version: Mapped[uuid.UUID]
    cursor: Mapped[int] = mapped_column(Integer)
    #: The last attempt to save, while it runs or after it failed.
    change_set_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("change_sets.id", ondelete="SET NULL"))


class DraftTransaction(UUIDPk, CreatedAt, Base):
    """What one action in Studio changed, as a list of ``via_opt`` changes with absolute values."""

    __tablename__ = "draft_transactions"
    __table_args__ = (UniqueConstraint("draft_id", "ordinal"),)

    draft_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("design_drafts.id", ondelete="CASCADE"))
    ordinal: Mapped[int] = mapped_column(Integer)
    label: Mapped[str] = mapped_column(String(200))
    changes: Mapped[list[dict[str, Any]]] = mapped_column(JSONB)
