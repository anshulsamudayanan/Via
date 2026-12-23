/** Messages between the board loader and its Web Worker. */

import type { DesignStats, PCBDesign, ViaDef } from "@via/types";

import type { NetGeometry } from "./overlay";
import type { BoardObjects } from "@/lib/studio/board-objects";
import type { Scene } from "@/lib/studio/scene";

import type { RenderModel } from "./render-model";

/** Everything about a board except its object lists (which stay in the worker). */
export type BoardInfo = Omit<PCBDesign, "components" | "tracks" | "vias" | "zones" | "graphics" | "texts" | "outline"> & {
  outline: Omit<PCBDesign["outline"], "graphics">;
};

export type ToWorker =
  | { type: "load"; url: string; studio?: boolean }
  | { type: "nets"; id: number; names: string[] }
  | { type: "via"; id: number; index: number };

export type FromWorker =
  | { type: "loaded"; model: RenderModel; stats: DesignStats; durationMs: number; studio?: { scene: Scene; info: BoardInfo; objects: BoardObjects } }
  | { type: "error"; status: number; code: string; message: string }
  | { type: "nets"; id: number; geometry: NetGeometry }
  | { type: "via"; id: number; via: ViaDef | null };
