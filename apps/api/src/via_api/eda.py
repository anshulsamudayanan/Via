"""Client for the internal KiCad tool service (``services/eda-runner``) and what the worker does with it.

The worker already holds the file; it re-packs it in the parser sandbox (fixed names, only board +
project rule files) and sends that bundle to the service, which has no credentials and sits on an
internal-only network.

* DRC: KiCad's JSON report comes back and becomes findings via the ``kicad_drc`` check. If the service
  isn't configured or fails, the check is skipped with the reason.
* Filling zones: KiCad's copper comes back and is put into the file, or shown on a board that isn't
  saved yet (``fill_zones``). If that isn't possible, the zones stay as they are and the reason is told.
* Opening: KiCad opens every file that is uploaded or saved and says how many objects it finds, which
  is compared with VIA's own reading (``open_board``, ``differences``).
"""

from __future__ import annotations

import hashlib
import json
import logging
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from typing import Any

from sqlalchemy.orm import Session

from via_api.config import Settings
from via_api.models import DesignRevision
from via_api.models.enums import RevisionStatus
from via_api.parsing.importer import source_file
from via_api.parsing.sandbox import SandboxLimits, run_bundler, run_filler
from via_api.storage import ObjectNotFoundError, StorageBackend, StorageError
from via_pcb.adapters import KiCadAdapter

logger = logging.getLogger("via_api.eda")


#: More than this is no answer to a board VIA accepts (118,000 corners of copper are 4 MB).
MAX_ANSWER_BYTES = 128 * 1024 * 1024
BUSY_WAIT_SECONDS = 60
NOT_KICAD = {"error": "KiCad's design rule check needs a KiCad board. VIA's own checks ran on this one."}
NO_DRC = {"error": "KiCad DRC isn't configured on this server (VIA_EDA_URL is not set)."}


class EdaUnavailable(Exception):
    """The service couldn't be reached or answered with an unusable response."""


class EdaClient:
    def __init__(self, base_url: str, timeout_seconds: float) -> None:
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout_seconds

    def drc(self, bundle: bytes) -> dict[str, Any]:
        return self._post("drc", bundle)

    def fill(self, bundle: bytes) -> dict[str, Any]:
        return self._post("fill", bundle)

    def open(self, bundle: bytes) -> dict[str, Any]:
        return self._post("open", bundle)

    def _post(self, path: str, bundle: bytes, until: float | None = None) -> dict[str, Any]:
        """When KiCad is busy with other boards, this waits for it: an answer without KiCad's would be incomplete."""
        until = time.monotonic() + BUSY_WAIT_SECONDS if until is None else until
        req = urllib.request.Request(  # noqa: S310 - internal service URL from settings
            f"{self.base_url}/{path}",
            data=bundle,
            method="POST",
            headers={"Content-Type": "application/zip", "Content-Length": str(len(bundle))},
        )
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:  # noqa: S310
                body = resp.read(MAX_ANSWER_BYTES + 1)
        except urllib.error.HTTPError as exc:
            if exc.code == 503 and time.monotonic() < until:
                exc.close()
                time.sleep(2)
                return self._post(path, bundle, until)
            with exc:
                try:
                    payload = json.loads(exc.read())
                except ValueError:
                    payload = {}
            error = payload.get("error") if isinstance(payload, dict) else None
            message = error.get("message") if isinstance(error, dict) else None
            raise EdaUnavailable(message or f"The KiCad service answered with HTTP {exc.code}.") from exc
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            raise EdaUnavailable("The KiCad service couldn't be reached.") from exc
        if len(body) > MAX_ANSWER_BYTES:
            raise EdaUnavailable("KiCad's answer was too large.")
        try:
            payload = json.loads(body)
        except ValueError as exc:
            raise EdaUnavailable("The KiCad service returned an invalid response.") from exc
        if not isinstance(payload, dict):
            raise EdaUnavailable("The KiCad service returned an invalid response.")
        return payload


@dataclass(frozen=True)
class FillOutcome:
    """The file with its zones filled, or without ``data`` why it isn't."""

    data: bytes | None = None
    kicad_version: str | None = None
    problem: str = ""


def fill_zones(
    data: bytes, filename: str | None, settings: Settings, limits: SandboxLimits, *, screen: bool = False
) -> FillOutcome:
    """Have KiCad fill the zones of a board or project archive. ``screen``: only the copper, as JSON for the browser."""
    if not settings.eda_url:
        return FillOutcome(problem="KiCad isn't connected to this server.")
    bundled = run_bundler(data, filename, limits)
    if bundled.bundle is None:
        return FillOutcome(problem=bundled.error_message or "The design couldn't be prepared for KiCad.")
    try:
        payload = EdaClient(settings.eda_url, settings.eda_timeout_seconds).fill(bundled.bundle)
    except EdaUnavailable as exc:
        logger.warning("Filling zones: %s", exc)
        return FillOutcome(problem=str(exc))
    copper = payload.get("copper")
    if not payload.get("ok") or not isinstance(copper, dict) or not isinstance(copper.get("zones"), list):
        error = payload.get("error")
        message = error.get("message") if isinstance(error, dict) else None
        return FillOutcome(problem=str(message or "KiCad returned no copper.")[:500])
    done = run_filler(data, filename, copper["zones"], limits, screen=screen)
    if done.data is None:
        logger.warning("KiCad's copper wasn't usable: %s %s", done.error_code, done.error_message)
        return FillOutcome(problem=done.error_message or "KiCad's copper couldn't be used.")
    return FillOutcome(done.data, str(payload.get("kicad_version") or "") or None)


#: What ``open_board.py`` counts, and where VIA keeps its own number of the same (``DesignStats``).
COUNTED = {
    "components": "component_count", "pads": "pad_count", "tracks": "track_count", "vias": "via_count",
    "zones": "zone_count", "nets": "net_count", "copper_layers": "copper_layer_count",
}  # fmt: skip


def open_board(data: bytes, filename: str | None, settings: Settings, limits: SandboxLimits) -> dict[str, Any] | None:
    """Whether KiCad opens a board or project archive, and what it finds: ``{version, opens, counts}``.
    None when it couldn't be asked, which says nothing about the file."""
    if not settings.eda_url:
        return None
    bundled = run_bundler(data, filename, limits)
    if bundled.bundle is None:
        return None
    try:
        payload = EdaClient(settings.eda_url, settings.eda_timeout_seconds).open(bundled.bundle)
    except EdaUnavailable as exc:
        logger.warning("Opening a board in KiCad: %s", exc)
        return None
    error, board = payload.get("error"), payload.get("board")
    if isinstance(error, dict) and error.get("code") == "open_failed":  # KiCad itself gave up on it
        board = {"opens": False}
    if not isinstance(board, dict) or not isinstance(board.get("opens"), bool):
        logger.warning("Opening a board in KiCad: %s", error)
        return None
    counts = board.get("counts")
    if not isinstance(counts, dict):
        counts = {}
    return {
        "version": str(payload.get("kicad_version") or "") or None,
        "opens": board["opens"],
        "counts": {k: counts[k] for k in COUNTED if isinstance(counts.get(k), int)},
    }


def differences(kicad: dict[str, Any], object_counts: dict[str, Any]) -> list[dict[str, Any]]:
    """Where KiCad counts something else than VIA did when it read the same file."""
    return [{"what": what, "kicad": n, "via": object_counts.get(COUNTED[what])}
            for what, n in kicad["counts"].items() if n != object_counts.get(COUNTED[what])]  # fmt: skip


def open_revision(
    db: Session, storage: StorageBackend, revision: DesignRevision, settings: Settings, limits: SandboxLimits
) -> None:
    """Have KiCad open the file of an uploaded revision, and keep the answer. Commits."""
    if revision.status != RevisionStatus.READY or revision.kicad is not None:
        return
    if revision.source_format != KiCadAdapter.format_id:
        return
    try:
        revision.kicad = open_board(*_file_of(db, storage, revision), settings, limits)
    except LookupError as exc:
        logger.warning("Revision %s wasn't opened in KiCad: %s", revision.id, exc)
    db.commit()


def _file_of(db: Session, storage: StorageBackend, revision: DesignRevision) -> tuple[bytes, str | None]:
    """The file of a revision and its name. Raises ``LookupError`` with the reason when it can't be had."""
    source = source_file(db, revision)
    try:
        if source is None:
            raise ObjectNotFoundError("source row missing")
        data = storage.get(source.storage_key)
    except (ObjectNotFoundError, StorageError):
        raise LookupError("The uploaded file couldn't be read from storage.") from None
    if hashlib.sha256(data).hexdigest() != revision.source_sha256:
        raise LookupError("The stored file doesn't match the upload.")
    return data, source.original_filename


def kicad_drc_input(
    db: Session, storage: StorageBackend, revision: DesignRevision, settings: Settings, limits: SandboxLimits
) -> dict[str, Any]:
    """What the ``kicad_drc`` check needs: ``{report, rules, kicad_version, duration_seconds}`` or ``{error}``."""
    if revision.source_format != KiCadAdapter.format_id:
        return NOT_KICAD
    if not settings.eda_url:
        return NO_DRC
    try:
        return run_drc(*_file_of(db, storage, revision), settings, limits)
    except LookupError as exc:
        return {"error": str(exc)}


def run_drc(data: bytes, filename: str | None, settings: Settings, limits: SandboxLimits) -> dict[str, Any]:
    """KiCad's DRC on a board or project archive, as the ``kicad_drc`` check takes it."""
    if not settings.eda_url:
        return NO_DRC
    bundled = run_bundler(data, filename, limits)
    if bundled.bundle is None:
        return {"error": bundled.error_message or "The design couldn't be prepared for KiCad."}
    try:
        payload = EdaClient(settings.eda_url, settings.eda_timeout_seconds).drc(bundled.bundle)
    except EdaUnavailable as exc:
        logger.warning("KiCad DRC unavailable: %s", exc)
        return {"error": str(exc)}
    if not payload.get("ok"):
        error = payload.get("error") or {}
        return {"error": str(error.get("message") or "KiCad DRC failed.")[:500]}
    report = payload.get("report")
    if not isinstance(report, dict):
        return {"error": "KiCad DRC returned no report."}
    return {
        "report": report,
        "rules": payload.get("rules", "defaults"),
        "kicad_version": payload.get("kicad_version"),
        "duration_seconds": payload.get("duration_seconds"),
    }
