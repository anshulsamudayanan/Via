"""/api/v1/designs and /api/v1/revisions."""

from __future__ import annotations

import uuid
from typing import Annotated

from fastapi import APIRouter, Query, status

from via_api.deps import DB, Client, CurrentAuth, Limiter, Queue, Storage
from via_api.errors import APIError, error_responses
from via_api.jobs import import_job_id
from via_api.models import DesignRevision
from via_api.models.base import utcnow
from via_api.models.enums import AnalysisStatus, ProjectRole, RevisionStatus
from via_api.parsing.importer import import_run, mark_failed
from via_api.ratelimit import UPLOADS_PER_USER
from via_api.schemas.common import DEFAULT_LIMIT, MAX_LIMIT, Page
from via_api.schemas.pcb import (
    DesignDetail,
    DesignListItem,
    DesignOut,
    DesignSort,
    DesignStatusFilter,
    DesignUpdate,
    RevisionOut,
    RevisionUpdate,
)
from via_api.services import access, activity, conversion
from via_api.services import designs as svc

router = APIRouter(tags=["designs"])


@router.get("/designs", response_model=list[DesignOut], responses=error_responses(401, 404))
def list_designs(project_id: uuid.UUID, db: DB, ctx: CurrentAuth) -> list[DesignOut]:
    """Designs in a project, most recently updated first."""
    access.get_project(db, ctx.user.id, project_id)
    return svc.list_designs(db, project_id)


@router.get("/designs/browse", response_model=Page[DesignListItem], responses=error_responses(401, 404))
def browse_designs(
    db: DB,
    ctx: CurrentAuth,
    q: Annotated[str | None, Query(max_length=100, description="Search design and project names")] = None,
    status_filter: Annotated[DesignStatusFilter, Query(alias="status")] = DesignStatusFilter.ALL,
    project_id: uuid.UUID | None = None,
    include_archived: bool = False,
    sort: DesignSort = DesignSort.UPDATED,
    limit: Annotated[int, Query(ge=1, le=MAX_LIMIT)] = DEFAULT_LIMIT,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> Page[DesignListItem]:
    """Designs across every project you can view. ``status`` filters on the most recent upload."""
    if project_id is not None:
        access.get_project(db, ctx.user.id, project_id)  # 404 if not accessible
    items, total = svc.browse_designs(
        db, ctx.user.id, q=q, status=status_filter, project_id=project_id, include_archived=include_archived,
        sort=sort, limit=limit, offset=offset,
    )  # fmt: skip
    return Page[DesignListItem](items=items, total=total, limit=limit, offset=offset)


@router.get("/designs/{design_id}", response_model=DesignDetail, responses=error_responses(401, 404))
def get_design(design_id: uuid.UUID, db: DB, ctx: CurrentAuth) -> DesignDetail:
    design, _, _ = svc.get_design(db, ctx.user.id, design_id)
    return svc.design_detail(db, design)


@router.patch("/designs/{design_id}", response_model=DesignDetail, responses=error_responses(401, 403, 404, 409))
def update_design(design_id: uuid.UUID, body: DesignUpdate, db: DB, client: Client, ctx: CurrentAuth) -> DesignDetail:
    design, project, _ = svc.get_design(db, ctx.user.id, design_id, ProjectRole.EDITOR, action="edit designs")
    access.ensure_active(project)
    changes = body.model_dump(exclude_unset=True, exclude_none=True)
    if "description" in changes:
        changes["description"] = changes["description"].strip()
    changed = {k: v for k, v in changes.items() if getattr(design, k) != v}
    if changed:
        for k, v in changed.items():
            setattr(design, k, v)
        design.updated_at = utcnow()
        activity.record(
            db,
            svc.DESIGN_UPDATED,
            actor_id=ctx.user.id,
            client=client,
            project_id=design.project_id,
            target_type="design",
            target_id=design.id,
            details={"fields": sorted(changed), **({"name": changed["name"]} if "name" in changed else {})},
        )
        db.commit()
    return svc.design_detail(db, design)


@router.delete(
    "/designs/{design_id}", status_code=status.HTTP_204_NO_CONTENT, responses=error_responses(401, 403, 404, 409)
)
def delete_design(design_id: uuid.UUID, db: DB, storage: Storage, client: Client, ctx: CurrentAuth) -> None:
    """Delete a design, all its revisions, parsed data and stored files (editor+)."""
    design, project, _ = svc.get_design(db, ctx.user.id, design_id, ProjectRole.EDITOR, action="delete designs")
    access.ensure_active(project)
    keys = svc.delete_design(db, ctx, design, client)
    db.commit()
    svc.delete_objects(storage, keys)


@router.get("/revisions/{revision_id}", response_model=RevisionOut, responses=error_responses(401, 404))
def get_revision(revision_id: uuid.UUID, db: DB, ctx: CurrentAuth) -> RevisionOut:
    """One revision: processing status, parse warnings, object counts, or the failure reason."""
    revision, _ = svc.get_revision(db, ctx.user.id, revision_id)
    return svc.revision_out(db, revision)


@router.patch("/revisions/{revision_id}", response_model=RevisionOut, responses=error_responses(401, 403, 404, 409))
def name_revision(
    revision_id: uuid.UUID, body: RevisionUpdate, db: DB, ctx: CurrentAuth, client: Client
) -> RevisionOut:
    """Give a revision a name ("Sent to the factory"). Its board and number never change."""
    revision = svc.name_revision(db, ctx, revision_id, body.name, client)
    db.commit()
    return svc.revision_out(db, revision)


@router.post("/revisions/{revision_id}/convert", response_model=RevisionOut, status_code=status.HTTP_202_ACCEPTED,
             responses=error_responses(401, 403, 404, 409, 429, 503))  # fmt: skip
def convert_revision(
    revision_id: uuid.UUID, db: DB, ctx: CurrentAuth, client: Client, limiter: Limiter, queue: Queue
) -> RevisionOut:
    """Make a KiCad board from a board of another tool (background job). It becomes the design's next revision, which
    can be edited and optimized; the original stays and can be restored.

    Answers with the new revision. Poll `GET /revisions/{id}` until `status` is `ready`: `conversion.notes` then says
    what is different from the original, or missing."""
    svc.get_revision(db, ctx.user.id, revision_id)
    limiter.hit(UPLOADS_PER_USER, str(ctx.user.id))
    revision = conversion.request(db, ctx, revision_id, client)
    run = import_run(db, revision)
    run.status, run.attempt, run.job_id = AnalysisStatus.QUEUED, 1, import_job_id(revision.id, 1)
    db.commit()
    try:
        queue.enqueue_import(revision.id)
    except Exception as exc:
        mark_failed(db, revision, "queue_unavailable", "The conversion couldn't be started.")
        db.commit()
        raise APIError(
            503, "queue_unavailable", "The conversion couldn't be started. Please try again shortly."
        ) from exc
    db.refresh(revision)
    return svc.revision_out(db, revision)


@router.post("/revisions/{revision_id}/reimport", response_model=RevisionOut, status_code=status.HTTP_202_ACCEPTED,
             responses=error_responses(401, 403, 404, 409, 429, 503))  # fmt: skip
def reimport_revision(revision_id: uuid.UUID, db: DB, ctx: CurrentAuth, limiter: Limiter, queue: Queue) -> RevisionOut:
    """Read the stored file of an `outdated` revision again with the current parser (background job).

    The board, its number and the ids of its objects stay the same; what older versions of VIA didn't read is added.
    Poll `GET /revisions/{id}` until `status` is `ready`. If it is still `outdated` then, reading failed and the
    revision is as before. Does nothing for a revision that isn't outdated, or is being read already."""
    _, design = svc.get_revision(db, ctx.user.id, revision_id)
    _, project, _ = svc.get_design(db, ctx.user.id, design.id, ProjectRole.EDITOR, action="update this design")
    access.ensure_active(project)
    revision = db.get_one(DesignRevision, revision_id, with_for_update=True, populate_existing=True)
    if not svc.revision_out(db, revision).outdated:
        return svc.revision_out(db, revision)
    limiter.hit(UPLOADS_PER_USER, str(ctx.user.id))
    run = import_run(db, revision)
    revision.status = RevisionStatus.PENDING
    run.status, run.attempt, run.heartbeat_at = AnalysisStatus.QUEUED, 1, None
    run.job_id = import_job_id(revision_id, 1)
    db.commit()
    try:
        queue.enqueue_import(revision_id)
    except Exception as exc:
        mark_failed(db, revision, "queue_unavailable", "Processing couldn't be started.")
        db.commit()
        raise APIError(503, "queue_unavailable", "Processing couldn't be started. Please try again shortly.") from exc
    db.refresh(revision)
    return svc.revision_out(db, revision)
