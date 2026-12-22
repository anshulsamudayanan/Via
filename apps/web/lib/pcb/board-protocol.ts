/** Messages between the board loader and its Web Worker. */

import type { DesignStats, Graphic, PCBDesign, Track, ViaDef, Zone } from "@via/types";

import type { NetGeometry } from "./overlay";
import type { Scene } from "@/lib/studio/scene";

import type { RenderModel } from "./render-model";

/** Everything about a board except its object lists (which stay in the worker). */
export type BoardInfo = Omit<PCBDesign, "components" | "tracks" | "vias" | "zones" | "graphics" | "outline"> & {
  outline: Omit<PCBDesign["outline"], "graphics">;
};

/** One object exactly as parsed, fetched when it is inspected. */
export type SourceObject =
  | { kind: "track"; object: Track }
  | { kind: "via"; object: ViaDef }
  | { kind: "zone"; object: Zone }
  | { kind: "graphic"; object: Graphic };

export type ToWorker =
  | { type: "load"; url: string; studio?: boolean }
  | { type: "nets"; id: number; names: string[] }
  | { type: "object"; id: number; kind: SourceObject["kind"]; index: number };

export type FromWorker =
  | { type: "loaded"; model: RenderModel; stats: DesignStats; durationMs: number; studio?: { scene: Scene; info: BoardInfo } }
  | { type: "error"; status: number; code: string; message: string }
  | { type: "nets"; id: number; geometry: NetGeometry }
  | { type: "object"; id: number; result: SourceObject | null };
