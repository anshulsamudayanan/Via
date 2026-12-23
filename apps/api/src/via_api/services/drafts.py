"""Unsaved Studio edits, kept on the server so that a closed tab or a crash loses nothing.

A draft is a list of transactions (what one action changed, as absolute values) and a cursor: undo and
redo only move the cursor. Saving merges the transactions in effect into one change set, which is applied
like any other (``services/changes.py``): the original file is patched and verified, and becomes the next
revision. A draft belongs to one user and one revision; nobody else can see it.

The copper of zones on the screen comes from KiCad too: ``filled`` runs in the worker, on the file that
saving the draft would give.
"""

from __future__ import annotations

import gzip
import json
import uuid
from collections import Counter
from typing import Any

from sqlalchemy import delete, func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session
from via_opt import Change, ChangeKind, collapse, without_noops

from via_api.config import Settings
from via_api.eda import fill_zones
from via_api.errors import APIError
from via_api.models import ChangeSet, Design, DesignChange, DesignDraft, DesignRevision, DraftTransaction
from via_api.models.enums import ChangeSetStatus, ChangeStatus, ProjectRole
from via_api.parsing.importer import source_file
from via_api.parsing.sandbox import SandboxLimits, run_exporter
from via_api.services import access
from via_api.services import changes as changes_svc
from via_api.services import designs as design_svc
from via_api.services.activity import ClientInfo
from via_api.services.analysis import _load_design
from via_api.services.auth import AuthContext
from via_api.storage import StorageBackend, StorageError

MAX_TRANSACTIONS = 2_000
#: Changes in all transactions of a draft together (each is a few hundred bytes).
MAX_DRAFT_CHANGES = 50_000


def as_change(edit: dict[str, Any]) -> Change:
    """A stored edit (kind, target, after) as the engine's change; raises ``ValueError`` when it isn't valid."""
    return Change.model_validate({**edit, "before": {}, "reason": "Edited in Studio", "source": "user"})


def find(db: Session, user_id: uuid.UUID, revision_id: uuid.UUID, *, lock: bool = False) -> DesignDraft | None:
    query = select(DesignDraft).where(DesignDraft.user_id == user_id, DesignDraft.base_revision_id == revision_id)
    return db.scalar(query.with_for_update() if lock else query)


def transactions(db: Session, draft: DesignDraft) -> list[DraftTransaction]:
    query = select(DraftTransaction).where(DraftTransaction.draft_id == draft.id).order_by(DraftTransaction.ordinal)
    return list(db.scalars(query))


def others(db: Session, user_id: uuid.UUID, design_id: uuid.UUID, revision_id: uuid.UUID) -> list[dict[str, Any]]:
    """The user's drafts on other revisions of this design, e.g. one that was current when they started."""
    rows = db.execute(
        select(DesignDraft, DesignRevision.revision_number)
        .join(DesignRevision, DesignRevision.id == DesignDraft.base_revision_id)
        .where(DesignDraft.user_id == user_id, DesignDraft.design_id == design_id, DesignDraft.cursor > 0,
               DesignDraft.base_revision_id != revision_id)
        .order_by(DesignRevision.revision_number.desc())
    )  # fmt: skip
    return [{"revision_id": d.base_revision_id, "revision_number": n, "edits": d.cursor, "updated_at": d.updated_at}
            for d, n in rows]  # fmt: skip


def last_save(db: Session, draft: DesignDraft) -> dict[str, Any] | None:
    cs = db.get(ChangeSet, draft.change_set_id) if draft.change_set_id else None
    if cs is None:
        return None
    refused = db.scalars(
        select(DesignChange).where(DesignChange.change_set_id == cs.id, DesignChange.status == ChangeStatus.REFUSED)
        .order_by(DesignChange.ordinal).limit(100)
    )  # fmt: skip
    return {
        "change_set_id": cs.id,
        "status": cs.status.value,
        "error_code": cs.error_code,
        "error_message": cs.error_message,
        "refused": [{"target": r.target, "reason": r.status_reason or ""} for r in refused],
    }


def _open(
    db: Session, ctx: AuthContext, design_id: uuid.UUID, revision_id: uuid.UUID
) -> tuple[Design, DesignRevision, DesignDraft | None]:
    """The caller's draft, locked for writing, after checking that they may edit this design now."""
    design, project, _ = design_svc.get_design(db, ctx.user.id, design_id, ProjectRole.EDITOR, action="edit designs")
    access.ensure_active(project)
    revision = design_svc.resolve_parsed_revision(db, design, revision_id)
    draft = find(db, ctx.user.id, revision.id, lock=True)
    if draft is not None and draft.change_set_id is not None:
        cs = db.get(ChangeSet, draft.change_set_id)
        if cs is not None and cs.status == ChangeSetStatus.APPLYING:
            raise APIError(409, "save_in_progress", "These edits are being saved. Wait for that to finish.")
    return design, revision, draft


def _conflict() -> APIError:
    message = "This board has been edited in another tab or window. Reload to continue from there."
    return APIError(409, "draft_conflict", message)


def _outdated() -> APIError:
    return APIError(409, "base_not_current", "The design has a newer revision than the one you edited.")


def update(
    db: Session,
    ctx: AuthContext,
    design_id: uuid.UUID,
    revision_id: uuid.UUID,
    *,
    version: uuid.UUID | None,
    next_version: uuid.UUID,
    keep: int,
    append: list[tuple[str, list[dict[str, Any]]]],
    cursor: int,
) -> DesignDraft:
    """Keep the first ``keep`` transactions, add ``append`` behind them, and put ``cursor`` of them in effect.

    ``version`` is the state the caller started from and ``next_version`` names the new one, so a request
    that is repeated because its answer got lost changes nothing."""
    design, revision, draft = _open(db, ctx, design_id, revision_id)
    if draft is not None and draft.version == next_version:
        return draft
    if draft is None and design.current_revision_id != revision.id:
        raise _outdated()  # too late to begin one, or to go on with one that another tab has saved
    if (draft.version if draft is not None else None) != version:
        raise _conflict()
    kept, held = 0, 0
    if draft is not None:
        size = func.coalesce(func.sum(func.jsonb_array_length(DraftTransaction.changes)), 0)
        stored = select(func.count(), size).where(
            DraftTransaction.draft_id == draft.id, DraftTransaction.ordinal < keep
        )
        kept, held = db.execute(stored).one()
    if kept != keep or cursor > keep + len(append):
        raise APIError(422, "invalid_draft", "The edit history doesn't add up.")
    if keep + len(append) > MAX_TRANSACTIONS or held + sum(len(c) for _, c in append) > MAX_DRAFT_CHANGES:
        raise APIError(422, "draft_full", "This is as much as VIA keeps unsaved. Save the board to go on.")
    if draft is None:
        draft = DesignDraft(project_id=design.project_id, design_id=design.id, base_revision_id=revision.id,
                            user_id=ctx.user.id, version=next_version, cursor=0)  # fmt: skip
        db.add(draft)
        try:
            db.flush()
        except IntegrityError:  # another tab created it a moment ago
            db.rollback()
            raise _conflict() from None
    db.execute(delete(DraftTransaction).where(DraftTransaction.draft_id == draft.id, DraftTransaction.ordinal >= keep))
    db.add_all(
        DraftTransaction(draft_id=draft.id, ordinal=i, label=label, changes=made)
        for i, (label, made) in enumerate(append, start=keep)
    )
    draft.version, draft.cursor = next_version, cursor
    db.flush()
    return draft


def discard(db: Session, ctx: AuthContext, design_id: uuid.UUID, revision_id: uuid.UUID) -> None:
    _, _, draft = _open(db, ctx, design_id, revision_id)
    if draft is not None:
        db.delete(draft)


def net_changes(
    db: Session,
    storage: StorageBackend,
    ctx: AuthContext,
    design_id: uuid.UUID,
    revision_id: uuid.UUID,
    version: uuid.UUID | None,
) -> tuple[Design, DesignRevision, DesignDraft | None, list[Change]]:
    """What the draft changes altogether, checked against the revision it is for."""
    design, revision, draft = _open(db, ctx, design_id, revision_id)
    if design.current_revision_id != revision.id:
        raise _outdated()
    if (draft.version if draft is not None else None) != version:
        raise _conflict()
    if draft is None:
        return design, revision, None, []
    made = [as_change(c) for t in transactions(db, draft)[: draft.cursor] for c in t.changes]
    try:
        net = collapse(made)
    except ValueError as exc:
        raise APIError(422, "invalid_change", f"{exc}.") from None
    return design, revision, draft, without_noops(changes_svc.check(_load_design(db, storage, revision), net))


def save(
    db: Session,
    storage: StorageBackend,
    ctx: AuthContext,
    design_id: uuid.UUID,
    revision_id: uuid.UUID,
    version: uuid.UUID | None,
    client: ClientInfo,
) -> ChangeSet:
    """A change set with the net effect of the draft, ready to be applied."""
    design, revision, draft, net = net_changes(db, storage, ctx, design_id, revision_id, version)
    if draft is None or not net:
        raise APIError(422, "empty_change_set", "There is nothing to save: the board is as it was.")
    failed = db.get(ChangeSet, draft.change_set_id) if draft.change_set_id else None
    if failed is not None and failed.status == ChangeSetStatus.FAILED:
        db.delete(failed)  # the attempt this one replaces; the activity log keeps the record
    cs = changes_svc.store(db, ctx, design, revision, summary(net), net, None, client)
    draft.change_set_id = cs.id
    return cs


def fill_job_id(user_id: uuid.UUID, revision_id: uuid.UUID, version: uuid.UUID | None) -> str:
    """One per person and state of the draft, so nobody can ask for another person's."""
    return f"fill-{user_id}-{revision_id}-{version or 'base'}"


def filled(
    db: Session,
    storage: StorageBackend,
    revision_id: uuid.UUID,
    changes: list[dict[str, Any]],
    settings: Settings,
    limits: SandboxLimits,
) -> bytes:
    """Worker side: the zones' copper once ``changes`` are made, as gzipped JSON.

    ``{"status": "done", "kicad_version", "rules", "ids": [zone id, ...], "copper": [[fill, ...], ...]}`` with a list
    for each zone, or ``{"status": "failed", "message"}``. A fill is as in the normalized design."""

    def failed(message: str) -> bytes:
        return gzip.compress(json.dumps({"status": "failed", "message": message}).encode())

    revision = db.get(DesignRevision, revision_id)
    source = source_file(db, revision) if revision is not None else None
    if source is None:
        return failed("The board's file is missing.")
    try:
        data = storage.get(source.storage_key)
    except (StorageError, OSError):
        return failed("The board's file couldn't be read. Try again shortly.")
    board = run_exporter(data, source.original_filename, changes, limits)
    if board.data is None or board.refused:
        return failed(board.refused[0][1] if board.refused else board.error_message or "The edits can't be written.")
    copper = fill_zones(board.data, source.original_filename, settings, limits, screen=True)
    if copper.data is None:
        return failed(copper.problem)
    head = {"status": "done", "kicad_version": copper.kicad_version, "rules": board.rules, "ids": board.zones}
    return gzip.compress(json.dumps(head)[:-1].encode() + b', "copper": ' + copper.data + b"}")


#: Changes that aren't "3 parts edited".
_IN_WORDS = {ChangeKind.SET_OUTLINE_RECT: "a new outline", ChangeKind.FILL_ZONES: "zones filled"}


def summary(changes: list[Change]) -> str:
    """What the history calls a save, e.g. "Studio: 3 parts edited, 1 part added, 2 tracks removed"."""
    verbs = {"edit": "edited", "add": "added", "remove": "removed"}
    nouns = {"component": "part", "graphic": "drawing"}
    count = next((ch for ch in changes if ch.kind == ChangeKind.SET_COPPER_LAYER_COUNT), None)
    made = Counter(tuple(ch.kind.value.split("_", 1)) for ch in changes if ch is not count and ch.kind not in _IN_WORDS)
    parts = [f"{n} {nouns.get(noun, noun)}{'' if n == 1 else 's'} {verbs[verb]}" for (verb, noun), n in made.items()]
    if count is not None:
        parts.append(f"{count.after['count']} copper layers instead of {count.before['count']}")
    parts += [words for kind, words in _IN_WORDS.items() if any(ch.kind == kind for ch in changes)]
    return "Studio: " + ", ".join(parts)
