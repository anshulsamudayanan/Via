"""A board of another tool as a KiCad board: a new revision of the same design, which can be edited and optimized.

``request`` makes the revision, without a file. The import job sees that and has ``make_file`` make it from the parent's
file, in the parser's sandbox; from there on it is imported like an upload. The original stays as it is and can be made
the current revision again. What is different from it, or missing, is kept on the revision (``conversion["notes"]``).
"""

from __future__ import annotations

import hashlib
import io
import logging
import uuid
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from via_api.config import Settings
from via_api.eda import fill_zones, open_board
from via_api.errors import APIError
from via_api.models import DesignFile, DesignRevision
from via_api.models.enums import DesignFileKind, ProjectRole, RevisionStatus
from via_api.parsing.importer import source_file
from via_api.parsing.sandbox import SandboxLimits, run_converter
from via_api.services import access, activity
from via_api.services import designs as design_svc
from via_api.services.activity import ClientInfo
from via_api.services.auth import AuthContext
from via_api.storage import StorageBackend, StorageError, revision_object_key
from via_pcb import get_registry
from via_pcb.adapters import KiCadAdapter

logger = logging.getLogger("via_api.conversion")

DESIGN_CONVERTED = "design.converted"

#: Why a conversion didn't work: a code and a sentence for people, as ``mark_failed`` takes them.
Problem = tuple[str, str]


def request(db: Session, ctx: AuthContext, revision_id: uuid.UUID, client: ClientInfo) -> DesignRevision:
    """The revision that will hold the KiCad board. The caller queues its import."""
    source, design = design_svc.get_revision(db, ctx.user.id, revision_id)
    _, project, _ = design_svc.get_design(db, ctx.user.id, design.id, ProjectRole.EDITOR, action="convert designs")
    access.ensure_active(project)
    if source.status != RevisionStatus.READY:
        number = source.revision_number
        raise APIError(409, "not_parsed", f"Revision {number} is {source.status.value}, not parsed.")
    adapter = get_registry().get(source.source_format)
    if adapter.writable:
        raise APIError(409, "nothing_to_convert", "This is a KiCad board already.")
    number = design_svc.next_revision_number(db, design.id)  # locks the design: one conversion at a time
    made = db.scalar(
        select(DesignRevision).where(
            DesignRevision.parent_revision_id == source.id,
            DesignRevision.conversion.is_not(None),
            DesignRevision.status != RevisionStatus.FAILED,
        )
    )
    if made is not None:
        state = "is" if made.status == RevisionStatus.READY else "is being made"
        raise APIError(
            409,
            "already_converted",
            f"Revision {made.revision_number} {state} the KiCad board of revision {source.revision_number}.",
            {"revision_id": str(made.id), "revision_number": made.revision_number},
        )
    revision = DesignRevision(
        design_id=design.id,
        project_id=design.project_id,
        revision_number=number,
        status=RevisionStatus.PENDING,
        source_format=KiCadAdapter.format_id,
        source_sha256="",  # there is no file yet
        created_by_id=ctx.user.id,
        parent_revision_id=source.id,
        conversion={"from": adapter.display_name, "notes": []},
    )
    db.add(revision)
    db.flush()
    activity.record(
        db,
        DESIGN_CONVERTED,
        actor_id=ctx.user.id,
        client=client,
        project_id=design.project_id,
        target_type="design",
        target_id=design.id,
        details={"design": design.name, "revision": number, "from": source.revision_number},
    )
    return revision


def make_file(
    db: Session, storage: StorageBackend, revision: DesignRevision, settings: Settings, limits: SandboxLimits
) -> Problem | None:
    """Make the KiCad board of a revision that ``request`` made, and store it as its file. Commits.

    KiCad fills the zones if the board has its own rules, and opens the result: one that it refuses isn't stored."""
    assert revision.conversion is not None
    parent = db.get(DesignRevision, revision.parent_revision_id) if revision.parent_revision_id else None
    original = source_file(db, parent) if parent is not None else None
    if parent is None or original is None:
        return "source_unavailable", "The file of the original board is missing."
    try:
        data = storage.get(original.storage_key)
    except (StorageError, OSError):
        return "source_unavailable", "The original board could not be read from storage."
    if hashlib.sha256(data).hexdigest() != parent.source_sha256:
        return "integrity_error", "The stored file does not match the uploaded file."
    outcome = run_converter(data, original.original_filename, limits)
    if outcome.data is None or outcome.filename is None:
        return outcome.error_code or "conversion_failed", outcome.error_message or "The board couldn't be converted."

    made, name, notes = outcome.data, outcome.filename, outcome.notes
    if outcome.fill == "yes":
        filled = fill_zones(made, name, settings, limits)
        made = filled.data or made
        notes = [_about_zones(filled.data is not None, filled.kicad_version, filled.problem), *notes]
    kicad = open_board(made, name, settings, limits)
    if kicad and not kicad["opens"]:
        logger.error("KiCad can't open what the conversion of revision %s made", parent.id)
        return "kicad_cannot_open", f"KiCad {kicad['version']} can't open the board that VIA made. VIA didn't save it."

    sha, key = hashlib.sha256(made).hexdigest(), revision_object_key(revision.project_id, revision.id, "source")
    kind = "application/zip" if name.endswith(".zip") else "application/octet-stream"
    try:
        storage.put(key, io.BytesIO(made), content_type=kind, size=len(made))
    except StorageError:
        return "storage_error", "The KiCad board could not be saved. Try again shortly."
    db.add(
        DesignFile(
            revision_id=revision.id,
            project_id=revision.project_id,
            kind=DesignFileKind.SOURCE,
            storage_key=key,
            original_filename=name,
            content_type=kind,
            size_bytes=len(made),
            sha256=sha,
        )
    )
    revision.source_sha256, revision.kicad = sha, kicad
    revision.conversion = {**revision.conversion, "notes": notes}
    db.commit()
    return None


def _about_zones(filled: bool, version: str | None, problem: str) -> dict[str, Any]:
    if filled:
        by = f"KiCad {version}" if version else "KiCad"
        return {"code": "zones_filled", "message": f"{by} filled the zones, with the rules of the original."}
    return {"code": "zones_not_filled", "message": f"{problem} The zones have no copper yet: fill them (B) in Studio."}
