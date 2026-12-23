"""What VIA works out for a board with someone's unsaved edits: the copper KiCad pours into its zones, what the
analysis finds, and what the optimizer proposes.

Each runs in the worker on the board as saving the draft would make it. The answer waits in Redis for a while and
only the person who asked gets it; nothing is stored with the project, because the edits aren't part of it yet.
"""

from __future__ import annotations

import gzip
import hashlib
import json
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from sqlalchemy.orm import Session
from via_opt import Candidate, Change, Constraints, Objective, apply, as_edits, optimize

from via_api.config import Settings
from via_api.eda import fill_zones, run_drc
from via_api.models import DesignRevision
from via_api.parsing.importer import source_file
from via_api.parsing.sandbox import ExportOutcome, SandboxLimits, run_exporter, run_parser
from via_api.services import changes as changes_svc
from via_api.services.analysis import REIMPORT_FAILED, ReimportError, current_design
from via_api.storage import StorageBackend, StorageError
from via_pcb import PCBDesign
from via_pcb.analysis import default_engine


class Failed(Exception):
    """Why there is no answer, in words for the person who asked."""


@dataclass(frozen=True)
class Job:
    db: Session
    storage: StorageBackend
    revision: DesignRevision
    changes: list[dict[str, Any]]
    #: What was asked for besides the board: the analysis' or the optimizer's configuration.
    request: dict[str, Any]
    settings: Settings
    limits: SandboxLimits
    reimport: Callable[[uuid.UUID], Any]

    def source(self) -> tuple[bytes, str | None]:
        file = source_file(self.db, self.revision)
        if file is None:
            raise Failed("The board's file is missing.")
        try:
            return self.storage.get(file.storage_key), file.original_filename
        except (StorageError, OSError):
            raise Failed("The board's file couldn't be read. Try again shortly.") from None

    def design(self) -> PCBDesign:
        """The board with the edits. Its objects have the ids they have on the screen, whatever the file calls them."""
        try:
            design = current_design(self.db, self.storage, self.revision, self.reimport)
        except ReimportError:
            raise Failed(REIMPORT_FAILED[1]) from None
        except (StorageError, OSError, ValueError):
            raise Failed("The parsed design couldn't be loaded. Try again shortly.") from None
        return apply(design, [Change.model_validate(c) for c in self.changes], copy=False)


def job_id(
    kind: str, user_id: uuid.UUID, revision_id: uuid.UUID, version: uuid.UUID | None, request: str | None = None
) -> str:
    """One per person and state of the draft, so nobody can ask for another person's."""
    return "-".join([kind, str(user_id), str(revision_id), str(version or "base"), *([request] if request else [])])


def digest(request: dict[str, Any]) -> str:
    """A name for what was asked for, so that another question about the same board doesn't get this one's answer."""
    return hashlib.sha256(json.dumps(request, sort_keys=True).encode()).hexdigest()[:16]


def finding_id(fingerprint: str) -> uuid.UUID:
    """An id for a finding that isn't stored: the same issue has the same one."""
    return uuid.uuid5(uuid.NAMESPACE_OID, fingerprint)


def run(kind: str, db: Session, storage: StorageBackend, revision_id: uuid.UUID, *args: Any) -> bytes:
    """Worker side: gzipped JSON with ``status`` "done" and the answer, or "failed" and a ``message``."""
    revision = db.get(DesignRevision, revision_id)
    try:
        if revision is None:
            raise Failed("The board's file is missing.")
        return _KINDS[kind](Job(db, storage, revision, *args))
    except Failed as exc:
        return _packed({"status": "failed", "message": str(exc)})


def _packed(answer: dict[str, Any]) -> bytes:
    return gzip.compress(json.dumps(answer, separators=(",", ":")).encode())


def _exported(job: Job) -> tuple[ExportOutcome, bytes, str | None]:
    data, filename = job.source()
    board = run_exporter(data, filename, job.changes, job.limits)
    if board.data is None or board.refused:
        raise Failed(board.refused[0][1] if board.refused else board.error_message or "The edits can't be written.")
    return board, board.data, filename


def fill(job: Job) -> bytes:
    """``{"kicad_version", "rules", "ids": [zone id, ...], "copper": [[fill, ...], ...]}`` with a list for each zone.
    A fill is as in the normalized design."""
    board, file, filename = _exported(job)
    copper = fill_zones(file, filename, job.settings, job.limits, screen=True)
    if copper.data is None:
        raise Failed(copper.problem)
    head = {"status": "done", "kicad_version": copper.kicad_version, "rules": board.rules, "ids": board.zones}
    return gzip.compress(json.dumps(head)[:-1].encode() + b', "copper": ' + copper.data + b"}")


def check(job: Job) -> bytes:
    """``{"findings", "checks", "zones"}``: the analysis ``request`` describes, as an analysis run's config does, with
    KiCad's DRC on the file that saving would give. ``zones`` tells what became of their copper."""
    options = dict(job.request.get("options") or {})
    only = set(job.request.get("checks") or []) or None
    board, _, filename = _exported(job)
    file, zones = changes_svc.with_zones_filled(
        board, filename, lambda data, name: fill_zones(data, name, job.settings, job.limits)
    )
    design = job.design()
    if zones and zones["filled"]:
        poured = run_parser(file, filename, job.limits).design
        if poured is None:
            raise Failed("VIA couldn't read the board with its zones filled.")
        for zone, new in zip(design.zones, poured.zones, strict=True):
            zone.fills, zone.filled = new.fills, new.filled
    if only is None or "kicad_drc" in only:
        options["kicad_drc"] = run_drc(file, filename, job.settings, job.limits)
    result = default_engine().run(design, options=options, only=only)
    answer = {name: [x.model_dump(mode="json") for x in getattr(result, name)] for name in ("findings", "checks")}
    return _packed({"status": "done", **answer, "zones": zones, "config": job.request})


def propose(job: Job) -> bytes:
    """``{"candidates", "baseline", "pareto", "notes", "analysis"}`` as the optimizer gives them, each change with the
    ``edits`` that make it in Studio, or the reason why it is ``blocked`` there."""
    design, ask = job.design(), job.request
    result = optimize(
        design,
        [Objective(o) for o in ask["objectives"]],
        Constraints.model_validate(ask.get("constraints") or {}),
        ask.get("options"),
        {Objective(o): float(w) for o, w in (ask.get("weights") or {}).items()},
    )
    answer = result.model_dump(mode="json", exclude={"candidates"})
    candidates = [_with_edits(design, c, c.key in result.pareto) for c in result.candidates]
    return _packed({"status": "done", **answer, "candidates": candidates})


def _with_edits(design: PCBDesign, candidate: Candidate, pareto: bool) -> dict[str, Any]:
    changes = []
    for ch in candidate.changes:
        one: dict[str, Any] = {**ch.model_dump(mode="json"), "edits": [], "blocked": None}
        try:
            edits = as_edits(design, ch)
            one["edits"] = [e.model_dump(mode="json", include={"kind", "target", "after"}) for e in edits]
        except (LookupError, ValueError) as exc:
            one["blocked"] = str(exc).strip("'\"")
        changes.append(one)
    return {**candidate.model_dump(mode="json"), "changes": changes, "pareto": pareto}


_KINDS: dict[str, Callable[[Job], bytes]] = {"fill": fill, "check": check, "optimize": propose}
