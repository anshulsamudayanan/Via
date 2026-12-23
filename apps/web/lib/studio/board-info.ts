/** What Studio needs from the parsed design besides geometry. */

import type { PCBDesign } from "@via/types";

import type { BoardInfo } from "@/lib/pcb/board-protocol";

export function boardInfo(design: PCBDesign): BoardInfo {
  const { schema_version, engine_version, source, title, layers, nets, constraints, bbox, stats, warnings, stackup } = design;
  const { closed, bbox: outlineBox, area } = design.outline;
  return { schema_version, engine_version, source, title, layers, nets, constraints, bbox, stats, warnings, stackup, outline: { closed, bbox: outlineBox, area } };
}
