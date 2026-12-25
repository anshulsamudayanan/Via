"""Compare VIA's reading of EAGLE boards with KiCad's: have KiCad import them, and read what it saved.

Writes ``tests/engineering/fixtures/kicad10/via_reference_v9.kicad_pcb``, KiCad's import of VIA's own EAGLE fixture,
which ``tests/engineering/test_eagle.py`` compares with VIA's reading. For the real boards it prints what is
different, and keeps nothing. KiCad 10 is the first whose ``kicad-cli`` can import.

Needs Docker and, for the real boards, ``scripts/fetch_real_fixtures.py``::

    .venv/bin/python scripts/kicad_import.py [board.brd ...] [--image kicad/kicad:10.0]
"""

from __future__ import annotations

import argparse
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from tests.engineering.kicad_reading import compare  # noqa: E402
from via_pcb import parse_pcb  # noqa: E402

FIXTURE = ROOT / "tests/engineering/fixtures/via_reference_v9.brd"
OUT = FIXTURE.parent / "kicad10/via_reference_v9.kicad_pcb"


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("boards", nargs="*", type=Path, help="EAGLE boards; without any, the fixture and the real ones")
    ap.add_argument("--image", default="kicad/kicad:10.0")
    args = ap.parse_args()
    boards = args.boards or [FIXTURE, *sorted((ROOT / "tests/engineering/real").glob("*.brd"))]
    with tempfile.TemporaryDirectory() as folder:
        work = Path(folder)
        work.chmod(0o777)  # KiCad runs as another user in its container
        for i, board in enumerate(boards):
            shutil.copy(board, work / f"{i}.brd")
            command = [
                "kicad-cli",
                "pcb",
                "import",
                "--format",
                "eagle",
                "-o",
                f"/work/{i}.kicad_pcb",
                f"/work/{i}.brd",
            ]
            docker = ["docker", "run", "--rm", "--network", "none", "-v", f"{work}:/work", args.image]
            subprocess.run([*docker, *command], check=True, capture_output=True, timeout=120)  # noqa: S603
            made = work / f"{i}.kicad_pcb"
            print(f"{board.name}:")
            print("\n".join(f"  {line}" for line in compare(parse_pcb(board), parse_pcb(made))) or "  the same")
            if board == FIXTURE:
                shutil.copyfile(made, OUT)
    return 0


if __name__ == "__main__":
    sys.exit(main())
