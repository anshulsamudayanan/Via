# SPDX-License-Identifier: GPL-3.0-or-later
"""Open a board with KiCad's own code, and write down how much of everything is on it.

    python3 open_board.py board.kicad_pcb counts.json

A program of its own, like ``fill_zones.py``. It writes ``{"opens": false}`` when KiCad refuses the file, and otherwise
``{"opens": true, "counts": {"components": 63, ...}}``.
"""

import json
import sys

import pcbnew


def count(board):
    tracks = [t.Type() for t in board.GetTracks()]
    vias = tracks.count(pcbnew.PCB_VIA_T)
    return {
        "components": len(board.GetFootprints()),
        "pads": len(board.GetPads()),
        "tracks": len(tracks) - vias,
        "vias": vias,
        "zones": len(board.Zones()),
        "nets": board.GetNetCount() - 1,  # KiCad counts "no net" as one
        "copper_layers": board.GetCopperLayerCount(),
    }


def main(source, target):
    board = pcbnew.LoadBoard(source)
    with open(target, "w") as fh:
        json.dump({"opens": False} if board is None else {"opens": True, "counts": count(board)}, fh)


if __name__ == "__main__":
    main(*sys.argv[1:])
