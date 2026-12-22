"""Parse a board with the project file next to it, as VIA does with an uploaded .zip.

Usage: python -I parse_project.py BOARD. Prints the parsed design.
"""

import io
import sys
import zipfile
from pathlib import Path

from via_pcb.project import parse_project

board = Path(sys.argv[1])
archive = io.BytesIO()
with zipfile.ZipFile(archive, "w") as z:
    for f in (board, board.with_suffix(".kicad_pro")):
        z.write(f, f.name)
sys.stdout.write(parse_project(archive.getvalue(), filename=f"{board.stem}.zip").model_dump_json())
