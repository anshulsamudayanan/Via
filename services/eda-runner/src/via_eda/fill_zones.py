# SPDX-License-Identifier: GPL-3.0-or-later
"""Fill the copper zones of a board with KiCad's own code, and write down the copper.

    python3 fill_zones.py board.kicad_pcb fills.json

A program of its own: it uses KiCad as a library, so it is under KiCad's licence. The service starts it the way it
starts ``kicad-cli`` and reads the file it writes: ``{"zones": [[[layer, island, [x, y, x, y, ...]], ...], ...]}``,
with one list per zone in the order of the board file (empty for a keep-out area) and corners in nanometres.

Until version 5 KiCad drew the edge of a fill with a pen as wide as the zone's minimum width. Boards of that time get
copper that is smaller by half of it, so that together with the pen it is what KiCad computed.
"""

import json
import sys

import pcbnew

FIRST_WITHOUT_PEN = 20200000  # file versions of KiCad 5 are older, those of KiCad 6 newer
KEPT = 1_000  # nm: spokes may be exactly as wide as the pen, and mustn't disappear
ARC_ERROR = 5_000  # nm: how exactly KiCad's own filler draws curves


def for_a_pen(board, zone, layer, copper):
    """The copper as KiCad 5 stores it. It goes on under the pads it reaches, because KiCad 5 takes a pad as connected
    when its centre is in the copper."""
    pads = pcbnew.SHAPE_POLY_SET()
    for pad in board.GetPads():
        same = pad.GetNetCode() == zone.GetNetCode() and pad.IsOnLayer(layer)
        if same and copper.Collide(pad.GetPosition(), pad.GetBoundingRadius()):
            pad.TransformShapeToPolygon(pads, layer, 0, ARC_ERROR, pcbnew.ERROR_INSIDE)
    copper = pcbnew.SHAPE_POLY_SET(copper)
    copper.Unfracture()
    copper.BooleanAdd(pads)
    copper.Deflate(max(zone.GetMinThickness() // 2 - KEPT, 0), pcbnew.CORNER_STRATEGY_ROUND_ALL_CORNERS, ARC_ERROR)
    copper.Fracture()
    return copper


def main(source, target):
    board = pcbnew.LoadBoard(source)
    zones = list(board.Zones())
    pcbnew.ZONE_FILLER(board).Fill(board.Zones())
    out = []
    for zone in zones:
        fills = []
        for layer in [] if zone.GetIsRuleArea() else zone.GetLayerSet().Seq():
            copper = zone.GetFilledPolysList(layer)
            if board.GetFileFormatVersionAtLoad() < FIRST_WITHOUT_PEN:
                copper = for_a_pen(board, zone, layer, copper)
            for i in range(copper.OutlineCount()):
                line = copper.Outline(i)
                points = (line.CPoint(k) for k in range(line.PointCount()))
                fills.append(
                    [pcbnew.LSET.Name(layer), zone.IsIsland(layer, i), [v for p in points for v in (p.x, p.y)]]
                )
        out.append(fills)
    with open(target, "w") as fh:
        json.dump({"zones": out}, fh, separators=(",", ":"))


if __name__ == "__main__":
    main(*sys.argv[1:])
