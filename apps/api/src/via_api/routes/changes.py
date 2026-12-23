# ruff: noqa: E501
"""Change management (Stage 2, Milestone 6): change sets, export, lineage, rollback, comparison; and
Studio's drafts (Stage 5, Milestone 5.2), which become change sets when they are saved.

See docs/CHANGE_MANAGEMENT.md.
"""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Annotated, Any, Self

from fastapi import APIRouter, Query, Response, status
from pydantic import BaseModel, ConfigDict, Field, model_validator
from sqlalchemy import select
from via_opt import EXPORTABLE, ChangeKind, Target
from via_opt.changes import STORABLE

from via_api.deps import DB, AppSettings, Client, CurrentAuth, Limiter, Queue, Storage
from via_api.errors import APIError, error_responses, not_found
from via_api.models import ChangeSet, DesignRevision
from via_api.models.enums import ProjectRole
from via_api.parsing.importer import source_file
from via_api.ratelimit import ANALYSES_PER_USER, FILLS_PER_USER
from via_api.services import changes as svc
from via_api.services import designs as design_svc
from via_api.services import drafts as drafts_svc
from via_api.storage import ObjectNotFoundError, StorageError

router = APIRouter(tags=["changes"])


class ChangeIn(BaseModel):
    kind: str = Field(description=" | ".join(ChangeKind))
    target: dict[str, Any] = Field(description="{kind, id, label?}: the object's stable id from the normalized design")
    after: dict[str, Any]
    reason: str | None = Field(default=None, max_length=2000, pattern=STORABLE)


class ChangeSetCreate(BaseModel):
    title: str | None = Field(default=None, max_length=200, pattern=STORABLE)
    candidate_ids: list[uuid.UUID] = Field(default_factory=list, max_length=50)
    changes: list[ChangeIn] = Field(default_factory=list, max_length=svc.MAX_CHANGES)


class SetChangeOut(BaseModel):
    id: uuid.UUID
    ordinal: int
    kind: str
    target: dict[str, Any]
    before: dict[str, Any]
    after: dict[str, Any]
    reason: str
    source: str
    origin_candidate_id: uuid.UUID | None
    status: str
    status_reason: str | None


class ChangeSetOut(BaseModel):
    id: uuid.UUID
    design_id: uuid.UUID
    base_revision_id: uuid.UUID
    result_revision_id: uuid.UUID | None
    export_run_id: uuid.UUID | None
    title: str
    status: str
    result: dict[str, Any]
    error_code: str | None
    error_message: str | None
    created_at: Any
    applied_at: Any
    rolled_back_at: Any
    change_count: int
    changes: list[SetChangeOut] = Field(description="The first 200 when listing a design's change sets")


def _out(db: DB, cs: ChangeSet, *, limit: int | None = None) -> ChangeSetOut:
    rows = svc.changes_of(db, cs, limit)
    return ChangeSetOut(
        id=cs.id, design_id=cs.design_id, base_revision_id=cs.base_revision_id, result_revision_id=cs.result_revision_id,
        export_run_id=cs.export_run_id, title=cs.title, status=cs.status.value, result=cs.result or {}, error_code=cs.error_code,
        error_message=cs.error_message, created_at=cs.created_at, applied_at=cs.applied_at, rolled_back_at=cs.rolled_back_at,
        change_count=svc.count_changes(db, cs),
        changes=[SetChangeOut(id=r.id, ordinal=r.ordinal, kind=r.kind, target=r.target, before=r.before, after=r.after, reason=r.reason,
                              source=r.source, origin_candidate_id=r.origin_candidate_id, status=r.status.value, status_reason=r.status_reason)
                 for r in rows],
    )  # fmt: skip


@router.post("/designs/{design_id}/change-sets", response_model=ChangeSetOut, status_code=status.HTTP_201_CREATED,
             responses=error_responses(401, 403, 404, 409, 422))  # fmt: skip
def create_change_set(
    design_id: uuid.UUID, body: ChangeSetCreate, db: DB, storage: Storage, ctx: CurrentAuth, client: Client
) -> ChangeSetOut:
    """Collect accepted candidates' changes and/or your own changes against the current revision. Nothing is applied yet."""
    cs = svc.create(db, storage, ctx, design_id, title=body.title, candidate_ids=body.candidate_ids,
                    user_changes=[c.model_dump() for c in body.changes], client=client)  # fmt: skip
    db.commit()
    return _out(db, cs)


@router.get("/designs/{design_id}/change-sets", response_model=list[ChangeSetOut], responses=error_responses(401, 404))
def list_change_sets(design_id: uuid.UUID, db: DB, ctx: CurrentAuth) -> list[ChangeSetOut]:
    """Change history of the design, newest first."""
    design, _, _ = design_svc.get_design(db, ctx.user.id, design_id)
    rows = db.scalars(
        select(ChangeSet).where(ChangeSet.design_id == design.id).order_by(ChangeSet.created_at.desc()).limit(100)
    ).all()
    return [_out(db, cs, limit=200) for cs in rows]


@router.get("/designs/{design_id}/lineage", response_model=list[dict[str, Any]], responses=error_responses(401, 404))
def design_lineage(design_id: uuid.UUID, db: DB, ctx: CurrentAuth) -> list[dict[str, Any]]:
    """Every revision with its parent and the change set that produced it."""
    design, _, _ = design_svc.get_design(db, ctx.user.id, design_id)
    return svc.lineage(db, design.id)


@router.get("/change-sets/{change_set_id}", response_model=ChangeSetOut, responses=error_responses(401, 404))
def get_change_set(
    change_set_id: uuid.UUID,
    db: DB,
    ctx: CurrentAuth,
    include_changes: Annotated[bool, Query(description="false: status only, for polling a large set")] = True,
) -> ChangeSetOut:
    return _out(db, svc.get_change_set(db, ctx.user.id, change_set_id), limit=None if include_changes else 0)


@router.get(
    "/change-sets/{change_set_id}/preview", response_model=dict[str, Any], responses=error_responses(401, 404, 503)
)
def preview_change_set(change_set_id: uuid.UUID, db: DB, storage: Storage, ctx: CurrentAuth) -> dict[str, Any]:
    """Metrics before and after, computed on VIA's model with the changes applied (simulated, not the exported file)."""
    cs = svc.get_change_set(db, ctx.user.id, change_set_id)
    try:
        return svc.preview(db, storage, cs)
    except (ObjectNotFoundError, StorageError) as exc:
        raise APIError(503, "design_unavailable", "The parsed design couldn't be loaded.") from exc


@router.delete("/change-sets/{change_set_id}/changes/{change_id}", status_code=status.HTTP_204_NO_CONTENT,
               responses=error_responses(401, 403, 404, 409))  # fmt: skip
def remove_change(change_set_id: uuid.UUID, change_id: uuid.UUID, db: DB, ctx: CurrentAuth) -> Response:
    """Remove (undo) one change from a draft change set."""
    cs = svc.get_change_set(db, ctx.user.id, change_set_id, ProjectRole.EDITOR)
    svc.remove_change(db, cs, change_id)
    db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.delete(
    "/change-sets/{change_set_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    responses=error_responses(401, 403, 404, 409),
)
def discard_change_set(change_set_id: uuid.UUID, db: DB, ctx: CurrentAuth, client: Client) -> Response:
    cs = svc.get_change_set(db, ctx.user.id, change_set_id, ProjectRole.EDITOR)
    svc.discard(db, ctx, cs, client)
    db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/change-sets/{change_set_id}/apply", response_model=ChangeSetOut, status_code=status.HTTP_202_ACCEPTED,
             responses=error_responses(401, 403, 404, 409, 422, 429, 503))  # fmt: skip
def apply_change_set(
    change_set_id: uuid.UUID, db: DB, ctx: CurrentAuth, client: Client, limiter: Limiter, queue: Queue
) -> ChangeSetOut:
    """Patch the original file with these changes, verify it and import it as a new revision (background job)."""
    cs = svc.get_change_set(db, ctx.user.id, change_set_id, ProjectRole.EDITOR)
    _start(db, ctx, cs, client, limiter, queue)
    return _out(db, cs)


def _start(db: DB, ctx: CurrentAuth, cs: ChangeSet, client: Client, limiter: Limiter, queue: Queue) -> None:
    run = svc.request_apply(db, ctx, cs, client)
    limiter.hit(ANALYSES_PER_USER, str(ctx.user.id))
    db.commit()
    try:
        queue.enqueue_export(run.id)
    except Exception as exc:
        svc.fail_change_set(db, cs, run, "queue_unavailable", "The export couldn't be started. Please try again.")
        db.commit()
        raise APIError(503, "queue_unavailable", "The export couldn't be started. Please try again shortly.") from exc
    db.refresh(cs)


@router.post(
    "/change-sets/{change_set_id}/rollback", response_model=ChangeSetOut, responses=error_responses(401, 403, 404, 409)
)
def rollback_change_set(change_set_id: uuid.UUID, db: DB, ctx: CurrentAuth, client: Client) -> ChangeSetOut:
    """Make the base revision current again. The exported revision stays in the history."""
    cs = svc.get_change_set(db, ctx.user.id, change_set_id, ProjectRole.EDITOR)
    svc.rollback(db, ctx, cs, client)
    db.commit()
    return _out(db, cs)


@router.get("/change-sets/{change_set_id}/download", responses=error_responses(401, 404, 409, 503))
def download_export(change_set_id: uuid.UUID, db: DB, storage: Storage, ctx: CurrentAuth) -> Response:
    """The exported file: your original upload with only the changed objects edited."""
    cs = svc.get_change_set(db, ctx.user.id, change_set_id)
    rev = db.get(DesignRevision, cs.result_revision_id) if cs.result_revision_id else None
    file = source_file(db, rev) if rev else None
    if file is None:
        raise APIError(409, "not_exported", "This change set hasn't been applied yet.")
    try:
        data = storage.get(file.storage_key)
    except ObjectNotFoundError as exc:
        raise not_found("File") from exc
    except StorageError as exc:
        raise APIError(503, "storage_unavailable", "File storage is unavailable.") from exc
    name = (file.original_filename or "board.kicad_pcb").replace('"', "")
    return Response(content=data, media_type="application/octet-stream",
                    headers={"Content-Disposition": f'attachment; filename="{name}"', "X-Content-Type-Options": "nosniff"})  # fmt: skip


@router.get("/designs/{design_id}/compare", response_model=dict[str, Any], responses=error_responses(401, 404, 422))
def compare_revisions(
    design_id: uuid.UUID, base: uuid.UUID, head: uuid.UUID, db: DB, ctx: CurrentAuth
) -> dict[str, Any]:
    """Object counts and findings (matched by fingerprint, from each revision's latest analysis) of two revisions."""
    design, _, _ = design_svc.get_design(db, ctx.user.id, design_id)
    revs = {
        r.id: r
        for r in db.scalars(
            select(DesignRevision).where(DesignRevision.design_id == design.id, DesignRevision.id.in_([base, head]))
        )
    }
    if base not in revs or head not in revs:
        raise not_found("Revision")
    return svc.compare_revisions(db, revs[base], revs[head])


# --------------------------------------------------------------------------- Studio drafts


class EditIn(BaseModel):
    """New values for one object. What each kind accepts is declared in ``via_opt.changes``."""

    model_config = ConfigDict(extra="forbid")

    kind: ChangeKind
    target: Target
    after: dict[str, Any]

    @model_validator(mode="after")
    def _writable(self) -> Self:
        if self.kind not in EXPORTABLE:
            raise ValueError(f"{self.kind.value} can't be written into the file")
        change = drafts_svc.as_change(self.model_dump())
        self.target, self.after = change.target, change.after  # as the engine normalizes them
        return self


class TransactionIn(BaseModel):
    label: str = Field(
        min_length=1, max_length=200, pattern=STORABLE, description="What the action was, e.g. 'Move R1'"
    )
    changes: list[EditIn] = Field(min_length=1, max_length=svc.MAX_CHANGES)


class DraftRef(BaseModel):
    revision_id: uuid.UUID = Field(description="The revision the edits were made on")
    version: uuid.UUID | None = Field(description="The draft's version as the caller knows it; null when there is none")


class DraftUpdate(DraftRef):
    next_version: uuid.UUID = Field(
        description="The new version, chosen by the caller: repeating a request is harmless"
    )
    keep: int = Field(ge=0, description="How many of the stored transactions stay")
    append: list[TransactionIn] = Field(default_factory=list, max_length=500)
    cursor: int = Field(ge=0, description="How many transactions are in effect; fewer than there are after an undo")


class TransactionOut(BaseModel):
    label: str
    changes: list[dict[str, Any]] = Field(description="Each with kind, target and after")
    created_at: datetime


class RefusedChange(BaseModel):
    target: dict[str, Any]
    reason: str


class DraftSaveOut(BaseModel):
    change_set_id: uuid.UUID
    status: str
    error_code: str | None
    error_message: str | None
    refused: list[RefusedChange]


class OtherDraft(BaseModel):
    revision_id: uuid.UUID
    revision_number: int
    edits: int
    updated_at: datetime


class DraftOut(BaseModel):
    version: uuid.UUID | None = None
    cursor: int = 0
    transactions: list[TransactionOut] = Field(default_factory=list)
    save: DraftSaveOut | None = Field(default=None, description="The last attempt to save, unless it succeeded")
    others: list[OtherDraft] = Field(description="Your drafts on other revisions of this design")
    kicad: bool = Field(description="Whether this server can fill zones")


class DraftVersion(BaseModel):
    version: uuid.UUID


@router.get("/designs/{design_id}/draft", response_model=DraftOut, responses=error_responses(401, 404, 409))
def get_draft(
    design_id: uuid.UUID, revision_id: uuid.UUID, db: DB, ctx: CurrentAuth, settings: AppSettings
) -> DraftOut:
    """Your own unsaved edits to a revision (empty when there are none)."""
    design, _, _ = design_svc.get_design(db, ctx.user.id, design_id)
    revision = design_svc.resolve_parsed_revision(db, design, revision_id)
    others = [OtherDraft(**o) for o in drafts_svc.others(db, ctx.user.id, design.id, revision.id)]
    draft = drafts_svc.find(db, ctx.user.id, revision.id)
    kicad = settings.eda_url is not None
    if draft is None:
        return DraftOut(others=others, kicad=kicad)
    made = [TransactionOut(label=t.label, changes=t.changes, created_at=t.created_at)
            for t in drafts_svc.transactions(db, draft)]  # fmt: skip
    last = drafts_svc.last_save(db, draft)
    return DraftOut(version=draft.version, cursor=draft.cursor, transactions=made, others=others, kicad=kicad,
                    save=DraftSaveOut(**last) if last else None)  # fmt: skip


@router.patch("/designs/{design_id}/draft", response_model=DraftVersion, responses=error_responses(401, 403, 404, 409, 422))  # fmt: skip
def update_draft(design_id: uuid.UUID, body: DraftUpdate, db: DB, ctx: CurrentAuth) -> DraftVersion:
    """Record edits, undo or redo. Nothing is written to the board's file until the draft is saved."""
    draft = drafts_svc.update(db, ctx, design_id, body.revision_id, version=body.version, next_version=body.next_version,
                              keep=body.keep, append=[(t.label, [c.model_dump(mode="json") for c in t.changes]) for t in body.append], cursor=body.cursor)  # fmt: skip
    db.commit()
    return DraftVersion(version=draft.version)


@router.delete("/designs/{design_id}/draft", status_code=status.HTTP_204_NO_CONTENT, responses=error_responses(401, 403, 404, 409))  # fmt: skip
def discard_draft(design_id: uuid.UUID, revision_id: uuid.UUID, db: DB, ctx: CurrentAuth) -> Response:
    """Throw your unsaved edits to a revision away."""
    drafts_svc.discard(db, ctx, design_id, revision_id)
    db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/designs/{design_id}/draft/save", response_model=ChangeSetOut, status_code=status.HTTP_202_ACCEPTED,
             responses=error_responses(401, 403, 404, 409, 422, 429, 503))  # fmt: skip
def save_draft(
    design_id: uuid.UUID,
    body: DraftRef,
    db: DB,
    storage: Storage,
    ctx: CurrentAuth,
    client: Client,
    limiter: Limiter,
    queue: Queue,
) -> ChangeSetOut:
    """Write the edits into a copy of the original file, verify it and make it the next revision (background job).

    Poll ``GET /change-sets/{id}?include_changes=false``. The draft is removed on success and kept on failure."""
    cs = drafts_svc.save(db, storage, ctx, design_id, body.revision_id, body.version, client)
    _start(db, ctx, cs, client, limiter, queue)
    return _out(db, cs, limit=0)


@router.post("/designs/{design_id}/draft/fill", status_code=status.HTTP_202_ACCEPTED, response_class=Response,
             responses=error_responses(401, 403, 404, 409, 422, 429, 503))  # fmt: skip
def fill_draft(
    design_id: uuid.UUID,
    body: DraftRef,
    db: DB,
    storage: Storage,
    ctx: CurrentAuth,
    limiter: Limiter,
    queue: Queue,
    settings: AppSettings,
) -> Response:
    """Have KiCad fill the zones of the board as it is with your unsaved edits (background job). Nothing is saved.

    Poll ``GET /designs/{id}/draft/fill`` with the same revision and version."""
    _, revision, _, net = drafts_svc.net_changes(db, storage, ctx, design_id, body.revision_id, body.version)
    if not settings.eda_url:
        raise APIError(503, "kicad_unavailable", "Filling zones needs KiCad, which isn't connected to this server.")
    job_id = drafts_svc.fill_job_id(ctx.user.id, revision.id, body.version)
    if not queue.job_alive(job_id):
        limiter.hit(FILLS_PER_USER, str(ctx.user.id))
        try:
            queue.enqueue_fill(job_id, revision.id, [c.model_dump(mode="json") for c in net])
        except Exception as exc:
            raise APIError(503, "queue_unavailable", "Filling couldn't be started. Please try again shortly.") from exc
    return Response(status_code=status.HTTP_202_ACCEPTED)


@router.get("/designs/{design_id}/draft/fill", response_class=Response,
            responses={**error_responses(401, 404, 409), 200: {"content": {"application/json": {}}}})  # fmt: skip
def get_fill(
    design_id: uuid.UUID,
    revision_id: uuid.UUID,
    db: DB,
    ctx: CurrentAuth,
    queue: Queue,
    version: uuid.UUID | None = None,
) -> Response:
    """``{"status": "running"}``, ``{"status": "failed", "message"}``, or the copper: ``{"status": "done",
    "kicad_version", "rules": "project" | "board" | "defaults", "ids": [zone id], "copper": [[fill]]}``, one list of
    fills (as in the normalized design) for each zone. It is kept for ten minutes."""
    design, _, _ = design_svc.get_design(db, ctx.user.id, design_id)
    revision = design_svc.resolve_parsed_revision(db, design, revision_id)
    job_id = drafts_svc.fill_job_id(ctx.user.id, revision.id, version)
    headers = {"Cache-Control": "private, no-store"}
    if queue.job_alive(job_id):  # asked first: an earlier try may have left a result
        return Response(b'{"status": "running"}', media_type="application/json", headers=headers)
    if (made := queue.job_result(job_id)) is not None:
        return Response(made, media_type="application/json", headers={**headers, "Content-Encoding": "gzip"})
    return Response(b'{"status": "failed", "message": "Filling stopped unexpectedly. Please try again."}',
                    media_type="application/json", headers=headers)  # fmt: skip
