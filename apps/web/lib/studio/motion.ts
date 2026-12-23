import type { Point } from "@via/types";

import type { RenderComponent } from "@/lib/pcb/render-model";

import type { Edit } from "./edits";
import type { Drawable } from "./live-board";

/** Something that is moved with the pointer: objects as they are (`Carry`), a track between its neighbours (`TrackDrag`), or a corner or edge of a shape (`Reshape`). */
export interface Motion {
  /** How far it has been moved. */
  readonly shift: Point;
  /** The point that is kept on the grid, where it is now. */
  readonly lead: Point;
  /** Moves everything by a distance, then the lead onto the grid. */
  moveBy(x: number, y: number, snapped?: Snap): void;
  edits(): Edit[];
  /** Objects of the scene that are drawn by this meanwhile, not by the board. */
  taken(): number[];
  /** What keeps its shape: traced once, and drawn moved by `shift`. */
  rigid(): { drawing: Drawable; boxes: readonly RenderComponent[] } | null;
  /** What doesn't, as it is now: copper, and drawings. */
  copper(): Drawable | null;
  /** Tells where places on the moved objects are now: an object of the scene, and the place as it was. */
  places(): (i: number, p: Point) => Point;
}
export type Snap = (x: number, y: number) => readonly [number, number];
export const NO_SNAP: Snap = (x, y) => [x, y];
