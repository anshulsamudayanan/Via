/**
 * Objects of the board on their way to another place, with what stays connected or joined to them.
 *
 * They share one motion: mirrored (a flip to the other side), turned, then shifted. A drag across the board and a
 * single key press use the same code, and nothing changes until the caller commits `edits()`.
 */

import type { Footprint, Point } from "@via/types";

import { addStroke, type Circle, type RenderComponent, renderComponent, type StrokeGroup } from "@/lib/pcb/render-model";
import { rotate } from "@/lib/pcb/geometry";
import { uuid } from "@/lib/uuid";

import type { Ring } from "./board-objects";
import { angle, applyState, carrier, type NewComponentState, type Placement, placementOf, round6 } from "./component-state";
import type { Edit, TrackNow, TrackState } from "./edits";
import { distanceTo } from "./hit-test";
import { circleOf, type Drawable, type LiveBoard, type Own } from "./live-board";
import { type Motion, NO_SNAP } from "./motion";
import { added } from "./new-parts";
import { endsAt, ownEdits, stretched } from "./reshape";
import { KIND, SHAPE } from "./scene";
import { pointSegmentDistance, touch } from "./shapes";

export interface Passenger {
  id: string;
  /** Its object in the scene, unless it isn't on the board yet. */
  at?: number;
  /** The part as it was picked up. */
  part: Footprint;
  /** For a part that isn't on the board yet: what to add. */
  create?: Omit<NewComponentState, keyof Placement>;
}

/** A zone, drawing or text that is moved as it is. */
export interface Item {
  id: string;
  /** Its object in the scene, unless it isn't on the board yet. */
  at?: number;
  /** As it was picked up. */
  own: Own;
}

/** What is to be moved. */
export interface Load {
  parts?: readonly Passenger[];
  items?: readonly Item[];
  /** Tracks and vias, as objects of the scene. Of a track that isn't moved as a whole: the one end that is. */
  copper?: ReadonlyMap<number, "whole" | "start" | "end">;
}

/** Which ends of a straight track are held: each by the part with that place in the list, or by the motion itself. */
interface Held {
  start?: number;
  end?: number;
  /** What is attached to it between its ends, in order. Without `by` it stays where it is. */
  between?: readonly { at: Point; by: number | undefined }[];
}
const MOTION = -1;
/** A held track as it is now: from its start to its end, with a corner wherever it would lose what is attached to it. */
interface Bent {
  path: readonly Point[];
  layer: string;
}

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

/** A new track like another one, somewhere else. The server takes labels of up to 300 characters; a net's name can be longer. */
export const pieceOf = ({ width, layer, net }: TrackNow, start: Point, end: Point, id: string = uuid()): Edit => ({
  kind: "add_track", target: { kind: "track", id, label: net.slice(0, 300) }, after: { start, end, width, layer, net },
});

/** A place between the ends of a straight track where other copper of its net is attached. */
export interface Tie {
  object: number;
  /** The end of another track that is there. Null: the track runs through a pad or via. */
  which: "start" | "end" | null;
  at: Point;
  /** How far that is from the track's start, in mm. */
  along: number;
}

/** All of a track's, from its start on. */
export function tiesOf(live: LiveBoard, i: number): Tie[] {
  const { scene: s, index, copper } = live;
  const { start, end } = live.track(i);
  const [dx, dy] = [end.x - start.x, end.y - start.y];
  const length = Math.hypot(dx, dy);
  const ties: Tie[] = [];
  const add = (object: number, which: Tie["which"], p: Point) => {
    const along = ((p.x - start.x) * dx + (p.y - start.y) * dy) / length;
    if (along > EPS && along < length - EPS) ties.push({ object, which, at: { x: round6(start.x + (along / length) * dx), y: round6(start.y + (along / length) * dy) }, along });
  };
  const holds = (k: number, p: Point) => distanceTo(s, k, p.x, p.y) <= EPS;
  const [minX, minY, maxX, maxY] = s.bounds.subarray(4 * i, 4 * i + 4) as unknown as [number, number, number, number];
  index.each({ minX, minY, maxX, maxY }, (k) => {
    if (k === i || s.net[k] !== s.net[i] || !(copper.on(k) & copper.on(i))) return;
    if (s.kind[k] === KIND.track) {
      const t = live.track(k);
      for (const which of ["start", "end"] as const) if (holds(i, t[which])) add(k, which, t[which]);
    } else if ((s.kind[k] === KIND.pad || s.kind[k] === KIND.via) && !holds(k, start) && !holds(k, end) && touch(copper.shape(i), copper.shape(k))) {
      add(k, null, s.kind[k] === KIND.pad ? copper.pad(k).position : live.via(k));
    }
  });
  return ties.sort((a, b) => a.along - b.along);
}

/** Leaves out the corners that aren't needed: where the line goes straight on, and within `reach` of another one. */
function straightened(path: readonly Point[], reach: number): Point[] {
  const out = [path[0]!];
  const last = path.at(-1)!;
  for (let k = 1; k < path.length - 1; k++) {
    const [p, a, b] = [path[k]!, out.at(-1)!, path[k + 1]!];
    if (Math.min(Math.hypot(p.x - a.x, p.y - a.y), Math.hypot(p.x - last.x, p.y - last.y)) > reach && pointSegmentDistance(p.x, p.y, a.x, a.y, b.x, b.y) > 1e-5) out.push(p);
  }
  return [...out, last];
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
  private readonly items: readonly Item[];
  /** Lines and arcs that are joined to carried ones, by the ends that go along. */
  private joined: Map<number, Set<"start" | "end">> | null = null;

  constructor(
    private readonly live: LiveBoard,
    { parts = [], items = [], copper = new Map() }: Load,
    /** Turns and flips go around this point. */
    private readonly pivot: Point,
    private readonly follow: boolean,
    /** Kept on the grid. By default that is the first part. */
    private readonly anchor: Placement = parts[0] ? placementOf(parts[0].part) : { ...pivot, rotation: 0, side: "top" },
  ) {
    this.passengers = parts;
    this.items = items;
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
    this.ghost = this.held = this.joined = null;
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
    for (const { id, at, own } of this.items) edits.push(...(at === undefined ? [added(id, this.moved(own), live.can)] : ownEdits(live, at, this.moved(own))));
    for (const [i, own] of this.stretching()) edits.push(...ownEdits(live, i, own));
    const { tracks, vias } = this.followers();
    for (const [i, p] of vias) if (!same(p, live.via(i))) edits.push({ kind: "edit_via", target: live.target(i), after: p });
    for (const [i, { path, layer }] of tracks) {
      edits.push(...trackEdit(live, i, { start: path[0]!, end: path[1]!, layer }));
      for (let k = 2; k < path.length; k++) edits.push(pieceOf({ ...live.track(i), layer }, path[k - 1]!, path[k]!));
    }
    return edits;
  }

  taken(): number[] {
    const { tracks, vias } = this.holding();
    return [...this.passengers.flatMap((p) => p.at ?? []), ...this.items.flatMap((p) => p.at ?? []), ...this.stretching().keys(), ...tracks.keys(), ...vias.keys()];
  }

  // ---------------------------------------------------------------- zones, drawings and texts

  /** One of them where it is now. */
  private moved({ kind, now }: Own): Own {
    const { turn, mirrored, live: { flip, kindOf, layers: table } } = this;
    const ring = (r: Ring): Ring => r.map(([x, y]) => {
      const p = this.point({ x, y });
      return [p.x, p.y] as const;
    });
    if (kind === "zone") {
      const layers = mirrored ? table.map((l) => l.name).filter((l) => now.layers.some((was) => flip(was) === l)) : now.layers;
      return { kind, now: { ...now, outline: ring(now.outline), holes: now.holes.map(ring), layers } };
    }
    const layer = mirrored ? flip(now.layer) : now.layer;
    if (kind === "graphic") return { kind, now: { ...now, points: ring(now.points), layer } };
    // Only what belongs to a side is read from the other one when it is flipped.
    const turned = mirrored && (layer !== now.layer || kindOf(layer) === "copper");
    return { kind, now: { ...now, ...this.point(now), layer, rotation: angle(turn + (mirrored ? -now.rotation : now.rotation)), mirrored: now.mirrored !== turned } };
  }

  /** The lines and arcs that are joined to carried ones, where they are now. */
  private stretching(): Map<number, Own> {
    const { live, items, mirrored } = this;
    if (!this.joined) {
      this.joined = new Map();
      const carried = new Set(items.map(({ at }) => at));
      for (const { at, own: { kind, now } } of this.follow ? items : []) {
        if (at === undefined || kind !== "graphic" || (now.shape !== "line" && now.shape !== "arc") || (mirrored && live.flip(now.layer) !== now.layer)) continue;
        for (const p of [now.points[0]!, now.points.at(-1)!]) {
          for (const { i, end } of endsAt(live, now.layer, p, (k) => carried.has(k))) this.joined.set(i, (this.joined.get(i) ?? new Set()).add(end));
        }
      }
    }
    return new Map([...this.joined].map(([i, ends]) => {
      const g = live.graphic(i);
      const to = (end: "start" | "end", [x, y]: Ring[number]) => {
        const p = this.point({ x, y });
        return ends.has(end) ? ([p.x, p.y] as const) : undefined;
      };
      return [i, { kind: "graphic", now: stretched(g, to("start", g.points[0]!), to("end", g.points.at(-1)!)) }];
    }));
  }

  // ---------------------------------------------------------------- copper

  /** Where the held tracks and vias are now. */
  private followers(): { tracks: Map<number, Bent>; vias: Map<number, Point> } {
    const { live, own, mirrored } = this;
    const { tracks, vias } = this.holding();
    const carriers = this.passengers.map(({ part }) => carrier(placementOf(part), this.place(placementOf(part))));
    const move = (p: Point, by: number | undefined) => (by === undefined ? p : (carriers[by] ?? this.point)(p));
    return {
      vias: new Map([...vias].map(([i, by]) => [i, move(live.via(i), by)])),
      tracks: new Map([...tracks].map(([i, { start, end, between = [] }]) => {
        const t = live.track(i);
        const path = straightened([move(t.start, start), ...between.map(({ at, by }) => move(at, by)), move(t.end, end)], t.width / 2);
        return [i, { path, layer: mirrored && own.get(i) === "whole" ? live.flip(t.layer) : t.layer }];
      })),
    };
  }

  /**
   * The copper that is moved, and what is attached to it and to the parts' pads: vias centred in a pad, and straight
   * tracks that end in a pad, a via or another track, or run through a pad or via. A track stays behind when it is
   * locked, an arc, or on a layer that what holds it leaves when it is flipped.
   */
  private holding(): { tracks: Map<number, Held>; vias: Map<number, number> } {
    if (this.held) return this.held;
    const { live, own, passengers, mirrored } = this;
    const { scene: s, index, copper, flip } = live;
    const tracks = new Map<number, Held>();
    const vias = new Map<number, number>();
    for (const [i, what] of own) {
      if (s.kind[i] === KIND.via) vias.set(i, MOTION);
      else tracks.set(i, { ...(what === "end" ? {} : { start: MOTION }), ...(what === "start" ? {} : { end: MOTION }) });
    }
    const inside = (k: number, i: number, at: number) => distanceTo(s, k, s.geom[s.geomStart[i]! + at]!, s.geom[s.geomStart[i]! + at + 1]!) <= EPS;
    /** Whether they share a layer, also after a flip. That takes `k` to other layers, unless it goes through the whole board. */
    const meets = (k: number, i: number) => {
      const [now, on] = [s.layerSets[s.layers[k]!]!, s.layerSets[s.layers[i]!]!];
      return on.some((l) => now.includes(l)) && (!mirrored || s.kind[k] === KIND.via || on.some((l) => now.includes(flip(l))));
    };
    /** What object `k` holds on to. */
    const hold = (k: number, by: number) => {
      const [minX, minY, maxX, maxY] = s.bounds.subarray(4 * k, 4 * k + 4) as unknown as [number, number, number, number];
      index.each({ minX, minY, maxX, maxY }, (i) => {
        if (s.locked[i] || own.has(i) || s.net[i] !== s.net[k] || !meets(k, i)) return;
        if (s.kind[i] === KIND.via && s.kind[k] === KIND.pad && !vias.has(i) && inside(k, i, 0)) vias.set(i, by);
        if (s.kind[i] !== KIND.track || s.shape[i] !== SHAPE.capsule) return;
        const held = { ...tracks.get(i) };
        if (held.start === undefined && inside(k, i, 0)) held.start = by;
        if (held.end === undefined && inside(k, i, 2)) held.end = by;
        if (held.start !== undefined || held.end !== undefined || (s.kind[k] !== KIND.track && touch(copper.shape(i), copper.shape(k)))) tracks.set(i, held);
      });
    };
    if (this.follow) {
      passengers.forEach(({ at }, by) => {
        for (let k = (at ?? s.count) + 1; k < s.count && s.parent[k] === at; k++) hold(k, by);
      });
      for (const [i, by] of [...vias]) hold(i, by);
      for (const [i, what] of own) if (what === "whole" && s.kind[i] === KIND.track) hold(i, MOTION);
      // A track that goes along as a whole, from pad to pad of one part, takes its branches along.
      for (const [i, { start, end }] of [...tracks]) if (!own.has(i) && start !== undefined && start === end) hold(i, start);
      const carried = new Map(passengers.map(({ at }, by) => [at, by]));
      const holder = ({ object: k, which }: Tie) => (which ? tracks.get(k)?.[which] : s.kind[k] === KIND.via ? vias.get(k) : carried.get(s.parent[k]!));
      for (const [i, held] of tracks) {
        if (own.get(i) !== "whole") held.between = tiesOf(live, i).map((tie) => ({ at: tie.at, by: holder(tie), object: tie.object })).filter(({ object, by }) => by === undefined || meets(object, i));
      }
    }
    return (this.held = { tracks, vias });
  }

  // ---------------------------------------------------------------- drawing

  places(): (i: number, p: Point) => Point {
    const { live, live: { scene: { kind } } } = this;
    const { tracks, vias } = this.followers();
    const ends = (path: readonly Point[] | undefined) => path && { start: path[0]!, end: path.at(-1)! };
    return (i, p) => (kind[i] === KIND.track ? endAt(live, i, p, ends(tracks.get(i)?.path)) : kind[i] === KIND.via ? (vias.get(i) ?? p) : this.point(p));
  }

  rigid(): { drawing: Drawable; boxes: readonly RenderComponent[] } {
    if (!this.ghost) {
      const { shift, live } = this;
      this.shift = { x: 0, y: 0 };
      const boxes = this.passengers.map(({ part }, i) => renderComponent(applyState(part, this.place(placementOf(part)), live.flip), i, live.kindOf));
      this.ghost = { drawing: this.draw(boxes, true) ?? live.drawable({ parts: boxes }), boxes };
      this.shift = shift;
    }
    return this.ghost;
  }

  copper(): Drawable | null {
    return this.draw([], false);
  }

  /** `whole`: what is moved as it is, otherwise what follows. */
  private draw(parts: RenderComponent[], whole: boolean): Drawable | null {
    const { live } = this;
    const { tracks, vias } = this.followers();
    const wanted = (i: number) => (this.own.get(i) === "whole") === whole;
    const paths = new Map<string, Map<number, StrokeGroup>>();
    for (const [i, { path, layer }] of tracks) {
      if (!wanted(i)) continue;
      if (!paths.has(layer)) paths.set(layer, new Map());
      addStroke(paths.get(layer)!, live.track(i).width, path.slice(1).flatMap((b, k) => [path[k]!.x, path[k]!.y, b.x, b.y]));
    }
    const circles: Circle[] = [...vias].filter(([i]) => wanted(i)).map(([i, p]) => circleOf({ ...live.via(i), ...p }));
    const own = whole ? this.items.map((item) => this.moved(item.own)) : [...this.stretching().values()];
    return paths.size || circles.length || own.length ? live.drawable({ parts, tracks: new Map([...paths].map(([l, groups]) => [l, [...groups.values()]])), vias: circles, own }) : null;
  }
}
