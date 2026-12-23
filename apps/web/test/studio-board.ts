import type { PCBDesign } from "@via/types";

import type { StudioBoard } from "@/lib/pcb/board-loader";
import { boardInfo } from "@/lib/studio/board-info";
import { boardObjects } from "@/lib/studio/board-objects";
import { buildScene, studioModel } from "@/lib/studio/scene";

/** A design as Studio gets it from the board loader. */
export function openBoard(d: PCBDesign): StudioBoard {
  const model = studioModel(d);
  return {
    model, stats: d.stats, scene: buildScene(d, model), info: boardInfo(d), objects: boardObjects(d), dispose: () => undefined,
    nets: async () => ({ segments: [], circles: [] }),
    via: async (i) => d.vias[i] ?? null,
  };
}
