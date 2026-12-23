/**
 * A straight track slid sideways, parallel to itself, with everything that is connected to it staying connected.
 *
 * At a corner the neighbour becomes longer or shorter, so all angles stay what they were. Where the track ends in
 * something that has to stay (a pad, a via, a junction, an arc), or runs through it, a short piece of new track leads
 * back there.
 */

import type { Point } from "@via/types";

import { addStroke, type StrokeGroup } from "@/lib/pcb/render-model";
import { uuid } from "@/lib/uuid";

import { endAt, pieceOf, tiesOf, trackEdit } from "./carry";
import { round6 } from "./component-state";
import type { Edit, TrackNow } from "./edits";
import { distanceTo } from "./hit-test";
import { addTrack, type Drawable, type LiveBoard } from "./live-board";
import { type Motion, NO_SNAP } from "./motion";
import { KIND, SHAPE } from "./scene";

const EPS = 1e-6;
/** Below this angle (its sine) a corner would run away from a track that is moved a little. */
const FLAT = 0.05;

type Which = "start" | "end";
/** A neighbour whose end stays on the dragged track. */
interface Neighbour {
  track: number;
  which: Which;
  /** Where on the dragged track that is, in mm from its start, and by how much this grows for each mm it is moved. */
  at: number;
  slope: number;
}
/** What the dragged track's own end does. */
type End = { kind: "free" } | ({ kind: "corner" } & Neighbour) | { kind: "fixed"; pieces: [string, string] };
/** A pad or via that the dragged track runs through, or another track that ends on it and has to stay. */
interface Stop {
  object: number;
  from: Point;
  at: number;
  piece: string;
}

export class TrackDrag implements Motion {
  shift: Point = { x: 0, y: 0 };
  /** How far it has been moved, in mm along `normal`. */
  private by = 0;
  private readonly track: TrackNow;
  private readonly length: number;
  private readonly along: Point;
  private readonly normal: Point;
  private readonly ends: readonly [End, End];
  private readonly branches: Neighbour[] = [];
  private readonly stops: Stop[] = [];
  private readonly least: number;
  private readonly most: number;
  private readonly hold: Point;

  /** `from`: where the pointer took hold of it. */
  constructor(private readonly live: LiveBoard, private readonly i: number, from: Point | null = null) {
    const t = (this.track = live.track(i));
    const [dx, dy] = [t.end.x - t.start.x, t.end.y - t.start.y];
    this.length = Math.hypot(dx, dy);
    this.along = { x: dx / this.length, y: dy / this.length };
    this.normal = { x: -this.along.y, y: this.along.x };
    this.hold = this.spot(from ? Math.min(Math.max(this.measure(from).along, 0), this.length) : this.length / 2, 0);
    this.ends = [this.endAt("start"), this.endAt("end")];
    const corners = this.ends.flatMap((e) => (e.kind === "corner" ? [e.track] : []));
    for (const { object, which, at, along } of tiesOf(live, i)) {
      if (!which || !this.movable(object)) this.stops.push({ object, from: at, at: along, piece: uuid() });
      else if (!corners.includes(object)) {
        const branch = this.neighbour(object, which, along);
        this.branches.push({ ...branch, slope: branch.slope || 0 });
      }
    }
    [this.least, this.most] = [-this.limit(-1), this.limit(1)];
  }

  get lead(): Point {
    return { x: this.hold.x + this.shift.x, y: this.hold.y + this.shift.y };
  }

  moveBy(x: number, y: number, snapped = NO_SNAP): void {
    const [gx, gy] = snapped(this.hold.x + x, this.hold.y + y);
    const by = (gx - this.hold.x) * this.normal.x + (gy - this.hold.y) * this.normal.y;
    this.by = Math.abs(by) < EPS ? 0 : Math.min(Math.max(by, this.least), this.most);
    this.shift = { x: this.by * this.normal.x, y: this.by * this.normal.y };
  }

  taken(): number[] {
    return [this.i, ...this.ends.flatMap((e) => (e.kind === "corner" ? [e.track] : [])), ...this.branches.map((b) => b.track)];
  }

  edits(): Edit[] {
    if (!this.by) return [];
    const { live, track } = this;
    const { moved, pieces } = this.now();
    return [
      ...[...moved].flatMap(([i, to]) => trackEdit(live, i, to)),
      ...pieces.map(({ id, start, end }) => pieceOf(track, start, end, id)),
    ];
  }

  rigid(): null {
    return null;
  }

  copper(): Drawable {
    const { live, track } = this;
    const { moved, pieces } = this.now();
    const groups = new Map<number, StrokeGroup>();
    for (const [i, to] of moved) addTrack(groups, live.scene, i, to.start, to.end);
    for (const { start, end } of pieces) addStroke(groups, track.width, [start.x, start.y, end.x, end.y]);
    return live.drawable({ tracks: new Map([[track.layer, [...groups.values()]]]) });
  }

  places(): (i: number, p: Point) => Point {
    const { moved } = this.now();
    return (i, p) => endAt(this.live, i, p, moved.get(i));
  }

  // ---------------------------------------------------------------- where things are

  /** The point `along` mm from the start of the track and `aside` mm next to it. */
  private spot(along: number, aside: number): Point {
    const { track: { start }, along: u, normal: n } = this;
    return { x: round6(start.x + along * u.x + aside * n.x), y: round6(start.y + along * u.y + aside * n.y) };
  }

  private measure(p: Point): { along: number; aside: number } {
    const { track: { start }, along: u, normal: n } = this;
    const [x, y] = [p.x - start.x, p.y - start.y];
    return { along: x * u.x + y * u.y, aside: x * n.x + y * n.y };
  }

  /** The tracks as they are when the track has been moved, and the pieces that lead back to what stayed. */
  private now(): { moved: Map<number, { start?: Point; end?: Point }>; pieces: { id: string; start: Point; end: Point }[] } {
    const { by, length, i } = this;
    const pieces: { id: string; start: Point; end: Point }[] = [];
    const moved = new Map<number, { start?: Point; end?: Point }>();
    const put = (track: number, which: Which, p: Point) => moved.set(track, { ...moved.get(track), [which]: p });

    // Back to a fixed end at 45°, or straight and then at 45° once that would eat up the track.
    const chamfer = Math.min(Math.abs(by), length / 4);
    const [first, last] = this.ends.map((e, k) => {
      const at = k ? length : 0;
      if (e.kind === "free") return at;
      if (e.kind === "corner") return at + by * e.slope;
      return at + (k ? -chamfer : chamfer);
    }) as [number, number];
    this.ends.forEach((e, k) => {
      const p = this.spot(k ? last : first, by);
      if (e.kind === "corner") put(e.track, e.which, p);
      if (e.kind !== "fixed" || !by) return;
      const stays = k ? this.track.end : this.track.start;
      const between = this.spot(k ? length : 0, by - Math.sign(by) * chamfer);
      if (Math.abs(by) - chamfer > EPS) pieces.push({ id: e.pieces[0], start: stays, end: between }, { id: e.pieces[1], start: between, end: p });
      else pieces.push({ id: e.pieces[0], start: stays, end: p });
    });
    const start = this.spot(first, by);
    // Nothing is left of it when both corners have met.
    moved.set(i, { start, end: last - first < 1e-3 ? start : this.spot(last, by) });
    const beside = (at: number) => this.spot(Math.min(Math.max(at, first), last), by);
    for (const b of this.branches) put(b.track, b.which, beside(b.at + by * b.slope));
    for (const { object, from, at, piece } of this.stops) {
      const to = beside(at);
      if (by && distanceTo(this.live.scene, object, to.x, to.y) > EPS) pieces.push({ id: piece, start: from, end: to });
    }
    return { moved, pieces };
  }

  /** How far it can be moved to one side (`sign`) until a neighbour is used up, or would lose what is attached to it, or nothing is left of the track itself. */
  private limit(sign: 1 | -1): number {
    const { live, ends, length } = this;
    let limit = Infinity;
    const stopAt = (p: Point) => {
      const far = this.measure(p).aside * sign;
      if (far > EPS) limit = Math.min(limit, far);
    };
    const corners = ends.flatMap((e) => (e.kind === "corner" ? [e] : []));
    for (const { track, which } of corners) stopAt(live.track(track)[which === "start" ? "end" : "start"]);
    for (const { track } of [...corners, ...this.branches]) for (const { at } of tiesOf(live, track)) stopAt(at);
    const slope = (e: End) => (e.kind === "corner" ? e.slope : 0);
    const growth = sign * (slope(ends[1]) - slope(ends[0]));
    const fixed = ends.filter((e) => e.kind === "fixed").length;
    if (growth < 0) {
      // Each fixed end takes as much off the track as it is moved, up to a quarter of its length.
      const soon = length / (fixed - growth);
      limit = Math.min(limit, soon <= length / 4 ? soon : (length * (1 - fixed / 4)) / -growth);
    }
    return limit;
  }

  /** Other copper of the net on the track's layer that has this point in it. */
  private at(p: Point): number[] {
    const { live: { scene: s, index, copper }, i } = this;
    const on = copper.on(i);
    const found: number[] = [];
    index.each({ minX: p.x, minY: p.y, maxX: p.x, maxY: p.y }, (k) => {
      if (k !== i && s.net[k] === s.net[i] && copper.on(k) & on && distanceTo(s, k, p.x, p.y) <= EPS) found.push(k);
    });
    return found;
  }

  /** A straight track that isn't locked, as a neighbour that ends at a place on this one. */
  private neighbour(k: number, which: Which, at: number): Neighbour {
    const t = this.live.track(k);
    const [near, far] = which === "start" ? [t.start, t.end] : [t.end, t.start];
    const [a, b] = [this.measure(near), this.measure(far)];
    const [along, aside] = [a.along - b.along, a.aside - b.aside];
    return { track: k, which, at, slope: Math.abs(aside) > FLAT * Math.hypot(along, aside) ? along / aside : NaN };
  }

  private movable(k: number): boolean {
    const { scene: s } = this.live;
    return s.kind[k] === KIND.track && s.shape[k] === SHAPE.capsule && !s.locked[k];
  }

  private endAt(which: Which): End {
    const p = this.track[which];
    const others = this.at(p);
    if (!others.length) return { kind: "free" };
    const [k] = others as [number];
    if (others.length === 1 && this.movable(k)) {
      const t = this.live.track(k);
      const its = (["start", "end"] as const).find((w) => Math.hypot(t[w].x - p.x, t[w].y - p.y) <= EPS);
      const corner = its && this.neighbour(k, its, 0);
      if (corner && !Number.isNaN(corner.slope)) return { kind: "corner", ...corner };
    }
    return { kind: "fixed", pieces: [uuid(), uuid()] };
  }
}
