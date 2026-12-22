/**
 * Parts, tracks and vias on their way to another place, with the copper that stays connected to them.
 *
 * They share one motion: mirrored (a flip to the other side), turned, then shifted. A drag across the board and a
 * single key press use the same code, and nothing changes until the caller commits `edits()`.
 */

import type { Footprint, Point } from "@via/types";

import { type Circle, type RenderComponent, renderComponent, type StrokeGroup } from "@/lib/pcb/render-model";
import { rotate } from "@/lib/pcb/geometry";

import { angle, applyState, carrier, type NewComponentState, type Placement, placementOf, round6 } from "./component-state";
import type { Edit, TrackState } from "./edits";
import { distanceTo } from "./hit-test";
import { addTrack, circleOf, type Drawable, type LiveBoard } from "./live-board";
import { KIND, SHAPE } from "./scene";

/** Something that is moved with the pointer: parts and copper as they are (`Carry`), or a track between its neighbours (`TrackDrag`). */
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
  /** Copper that doesn't, as it is now. */
  copper(): Drawable | null;
  /** Tells where places on the moved objects are now: an object of the scene, and the place as it was. */
  places(): (i: number, p: Point) => Point;
}
export type Snap = (x: number, y: number) => readonly [number, number];
export const NO_SNAP: Snap = (x, y) => [x, y];

export interface Passenger {
  id: string;
  /** Its object in the scene, unless it isn't on the board yet. */
  at?: number;
  /** The part as it was picked up. */
  part: Footprint;
  /** For a part that isn't on the board yet: what to add. */
  create?: Omit<NewComponentState, keyof Placement>;
}

/** What is to be moved. */
export interface Load {
  parts?: readonly Passenger[];
  /** Tracks and vias, as objects of the scene. Of a track that isn't moved as a whole: the one end that is. */
  copper?: ReadonlyMap<number, "whole" | "start" | "end">;
}

/** Which ends of a straight track are held: each by the part with that place in the list, or by the motion itself. */
interface Held {
  start?: number;
  end?: number;
}
const MOTION = -1;

const EPS = 1e-6;
const same = (a: Point, b: Point) => Math.abs(a.x - b.x) <= EPS && Math.abs(a.y - b.y) <= EPS;

/** What makes a track end at other points. Nothing when they are where it ends now; its removal when they are one point. */
export function trackEdit(live: LiveBoard, i: number, to: TrackState): Edit[] {
  const was = live.track(i);
  const { start, end } = { ...was, ...to };
  if (same(start, end)) return [{ kind: "remove_track", target: live.target(i), after: {} }];
  const after: TrackState = { ...(same(start, was.start) ? {} : { start }), ...(same(end, was.end) ? {} : { end }), ...(to.layer && to.layer !== was.layer ? { layer: to.layer } : {}) };
  return Object.keys(after).length ? [{ kind: "edit_track", target: live.target(i), after }] : [];
}

/** Where an end of a track is, once the track is as `to` says. */
export function endAt(live: LiveBoard, i: number, p: Point, to: TrackState | undefined): Point {
  return (same(p, live.track(i).start) ? to?.start : to?.end) ?? p;
}

export class Carry implements Motion {
  shift: Point = { x: 0, y: 0 };
  readonly passengers: readonly Passenger[];
  private readonly own: ReadonlyMap<number, "whole" | "start" | "end">;
  private turn = 0;
  private mirrored = false;
  private ghost: { drawing: Drawable; boxes: readonly RenderComponent[] } | null = null;
  private held: { tracks: Map<number, Held>; vias: Map<number, number> } | null = null;

  constructor(
    private readonly live: LiveBoard,
    { parts = [], copper = new Map() }: Load,
    /** Turns and flips go around this point. */
    private readonly pivot: Point,
    private readonly follow: boolean,
    /** Kept on the grid. By default that is the first part. */
    private readonly anchor: Placement = parts[0] ? placementOf(parts[0].part) : { ...pivot, rotation: 0, side: "top" },
  ) {
    this.passengers = parts;
    this.own = copper;
  }

  /** Where something goes that is at `p` when it is picked up. */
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

  private point = ({ x, y }: Point): Point => {
    const to = this.place({ x, y, rotation: 0, side: "top" });
    return { x: to.x, y: to.y };
  };

  get lead(): Placement {
    return this.place(this.anchor);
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

  moveBy(x: number, y: number, snapped = NO_SNAP): void {
    this.shift = { x, y };
    const { lead } = this;
    const [gx, gy] = snapped(lead.x, lead.y);
    this.shift = { x: x + gx - lead.x, y: y + gy - lead.y };
  }

  edits(): Edit[] {
    const { live } = this;
    const edits: Edit[] = [];
    for (const { id, at, part, create } of this.passengers) {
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
      if (Object.keys(after).length) edits.push({ kind: "edit_component", target: live.target(at!), after });
    }
    const { tracks, vias } = this.followers();
    for (const [i, p] of vias) if (!same(p, live.via(i))) edits.push({ kind: "edit_via", target: live.target(i), after: p });
    for (const [i, to] of tracks) edits.push(...trackEdit(live, i, to));
    return edits;
  }

  // ---------------------------------------------------------------- copper

  taken(): number[] {
    const { tracks, vias } = this.holding();
    return [...this.passengers.flatMap((p) => p.at ?? []), ...tracks.keys(), ...vias.keys()];
  }

  /** Where the held tracks and vias are now. */
  private followers(): { tracks: Map<number, TrackState>; vias: Map<number, Point> } {
    const { live, own, mirrored } = this;
    const { tracks, vias } = this.holding();
    const carriers = this.passengers.map(({ part }) => carrier(placementOf(part), this.place(placementOf(part))));
    const move = (by: number) => carriers[by] ?? this.point;
    return {
      vias: new Map([...vias].map(([i, by]) => [i, move(by)(live.via(i))])),
      tracks: new Map([...tracks].map(([i, { start, end }]) => {
        const t = live.track(i);
        return [i, {
          ...(start === undefined ? {} : { start: move(start)(t.start) }),
          ...(end === undefined ? {} : { end: move(end)(t.end) }),
          ...(mirrored && own.get(i) === "whole" ? { layer: live.flip(t.layer) } : {}),
        }];
      })),
    };
  }

  /**
   * The copper that is moved, and what is attached to it and to the parts' pads: vias centred in a pad, and straight
   * tracks that end in a pad, a via or another track. A track stays behind when it is locked, an arc, or on a layer that
   * what holds it leaves when it is flipped.
   */
  private holding(): { tracks: Map<number, Held>; vias: Map<number, number> } {
    if (this.held) return this.held;
    const { live, own, passengers, mirrored } = this;
    const { scene: s, index, flip } = live;
    const tracks = new Map<number, Held>();
    const vias = new Map<number, number>();
    for (const [i, what] of own) {
      if (s.kind[i] === KIND.via) vias.set(i, MOTION);
      else tracks.set(i, { ...(what === "end" ? {} : { start: MOTION }), ...(what === "start" ? {} : { end: MOTION }) });
    }
    const inside = (k: number, i: number, at: number) => distanceTo(s, k, s.geom[s.geomStart[i]! + at]!, s.geom[s.geomStart[i]! + at + 1]!) <= EPS;
    /** What object `k` holds on to. A flip takes it to other layers, unless it goes through the whole board. */
    const hold = (k: number, by: number) => {
      const now = s.layerSets[s.layers[k]!]!;
      const then = mirrored && s.kind[k] !== KIND.via ? now.map(flip) : now;
      const [minX, minY, maxX, maxY] = s.bounds.subarray(4 * k, 4 * k + 4) as unknown as [number, number, number, number];
      index.each({ minX, minY, maxX, maxY }, (i) => {
        const on = s.layerSets[s.layers[i]!]!;
        if (s.locked[i] || own.has(i) || s.net[i] !== s.net[k] || !on.some((l) => now.includes(l)) || !on.some((l) => then.includes(l))) return;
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
        for (let k = (at ?? s.count) + 1; k < s.count && s.parent[k] === at; k++) hold(k, by);
      });
      for (const [i, by] of [...vias]) hold(i, by);
      for (const [i, what] of own) if (what === "whole" && s.kind[i] === KIND.track) hold(i, MOTION);
    }
    return (this.held = { tracks, vias });
  }

  // ---------------------------------------------------------------- drawing

  places(): (i: number, p: Point) => Point {
    const { live, live: { scene: { kind } } } = this;
    const { tracks, vias } = this.followers();
    return (i, p) => (kind[i] === KIND.track ? endAt(live, i, p, tracks.get(i)) : kind[i] === KIND.via ? (vias.get(i) ?? p) : this.point(p));
  }

  rigid(): { drawing: Drawable; boxes: readonly RenderComponent[] } {
    if (!this.ghost) {
      const { shift, live } = this;
      this.shift = { x: 0, y: 0 };
      const boxes = this.passengers.map(({ part }, i) => renderComponent(applyState(part, this.place(placementOf(part)), live.flip), i, live.kindOf));
      this.ghost = { drawing: this.draw(boxes, true) ?? live.drawable(boxes), boxes };
      this.shift = shift;
    }
    return this.ghost;
  }

  copper(): Drawable | null {
    return this.draw([], false);
  }

  /** `whole`: the tracks and vias that are moved as they are, otherwise those that follow. */
  private draw(parts: RenderComponent[], whole: boolean): Drawable | null {
    const { live, own } = this;
    const { tracks, vias } = this.followers();
    const wanted = (i: number) => (own.get(i) === "whole") === whole;
    const paths = new Map<string, Map<number, StrokeGroup>>();
    for (const [i, to] of tracks) {
      if (!wanted(i)) continue;
      const layer = to.layer ?? live.track(i).layer;
      if (!paths.has(layer)) paths.set(layer, new Map());
      addTrack(paths.get(layer)!, live.scene, i, to.start, to.end);
    }
    const circles: Circle[] = [...vias].filter(([i]) => wanted(i)).map(([i, p]) => circleOf({ ...live.via(i), ...p }));
    return paths.size || circles.length ? live.drawable(parts, new Map([...paths].map(([l, groups]) => [l, [...groups.values()]])), circles) : null;
  }
}
