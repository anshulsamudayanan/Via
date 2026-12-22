/** What Studio needs from the parsed design besides geometry: board facts, and single objects on request. */

import type { PCBDesign } from "@via/types";

import type { BoardInfo, SourceObject } from "@/lib/pcb/board-protocol";

import { boardGraphics } from "./scene";

export function boardInfo(design: PCBDesign): BoardInfo {
  const { schema_version, engine_version, source, title, layers, nets, constraints, bbox, stats, warnings, stackup } = design;
  const { closed, bbox: outlineBox, area } = design.outline;
  return { schema_version, engine_version, source, title, layers, nets, constraints, bbox, stats, warnings, stackup, outline: { closed, bbox: outlineBox, area } };
}

export function sourceObject(design: PCBDesign, kind: SourceObject["kind"], index: number): SourceObject | null {
  const list = { track: design.tracks, via: design.vias, zone: design.zones, graphic: boardGraphics(design) }[kind];
  const object = list[index];
  return object ? ({ kind, object } as SourceObject) : null;
}
