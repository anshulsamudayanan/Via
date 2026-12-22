import type { PCBDesign } from "@via/types";

import type { StudioBoard } from "@/lib/pcb/board-loader";
import { boardInfo, sourceObject } from "@/lib/studio/board-info";
import { buildScene, studioModel } from "@/lib/studio/scene";

/** A design as Studio gets it from the board loader. */
export function openBoard(d: PCBDesign): StudioBoard {
  const model = studioModel(d);
  return {
    model, stats: d.stats, scene: buildScene(d, model), info: boardInfo(d), dispose: () => undefined,
    nets: async () => ({ segments: [], circles: [] }),
    object: async (kind, i) => sourceObject(d, kind, i),
  };
}
