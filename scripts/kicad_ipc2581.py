"""Compare VIA's reading of IPC-2581 files with its reading of the KiCad boards they were made from.

KiCad can't read IPC-2581, but it writes it: the same board through two adapters has to be the same model. This has
KiCad export VIA's own fixtures and the real KiCad boards, in revisions B and C, and prints what is different. The
exports of the fixtures that ``tests/engineering/test_ipc2581.py`` uses are written to
``tests/engineering/fixtures/kicad_ipc2581``; nothing of the real boards is kept.

Some differences are expected, because the format or KiCad's export loses something; docs/ENGINEERING.md lists them.

Needs Docker and, for the real boards, ``scripts/fetch_real_fixtures.py``::

    .venv/bin/python scripts/kicad_ipc2581.py [board.kicad_pcb ...] [--images kicad/kicad:9.0.6 kicad/kicad:10.0]
"""

from __future__ import annotations

import argparse
import re
import shutil
import subprocess
import sys
import tempfile
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from tests.engineering.kicad_reading import compare  # noqa: E402
from via_pcb import parse_pcb  # noqa: E402

FIXTURES = ROOT / "tests/engineering/fixtures"
#: The exports that the tests read: from which KiCad, and in which revision.
KEPT = {("via_reference_v8", "9", "C"), ("via_everything_v9", "10", "B")}


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("boards", nargs="*", type=Path, help="KiCad boards; without any, the fixtures and the real ones")
    ap.add_argument("--images", nargs="+", default=["kicad/kicad:9.0.6", "kicad/kicad:10.0"])
    args = ap.parse_args()
    real = ROOT / "tests/engineering/real"
    boards = args.boards or [
        *(FIXTURES / f"{name}.kicad_pcb" for name in ("via_reference_v8", "via_features_v9", "via_everything_v9")),
        # KiCad 5's own names for the copper layers aren't in the file.
        *(b for b in sorted(real.glob("*.kicad_pcb")) if "_5." not in b.name),
    ]
    for image in args.images:
        with tempfile.TemporaryDirectory() as folder:
            work = Path(folder)
            work.chmod(0o777)  # KiCad runs as another user in its container
            for board in boards:  # under their own names: KiCad 9 renames a pin that is called like the file
                shutil.copy(board, work)
            export = "kicad-cli pcb export ipc2581 --version $0 -o $1.$0.xml $1"
            script = f"cd /work; for b in *.kicad_pcb; do echo B $b C $b; done | xargs -n 2 -P 4 sh -c '{export}'"
            docker = ["docker", "run", "--rm", "--network", "none", "-v", f"{work}:/work", image, "sh", "-c", script]
            subprocess.run(docker, check=True, capture_output=True, timeout=600)  # noqa: S603
            for board in boards:
                theirs = parse_pcb(board)
                for revision in "BC":
                    made = work / f"{board.name}.{revision}.xml"
                    ours = parse_pcb(made)
                    major = (ours.source.generator_version or "").split(".")[0]
                    different = compare(ours, theirs)
                    print(f"{board.stem}, KiCad {ours.source.generator_version}, revision {revision}: {len(different)}")
                    if revision == "B":  # names have fewer characters there
                        different = [d for d in different if "net is" not in d]
                    if len(different) > 20:
                        kinds = Counter(re.sub(r"^\S+ (pad \S* ?)?|[-+\d.]+", "", d) for d in different)
                        different = [f"{n} x {kind}" for kind, n in kinds.most_common()]
                    print("".join(f"  {line}\n" for line in different), end="")
                    if board.parent == FIXTURES and (board.stem, major, revision) in KEPT:
                        shutil.copyfile(made, FIXTURES / "kicad_ipc2581" / f"{board.stem}.xml")
    return 0


if __name__ == "__main__":
    sys.exit(main())
