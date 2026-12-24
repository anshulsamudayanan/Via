# ruff: noqa: E501
"""What Studio asks about a board with unsaved edits (Stage 5): the copper of its zones from KiCad, what VIA's
analysis finds, what the optimizer proposes, and explanations by the AI.

The first three are background jobs (``services/draft_jobs.py``): ask with ``POST``, then poll ``GET`` with the same
revision and version. The answers are private to who asked, and none of this changes the board or saves anything.
"""

from __future__ import annotations

import gzip
import json
import uuid
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Query, Response, status
from pydantic import BaseModel, Field
from sqlalchemy import select

from via_api.ai.board import BoardContextProvider
from via_api.deps import DB, AppSettings, Client, CurrentAuth, Limiter, Queue, Storage
from via_api.errors import APIError, error_responses
from via_api.models import AnalysisFinding, AnalysisRun, FindingEvidence
from via_api.models.enums import AnalysisStatus, FindingStatus
from via_api.ratelimit import AI_REQUESTS_PER_USER, DRAFT_CHECKS_PER_USER, FILLS_PER_USER, Limit
from via_api.routes.changes import DraftRef
from via_api.routes.intelligence import AIOutputOut, Provider
from via_api.routes.intelligence import _out as ai_out
from via_api.routes.optimization import OptimizationGoals
from via_api.schemas.analysis import BoardCheckOut, BoardFinding, CheckRunOut, ComparedWith, EvidenceOut
from via_api.services import analysis as analysis_svc
from via_api.services import designs as design_svc
from via_api.services import draft_jobs as jobs
from via_api.services import drafts as drafts_svc
from via_api.services import intelligence as ai_svc
from via_api.services import optimizer as optimizer_svc

router = APIRouter(tags=["studio"])
PRIVATE = {"Cache-Control": "private, no-store"}
STARTED = error_responses(401, 403, 404, 409, 422, 429, 503)


def _start(
    kind: str,
    what: str,
    queue: Queue,
    limiter: Limiter,
    limit: Limit,
    user_id: uuid.UUID,
    revision_id: uuid.UUID,
    body: DraftRef,
    net: list[Any],
    request: dict[str, Any],
    key: str | None = None,
) -> None:
    job_id = jobs.job_id(kind, user_id, revision_id, body.version, key)
    if queue.job_alive(job_id):
        return
    limiter.hit(limit, str(user_id))
    try:
        queue.enqueue_draft(job_id, kind, revision_id, [c.model_dump(mode="json") for c in net], request)
    except Exception as exc:
        raise APIError(503, "queue_unavailable", f"{what} couldn't be started. Please try again shortly.") from exc


# --------------------------------------------------------------------------- zones


@router.post("/designs/{design_id}/draft/fill", status_code=status.HTTP_202_ACCEPTED, response_class=Response,
             responses=STARTED)  # fmt: skip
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
    _start("fill", "Filling", queue, limiter, FILLS_PER_USER, ctx.user.id, revision.id, body, net, {})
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
    job_id = jobs.job_id("fill", ctx.user.id, revision.id, version)
    if queue.job_alive(job_id):  # asked first: an earlier try may have left a result
        return Response(b'{"status": "running"}', media_type="application/json", headers=PRIVATE)
    if (made := queue.job_result(job_id)) is not None:
        return Response(made, media_type="application/json", headers={**PRIVATE, "Content-Encoding": "gzip"})
    return Response(b'{"status": "failed", "message": "Filling stopped unexpectedly. Please try again."}',
                    media_type="application/json", headers=PRIVATE)  # fmt: skip


# --------------------------------------------------------------------------- checks


@router.post("/designs/{design_id}/draft/check", status_code=status.HTTP_202_ACCEPTED, response_class=Response,
             responses=STARTED)  # fmt: skip
def check_draft(
    design_id: uuid.UUID, body: DraftRef, db: DB, storage: Storage, ctx: CurrentAuth, limiter: Limiter, queue: Queue
) -> Response:
    """Analyse the board as it is with your unsaved edits, KiCad's design rule check included (background job).

    It is done the way the revision was last analysed, so that the two can be compared. Poll
    ``GET /designs/{id}/draft/check`` with the same revision and version. A saved board without edits is analysed with
    ``POST /designs/{id}/analysis-runs`` instead, for everyone in the project."""
    _, revision, _, net = drafts_svc.net_changes(db, storage, ctx, design_id, body.revision_id, body.version)
    request = analysis_svc.config_for(db, revision)
    _start("check", "The check", queue, limiter, DRAFT_CHECKS_PER_USER, ctx.user.id, revision.id, body, net, request)
    return Response(status_code=status.HTTP_202_ACCEPTED)


@router.get("/designs/{design_id}/draft/check", response_model=BoardCheckOut, responses=error_responses(401, 404, 409))
def get_check(
    design_id: uuid.UUID,
    revision_id: uuid.UUID,
    response: Response,
    db: DB,
    ctx: CurrentAuth,
    queue: Queue,
    version: uuid.UUID | None = None,
) -> BoardCheckOut:
    """What the check of your unsaved edits found, compared with the revision's own analysis and with what was decided
    about the same findings. It is kept for an hour. Without ``version``, that analysis of the revision itself."""
    response.headers.update(PRIVATE)
    design, _, _ = design_svc.get_design(db, ctx.user.id, design_id)
    revision = design_svc.resolve_parsed_revision(db, design, revision_id)
    if version is None:
        return _of_revision(db, revision.id)
    answer = _answer(queue, jobs.job_id("check", ctx.user.id, revision.id, version))
    if answer["status"] != "done":
        return BoardCheckOut(**answer)
    base = analysis_svc.last_succeeded(db, revision.id)
    if base is not None and base.config != answer["config"]:
        base = None
    before = {f.fingerprint: f for f in _stored(db, base)} if base is not None else {}
    found = {f["fingerprint"] for f in answer["findings"]}
    decided = analysis_svc.decisions(db, design.id, found)
    # Only what both have looked for can be new or solved: KiCad may have been there for one of them only.
    ran_before, ran_now = _ran(base.checks if base is not None else []), _ran(answer["checks"])
    findings = []
    for f in answer["findings"]:
        known, decision = before.get(f["fingerprint"]), decided.get(f["fingerprint"])
        findings.append(BoardFinding(
            **f, id=jobs.finding_id(f["fingerprint"]), stored_id=known.stored_id if known else None,
            status=decision.status if decision else FindingStatus.OPEN,
            status_reason=decision.status_reason if decision else None,
            new=known is None if f["check_id"] in ran_before else None,
        ))  # fmt: skip
    return BoardCheckOut(
        status="done", findings=findings, checks=[CheckRunOut(**c) for c in answer["checks"]], zones=answer["zones"],
        compared_with=ComparedWith(run_id=base.id, revision_number=revision.revision_number, finished_at=base.finished_at) if base else None,
        resolved=[f for fp, f in before.items() if fp not in found and f.check_id in ran_now],
    )  # fmt: skip


def _ran(checks: list[dict[str, Any]]) -> set[str]:
    return {c["check_id"] for c in checks if c["status"] == "ok"}


def _answer(queue: Queue, job_id: str) -> dict[str, Any]:
    if queue.job_alive(job_id):  # asked first: an earlier try may have left a result
        return {"status": "running"}
    made = queue.job_result(job_id)
    return json.loads(gzip.decompress(made)) if made is not None else {"status": "none"}


def _of_revision(db: DB, revision_id: uuid.UUID) -> BoardCheckOut:
    run = analysis_svc.last_run(db, revision_id)
    if run is None:
        return BoardCheckOut(status="none")
    if run.status == AnalysisStatus.FAILED:
        return BoardCheckOut(status="failed", message=run.error_message)
    if run.status != AnalysisStatus.SUCCEEDED:
        return BoardCheckOut(status="running")
    return BoardCheckOut(status="done", run_id=run.id, findings=_stored(db, run),
                         checks=[CheckRunOut(**c) for c in run.checks])  # fmt: skip


def _stored(db: DB, run: AnalysisRun) -> list[BoardFinding]:
    of_run = AnalysisFinding.run_id == run.id
    rows = db.scalars(
        select(AnalysisFinding).where(of_run).order_by(AnalysisFinding.severity_rank, AnalysisFinding.title)
    )
    evidence: dict[uuid.UUID, list[EvidenceOut]] = {}
    for e in db.scalars(select(FindingEvidence).join(AnalysisFinding, AnalysisFinding.id == FindingEvidence.finding_id)
                        .where(of_run).order_by(FindingEvidence.ordinal)):  # fmt: skip
        evidence.setdefault(e.finding_id, []).append(EvidenceOut.model_validate(e))
    same = BoardFinding.model_fields.keys() - {"stored_id", "evidence", "new"}
    return [BoardFinding(**{k: getattr(f, k) for k in same}, stored_id=f.id, evidence=evidence.get(f.id, []), new=None)
            for f in rows]  # fmt: skip


# --------------------------------------------------------------------------- proposals


class ProposalsStart(OptimizationGoals, DraftRef):
    pass


class ProposalsStarted(BaseModel):
    request: str = Field(description="What to pass as ``request`` when polling")


Request = Annotated[str, Query(pattern="^[0-9a-f]{16}$", description="From the answer to the POST")]


@router.post("/designs/{design_id}/draft/optimize", status_code=status.HTTP_202_ACCEPTED, response_model=ProposalsStarted,
             responses=STARTED)  # fmt: skip
def optimize_draft(
    design_id: uuid.UUID,
    body: ProposalsStart,
    db: DB,
    storage: Storage,
    ctx: CurrentAuth,
    limiter: Limiter,
    queue: Queue,
) -> ProposalsStarted:
    """Propose improvements to the board as it is with your unsaved edits (background job). Nothing is changed: each
    proposal comes with the edits that would make it, and those are yours to take."""
    design, revision, _, net = drafts_svc.net_changes(db, storage, ctx, design_id, body.revision_id, body.version)
    options = body.options.model_dump(exclude_none=True) if body.options else None
    request = optimizer_svc.configuration(
        db, design.project_id, body.objectives, body.constraints, options, body.weights
    )
    key = jobs.digest(request)
    _start("optimize", "The optimization", queue, limiter, DRAFT_CHECKS_PER_USER, ctx.user.id, revision.id, body, net,
           request, key)  # fmt: skip
    return ProposalsStarted(request=key)


@router.get("/designs/{design_id}/draft/optimize", responses=error_responses(401, 404, 409, 422))
def get_proposals(
    design_id: uuid.UUID,
    revision_id: uuid.UUID,
    request: Request,
    response: Response,
    db: DB,
    ctx: CurrentAuth,
    queue: Queue,
    version: uuid.UUID | None = None,
) -> dict[str, Any]:
    """``{"status": "none" | "running"}``, ``{"status": "failed", "message"}``, or ``{"status": "done", "candidates",
    "baseline", "pareto", "notes", "analysis"}`` as an optimization run has them. A candidate's changes also have the
    ``edits`` that make them (as ``PATCH /designs/{id}/draft`` takes them), or the reason why they are ``blocked``."""
    response.headers.update(PRIVATE)
    design, _, _ = design_svc.get_design(db, ctx.user.id, design_id)
    revision = design_svc.resolve_parsed_revision(db, design, revision_id)
    return _answer(queue, jobs.job_id("optimize", ctx.user.id, revision.id, version, request))


# --------------------------------------------------------------------------- explanations


class BoardFocus(BaseModel):
    kind: Literal["component", "net", "finding", "proposal"]
    id: str = Field(min_length=1, max_length=200, description="Reference, net name, finding id or candidate key")


class ExplainDraft(DraftRef):
    question: str = Field(min_length=1, max_length=2000)
    focus: BoardFocus | None = None
    checked_version: uuid.UUID | Literal["revision"] | None = Field(
        default=None,
        description="The version whose check you see, or `revision` for the revision's own analysis (also without any "
        "edits): its findings are part of what the model is told",
    )
    proposals: str | None = Field(
        default=None, pattern="^[0-9a-f]{16}$", description="The ``request`` a proposal is from"
    )
    proposals_version: uuid.UUID | None = Field(default=None, description="The version those proposals were made for")


@router.post("/designs/{design_id}/draft/explain", response_model=AIOutputOut,
             responses=error_responses(401, 403, 404, 409, 422, 429, 502, 503))  # fmt: skip
def explain_draft(
    design_id: uuid.UUID,
    body: ExplainDraft,
    db: DB,
    storage: Storage,
    ctx: CurrentAuth,
    client: Client,
    limiter: Limiter,
    queue: Queue,
    provider: Provider,
) -> AIOutputOut:
    """Ask about the board as it is with your unsaved edits: a part, a net, a finding of its check, or a proposal.

    The model gets a summary VIA makes, never the file, and answers with text. When it suggests an optimization, that
    is a name of something VIA can compute; what comes of it is up to you. External providers need the project owner's
    consent (``403 consent_required``)."""
    _, revision, _, net = drafts_svc.net_changes(db, storage, ctx, design_id, body.revision_id, body.version)
    checked = proposal = None
    # Of which version the findings are. Null: of the revision.
    of = None if body.checked_version == "revision" else body.checked_version
    if of is not None:
        checked = _answer(queue, jobs.job_id("check", ctx.user.id, revision.id, of)).get("findings")
    elif body.checked_version is not None or body.version is None:
        own = _of_revision(db, revision.id)
        checked = [f.model_dump(mode="json") for f in own.findings] if own.status == "done" else None
    if body.focus is not None and body.focus.kind == "proposal":
        made = _answer(queue, jobs.job_id("optimize", ctx.user.id, revision.id, body.proposals_version, body.proposals))
        proposal = next((c for c in made.get("candidates", []) if c["key"] == body.focus.id), None)
        if proposal is None:
            raise APIError(404, "not_found", "That proposal isn't kept any more. Run the optimization again.")
    limiter.hit(AI_REQUESTS_PER_USER, str(ctx.user.id))
    context = BoardContextProvider(
        db, storage, net, checked, proposal, stale=bool(net) if of is None else of != body.version
    )
    focus = (body.focus.kind, body.focus.id) if body.focus else None
    row = ai_svc.explain_design(db, ctx, provider, design_id, body.question, focus, None, client, context)
    db.commit()
    return ai_out(row, db)
