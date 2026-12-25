"""Small IPC-2581 files, written by hand: a board of 9 x 9 mm with two copper layers, and what a test puts on it."""

from __future__ import annotations

from via_pcb import PCBDesign, parse_pcb


def ipc(
    features: str = "",
    *,
    layers: str = "",
    step: str = "",
    content: str = "",
    profile: str = '<PolyStepSegment x="9" y="0"/><PolyStepSegment x="9" y="9"/><PolyStepSegment x="0" y="9"/>',
    units: str = "MILLIMETER",
    software: str = "",
    root: str = 'revision="C"',
    mode: str = "USERDEF",
) -> bytes:
    return f"""<?xml version="1.0"?><IPC-2581 {root}><Content><FunctionMode mode="{mode}"/>{content}</Content>
<HistoryRecord><FileRevision><SoftwarePackage name="{software}"/></FileRevision></HistoryRecord>
<Ecad><CadHeader units="{units}"/><CadData>
<Layer name="T" layerFunction="SIGNAL" side="TOP" polarity="POSITIVE"/>
<Layer name="B" layerFunction="SIGNAL" side="BOTTOM" polarity="POSITIVE"/>
<Layer name="D" layerFunction="DRILL" side="ALL" polarity="POSITIVE"/>
<Layer name="S" layerFunction="SILKSCREEN" side="TOP" polarity="POSITIVE"/>{layers}
<Step name="B"><Profile><Polygon><PolyBegin x="0" y="0"/>{profile}</Polygon></Profile>{step}{features}</Step>
</CadData></Ecad></IPC-2581>""".encode()


def on(layer: str, *sets: str) -> str:
    return f'<LayerFeature layerRef="{layer}">{"".join(sets)}</LayerFeature>'


def lands(*spots: tuple[float, float], net: str = "N", pin: str = "", d: float = 1) -> str:
    pads = "".join(f'<Pad><Location x="{x}" y="{y}"/><Circle diameter="{d}"/>{pin}</Pad>' for x, y in spots)
    return f'<Set net="{net}">{pads}</Set>'


def hole(x: float, y: float, d: float = 0.5, status: str = "VIA", net: str = "N") -> str:
    return f'<Set net="{net}"><Hole diameter="{d}" platingStatus="{status}" x="{x}" y="{y}"/></Set>'


LINE = (
    '<Features><Line startX="1" startY="1" endX="5" endY="1"><LineDesc lineWidth="0.2" lineEnd="ROUND"/></Line>'
    "</Features>"
)
SQUARE = ('<PolyBegin x="1" y="1"/><PolyStepSegment x="5" y="1"/><PolyStepSegment x="5" y="5"/>'
          '<PolyStepSegment x="1" y="5"/><PolyStepSegment x="1" y="1"/>')  # fmt: skip


def read(*args, **kw) -> PCBDesign:
    return parse_pcb(ipc(*args, **kw), filename="b.xml")
