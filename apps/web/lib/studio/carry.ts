/**
 * Parts on their way to another place, with the copper that stays connected to them.
 *
 * They share one motion: mirrored (a flip to the other side), turned, then shifted. A drag across the board and a
 * single key press use the same code, and nothing changes until the caller commits `edits()`.
 */

import type { Footprint, Point } from "@via/types";

import { type Circle, type RenderComponent, renderComponent, type StrokeGroup } from "@/lib/pcb/render-model";
import { rotate } from "@/lib/pcb/geometry";

import { angle, applyState, carrier, type NewComponentState, type Placement, placementOf, round6 } from "./component-state";
import type { Edit } from "./edits";
import { distanceTo } from "./hit-test";
import { addTrack, type Drawable, type LiveBoard } from "./live-board";
import { KIND, SHAPE } from "./scene";

export interface Passenger {
  id: string;
  /** Its object in the scene, unless it isn't on the board yet. */
  at?: number;
  /** The part as it was picked up. */
  part: Footprint;
  /** For a part that isn't on the board yet: what to add. */
  create?: Omit<NewComponentState, keyof Placement>;
}

/** Which ends of a straight track are held, each by the passenger with that position in the list. */
interface Held {
  start?: number;
  end?: number;
}

const EPS = 1e-6;

export class Carry {
  shift: Point = { x: 0, y: 0 };
  private turn = 0;
  private mirrored = false;
  private ghost: Drawable | null = null;
  private boxes: RenderComponent[] = [];
  private held: { tracks: Map<number, Held>; vias: Map<number, number> } | null = null;

  constructor(
    private readonly live: LiveBoard,
    /** The first one is kept on the grid. */
    readonly passengers: readonly Passenger[],
    /** Turns and flips go around this point. */
    private readonly pivot: Point,
    private readonly follow: boolean,
  ) {}

  /** Where something goes that is at `p` when the parts are picked up. */
  place(p: Placement): Placement {
    const { pivot, turn, mirrored, shift } = this;
    const [x, y] = rotate([(p.x - pivot.x) * (mirrored ? -1 : 1), p.y - pivot.y], turn);
    return {
      x: round6(pivot.x + x + shift.x),
      y: round6(pivot.y + y + shift.y),
      rotation: angle(mirrored ? turn + 180 - p.rotation : turn + p.rotation),
      side: mirrored ? (p.side === "top" ? "bottom" : "top") : p.side,
    };
  }

  /** The part that is kept on the grid, where it is now. */
  get lead(): Placement {
    return this.place(placementOf(this.passengers[0]!.part));
  }

  /** Counter-clockwise, in degrees. */
  rotate(deg: number): void {
    this.turn = angle(this.turn + deg);
    this.ghost = null;
  }

  /** To the other side, left to right, as KiCad does it. */
  flip(): void {
    this.turn = angle(-this.turn);
    this.mirrored = !this.mirrored;
    this.ghost = this.held = null;
  }

  /** Moves everything by a distance, then the lead part onto the grid. */
  moveBy(x: number, y: number, snapped: (x: number, y: number) => readonly [number, number] = (a, b) => [a, b]): void {
    this.shift = { x, y };
    const { lead } = this;
    const [gx, gy] = snapped(lead.x, lead.y);
    this.shift = { x: x + gx - lead.x, y: y + gy - lead.y };
  }

  edits(): Edit[] {
    const { scene } = this.live;
    const edits: Edit[] = [];
    for (const { id, part, create } of this.passengers) {
      const from = placementOf(part);
      const to = this.place(from);
      if (create) {
        edits.push({ kind: "add_component", target: { kind: "component", id, label: create.reference }, after: { ...create, ...to } });
        continue;
      }
      const after: Partial<Placement> = {};
      if (to.x !== from.x || to.y !== from.y) Object.assign(after, { x: to.x, y: to.y });
      if (to.rotation !== from.rotation) after.rotation = to.rotation;
      if (to.side !== from.side) after.side = to.side;
      if (Object.keys(after).length) edits.push({ kind: "edit_component", target: { kind: "component", id, label: part.reference }, after });
    }
    if (!edits.length) return edits;
    const { tracks, vias } = this.followers();
    for (const [i, p] of vias) edits.push({ kind: "move_via", target: { kind: "via", id: scene.ids[i]!, label: scene.labels[i] }, after: p });
    for (const [i, ends] of tracks) edits.push({ kind: "set_track_ends", target: { kind: "track", id: scene.ids[i]!, label: scene.labels[i] }, after: ends });
    return edits;
  }

  // ---------------------------------------------------------------- copper that follows

  /** Tracks and vias being carried along: their objects in the scene. */
  attached(): number[] {
    const { tracks, vias } = this.holding();
    return [...tracks.keys(), ...vias.keys()];
  }

  /** Where the held ends and vias are now. */
  private followers(): { tracks: Map<number, { start?: Point; end?: Point }>; vias: Map<number, Point> } {
    const { geom, geomStart } = this.live.scene;
    const move = this.passengers.map(({ part }) => carrier(placementOf(part), this.place(placementOf(part))));
    const at = (i: number, k: number): Point => ({ x: geom[geomStart[i]! + k]!, y: geom[geomStart[i]! + k + 1]! });
    const { tracks, vias } = this.holding();
    return {
      vias: new Map([...vias].map(([i, by]) => [i, move[by]!(at(i, 0))])),
      tracks: new Map([...tracks].map(([i, { start, end }]) => [i, {
        ...(start === undefined ? {} : { start: move[start]!(at(i, 0)) }),
        ...(end === undefined ? {} : { end: move[end]!(at(i, 2)) }),
      }])),
    };
  }

  /**
   * What is attached to the parts' pads: vias centred in one, and straight tracks that end in one or in such a via.
   * A track stays behind when it is locked, an arc, or on a layer that the pad leaves when it is flipped.
   */
  private holding(): { tracks: Map<number, Held>; vias: Map<number, number> } {
    if (this.held) return this.held;
    const { live, passengers, mirrored } = this;
    const { scene: s, index, flip } = live;
    const tracks = new Map<number, Held>();
    const vias = new Map<number, number>();
    const inside = (k: number, i: number, at: number) => distanceTo(s, k, s.geom[s.geomStart[i]! + at]!, s.geom[s.geomStart[i]! + at + 1]!) <= EPS;
    /** What pad or via `k` holds on to, if it is on the layers `now` and will be on the layers `then`. */
    const hold = (k: number, now: readonly string[], then: readonly string[], by: number) => {
      const [minX, minY, maxX, maxY] = s.bounds.subarray(4 * k, 4 * k + 4) as unknown as [number, number, number, number];
      index.each({ minX, minY, maxX, maxY }, (i) => {
        const on = s.layerSets[s.layers[i]!]!;
        if (s.locked[i] || s.net[i] !== s.net[k] || !on.some((l) => now.includes(l)) || !on.some((l) => then.includes(l))) return;
        if (s.kind[i] === KIND.via && s.kind[k] === KIND.pad && !vias.has(i) && inside(k, i, 0)) vias.set(i, by);
        if (s.kind[i] !== KIND.track || s.shape[i] !== SHAPE.capsule) return;
        const held = { ...tracks.get(i) };
        if (held.start === undefined && inside(k, i, 0)) held.start = by;
        if (held.end === undefined && inside(k, i, 2)) held.end = by;
        if (held.start !== undefined || held.end !== undefined) tracks.set(i, held);
      });
    };
    if (this.follow) {
      passengers.forEach(({ at }, by) => {
        for (let k = (at ?? s.count) + 1; k < s.count && s.parent[k] === at; k++) {
          const now = s.layerSets[s.layers[k]!]!;
          hold(k, now, mirrored ? now.map(flip) : now, by);
        }
      });
      for (const [i, by] of [...vias]) hold(i, s.layerSets[s.layers[i]!]!, s.layerSets[s.layers[i]!]!, by);
    }
    return (this.held = { tracks, vias });
  }

  // ---------------------------------------------------------------- drawing

  /** The parts as they are now but for the shift, so they are traced once and then only moved along. */
  parts(): { drawing: Drawable; boxes: readonly RenderComponent[] } {
    if (!this.ghost) {
      const { shift } = this;
      this.shift = { x: 0, y: 0 };
      this.boxes = this.passengers.map(({ part }, i) => renderComponent(applyState(part, this.place(placementOf(part)), this.live.flip), i, this.live.kindOf));
      this.shift = shift;
      this.ghost = this.live.drawable(this.boxes);
    }
    return { drawing: this.ghost, boxes: this.boxes };
  }

  /** The tracks and vias that follow, where they are now. Null when there are none. */
  copper(): Drawable | null {
    const { live } = this;
    const { scene: s } = live;
    const { tracks, vias } = this.followers();
    if (!tracks.size && !vias.size) return null;
    const layers = new Map<string, Map<number, StrokeGroup>>();
    for (const [i, { start, end }] of tracks) {
      const layer = s.layerSets[s.layers[i]!]![0]!;
      if (!layers.has(layer)) layers.set(layer, new Map());
      addTrack(layers.get(layer)!, s, i, start, end);
    }
    const circles: Circle[] = [...vias].map(([i, p]) => ({ ...live.via(i), ...p }));
    return live.drawable([], new Map([...layers].map(([l, groups]) => [l, [...groups.values()]])), circles);
  }
}
