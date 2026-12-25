"""Export a change set from stdin, put KiCad's copper into a board or convert one, inside VIA's parser sandbox.

Input on stdin: one line of JSON, then the file's bytes (a board or a KiCad project archive). It reads
nothing else and has no network, database or storage access. The line says what to do:

* ``{"filename": ..., "changes": [...Change...]}``: write the changes into the file;
* ``{"filename": ..., "copper": [...]}``: put in what KiCad computed for the zones (see ``via_pcb.zone_fill``);
  with ``"screen": true`` the answer is that copper as JSON, as VIA's model holds it, instead of the file;
* ``{"filename": ..., "convert": true}``: make a KiCad board from a file of another tool (see ``via_pcb.convert``).

Output on stdout:

* success: ``VIAX`` + one line of JSON + ``\\n`` + the new file's bytes. For changes the line has ``applied``,
  ``refused`` (``[[i, reason]]``), ``board_member``, ``fill``, ``rules`` and ``zones`` (see ``ExportResult``), and for
  a conversion ``filename``, ``notes``, ``fill`` and ``rules`` (see ``ConversionResult``);
* failure: one JSON object ``{"ok": false, "error": {"code": ..., "message": ...}}``.
"""

from __future__ import annotations

import json
import sys
from typing import Any

from pydantic import ValidationError

from via_opt.changes import Change
from via_opt.export import ExportVerificationError, convert_board, export_changes, fill_board, zone_copper
from via_pcb.adapters import UnsupportedFormatError

MAGIC = b"VIAX"
MAX_INPUT_BYTES = 512 * 1024 * 1024


def _fail(code: str, message: str) -> int:
    sys.stdout.write(json.dumps({"ok": False, "error": {"code": code, "message": message}}))
    sys.stdout.flush()
    return 0


def main() -> int:
    raw = sys.stdin.buffer.read(MAX_INPUT_BYTES + 1)
    if len(raw) > MAX_INPUT_BYTES:
        return _fail("file_too_large", "Input exceeds the exporter limit.")
    header, sep, data = raw.partition(b"\n")
    try:
        spec = json.loads(header) if sep else None
        if not isinstance(spec, dict):
            raise ValueError("missing header")
        changes = [Change.model_validate(c) for c in spec.get("changes", [])]
        filename = spec.get("filename") if isinstance(spec.get("filename"), str) else None
    except (ValueError, ValidationError):
        return _fail("invalid_request", "The export request was malformed.")
    meta: dict[str, Any] = {"ok": True}
    try:
        if spec.get("convert"):
            made = convert_board(data, filename)
            meta |= {"filename": made.filename, "fill": made.fill, "rules": made.rules}
            meta["notes"] = [n.model_dump() for n in made.notes]
            out = made.data
        elif "copper" not in spec:
            result = export_changes(data, filename, changes)
            names = ("applied", "refused", "board_member", "fill", "rules", "zones")
            meta |= {name: getattr(result, name) for name in names}
            out = result.data
        elif spec.get("screen"):
            out = json.dumps(zone_copper(data, filename, spec["copper"]), separators=(",", ":")).encode()
        else:
            out = fill_board(data, filename, spec["copper"])
    except ExportVerificationError as exc:
        what = (
            "The KiCad board didn't match the original"
            if "convert" in spec
            else "The patched file didn't match the changes"
        )
        return _fail("export_verification_failed", f"{what}: {exc}")
    except (UnsupportedFormatError, UnicodeDecodeError, ValueError) as exc:
        return _fail("export_unsupported", str(exc)[:500] or "This file can't be patched.")
    except RecursionError:
        return _fail("invalid_file", "File structure is too deeply nested.")
    sys.stdout.buffer.write(MAGIC + json.dumps(meta, separators=(",", ":")).encode() + b"\n" + out)
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    sys.exit(main())
