/**
 * The Route and Via tools: what the pointer and the keys do to a route (route.ts), and how it gets on the board.
 *
 * A route begins on copper, or anywhere with the highlighted net. Clicks place its corners, and it ends at copper of its
 * net or with a second click at the same place. All of it is one step to undo.
 */

import type { Point } from "@via/types";

import { uuid } from "@/lib/uuid";

import { type Conflict, conflictText } from "./clearance";
import { round6 } from "./component-state";
import type { Piece } from "./connectivity";
import type { StudioController } from "./controller";
import { areaOf } from "./copper";
import { distanceTo } from "./hit-test";
import type { LiveBoard } from "./live-board";
import { NO_SNAP, type Snap } from "./motion";
import { type Chosen, foothold, Route, type Start, trackWidth, type ViaSize, viaSize } from "./route";
import { KIND } from "./scene";
import { disc } from "./shapes";

/** A via that a click would place. */
export interface Spot extends Point {
  /** Index into the scene's nets, or -1. */
  net: number;
  size: ViaSize;
  conflict: Conflict | null;
}

export class Routing {
  /** The track that is being drawn. */
  route: Route | null = null;
  spot: Spot | null = null;
  /** The net that was highlighted before the route began. */
  private before: number | null = null;

  constructor(
    private readonly c: StudioController,
    private readonly live: LiveBoard,
  ) {}

  /** How wide a track of this net will be, and why. */
  width(net: number): Chosen<{ width: number }> {
    return trackWidth(this.live, net, this.route?.start.piece ?? null, this.c.state.trackWidth);
  }

  viaSize(net: number): Chosen<ViaSize> {
    return viaSize(this.live, net, this.c.state.viaSize);
  }

  /** What is wrong with what a click would place, in words. */
  get problem(): string | null {
    const conflict = this.route ? this.route.conflict : this.spot?.conflict;
    return conflict ? conflictText(this.live.scene, conflict, this.c.state.units) : null;
  }

  // ---------------------------------------------------------------- the pointer

  /** The pointer is at this position. `free`: not on the grid. */
  aim(x: number, y: number, free = false): void {
    if (this.route) this.route.aim(x, y, this.snap(free), this.c.tolerance);
    else this.spot = this.c.state.tool === "via" ? this.spotAt(x, y, this.snap(free)) : null;
  }

  /** The pointer isn't on the board any more. */
  leave(): void {
    this.spot = null;
    this.route?.rest();
  }

  click(x: number, y: number, free = false): void {
    const { c, route } = this;
    if (!c.state.editable) return;
    this.aim(x, y, free);
    if (route) {
      if (route.via === null && Math.hypot(route.last.x - x, route.last.y - y) <= c.tolerance) route.rest(); // the second one here
      return this.fix();
    }
    if (c.state.tool === "via") return this.placeVia();
    const start = this.startAt(x, y, this.snap(free));
    if (start) this.begin(start);
    else c.editor.notify("Begin on a pad, a via or a track. To begin anywhere else, highlight a net first.");
  }

  private snap(free: boolean): Snap {
    return free ? NO_SNAP : (x, y) => this.c.snapped(x, y);
  }

  // ---------------------------------------------------------------- where to begin

  /** The active layer if it is one of these, or else the first one. */
  private layerOf(on: number): string {
    const { stack, copper } = this.live;
    const layers = stack.filter((l) => on & copper.layers([l]));
    return layers.find((l) => l === this.c.state.activeLayer) ?? layers[0]!;
  }

  /** On a pad, a via or a track. */
  private startOn(i: number, x: number, y: number, snap: Snap): Start | null {
    const hold = foothold(this.live, i, x, y, snap, this.c.tolerance);
    const on = this.live.copper.on(i);
    return hold && on ? { at: hold.at, piece: i, on, layer: this.layerOf(on), net: this.live.scene.net[i]! } : null;
  }

  /** On the copper at a point, or else there with the highlighted net, or else in the pour there. */
  private startAt(x: number, y: number, snap: Snap): Start | null {
    const { c, live } = this;
    const { scene: s, copper } = live;
    const [i] = c.copperAt(x, y);
    if (i !== undefined) return this.startOn(i, x, y, snap);
    const [gx, gy] = snap(x, y);
    const at = { x: round6(gx), y: round6(gy) };
    if (c.state.net !== null) return { at, piece: null, on: -1, layer: this.layerOf(-1), net: c.state.net };
    const pours = s.pours.flatMap((p, k) => (c.drawn(p.zone) && areaOf(p).contains(at.x, at.y) ? [{ k, on: copper.mask(p.layers) }] : []));
    if (!pours.length) return null;
    const layer = this.layerOf(pours.reduce((all, { on }) => all | on, 0));
    const { k, on } = pours.find((p) => p.on & copper.layers([layer]))!;
    return { at, piece: ~k, on, layer, net: s.net[s.pours[k]!.zone]! };
  }

  /** Begins at the copper under the pointer, or at what is selected (a track: at its end that is closer). False when that is neither. */
  beginHere(): boolean {
    const { c, live } = this;
    const { cursor, state: { editable, selection: [selected, more] } } = c;
    if (!editable || this.route) return false;
    const [under] = cursor ? c.copperAt(cursor.x, cursor.y) : [];
    const i = under ?? (more === undefined ? selected : undefined);
    if (i === undefined) return false;
    let from: Point = cursor ?? { x: 0, y: 0 };
    if (under === undefined && live.scene.kind[i] === KIND.track) {
      const { start, end } = live.track(i);
      const far = (p: Point) => Math.hypot(p.x - from.x, p.y - from.y);
      from = cursor && far(start) < far(end) ? start : end;
    }
    const start = this.startOn(i, from.x, from.y, this.snap(false));
    if (!start) return false;
    this.begin(start);
    if (cursor) this.aim(cursor.x, cursor.y);
    return true;
  }

  // ---------------------------------------------------------------- vias by themselves

  private spotAt(x: number, y: number, snap: Snap): Spot | null {
    const start = this.startAt(x, y, snap);
    if (!start) return null;
    const { net, piece } = start;
    const size = this.viaSize(net);
    const at = this.withinPad(piece, x, y, snap, size) ?? start.at;
    const conflict = this.c.editor.clearance.check({ shape: disc(at.x, at.y, size.diameter / 2), on: -1, net, hole: disc(at.x, at.y, size.drill / 2) });
    return { ...at, net, size, conflict };
  }

  /** A pad with room for several vias, such as one that heat leaves through, takes them where the pointer is. */
  private withinPad(piece: Piece | null, x: number, y: number, snap: Snap, { diameter }: ViaSize): Point | null {
    const { scene: s, copper } = this.live;
    if (piece === null || s.kind[piece] !== KIND.pad) return null;
    const { position, size } = copper.pad(piece);
    const [gx, gy] = snap(x, y);
    const isMiddle = Math.hypot(position.x - x, position.y - y) <= this.c.tolerance;
    return Math.min(size.x, size.y) < 2 * diameter || isMiddle || distanceTo(s, piece, gx, gy) > 0 ? null : { x: round6(gx), y: round6(gy) };
  }

  private placeVia(): void {
    const { spot, c } = this;
    if (!spot) return c.editor.notify("A via needs a net: place it on copper, or highlight a net first.");
    if (this.refused(spot.conflict)) return;
    const { x, y, size: { diameter, drill } } = spot;
    const net = this.live.scene.nets[spot.net]?.name ?? "";
    this.spot = null;
    c.editor.commit(`Add a via${net && ` to ${net}`}`, [{ kind: "add_via", target: { kind: "via", id: uuid(), label: net.slice(0, 300) }, after: { x, y, diameter, drill, net } }]);
  }

  // ---------------------------------------------------------------- the route

  private begin(start: Start): void {
    const { c, live } = this;
    this.before = c.state.net;
    this.spot = null;
    const { diameter, drill } = this.viaSize(start.net);
    const { width } = trackWidth(live, start.net, start.piece, c.state.trackWidth);
    this.route = new Route(live, c.editor.clearance, c.editor.connectivity, start, { width, via: { diameter, drill }, corners: c.state.corners });
    c.select([]);
    c.highlightNet(start.net < 0 ? null : start.net);
    c.routed();
  }

  /** Whether something may not be placed because it is too close to something else. Says so. */
  private refused(conflict: Conflict | null): boolean {
    if (!conflict || !this.c.state.keepClear) return false;
    this.c.editor.notify(`${conflictText(this.live.scene, conflict, this.c.state.units)}.`);
    return true;
  }

  /** Keeps what is drawn. Where there is nothing more to draw, or the route has come to copper of its net, it is finished. */
  fix(): void {
    const { route } = this;
    if (!route || this.refused(route.conflict)) return;
    const done = route.fix();
    if (done === "ended" || (done === "nothing" && route.legs.length + route.vias.length)) this.commit();
    else this.c.routed();
  }

  /** Keeps what is drawn and puts the route on the board. */
  finish(): void {
    const { route } = this;
    if (!route || this.refused(route.conflict)) return;
    route.fix();
    this.commit();
  }

  /** Puts what was clicked on the board, without what was only being drawn. */
  stop(): void {
    if (this.route) this.commit();
  }

  private commit(): void {
    const { net, clicks } = this.route!;
    const edits = this.route!.edits();
    this.cancel();
    if (clicks && !edits.length) return this.c.editor.notify("There is a track of this net already.");
    this.c.editor.commit(net < 0 ? "Route a track" : `Route ${this.live.scene.nets[net]!.name}`, edits);
  }

  /** Forgets the route. */
  cancel(): void {
    this.spot = null;
    if (!this.route) return;
    this.route = null;
    this.c.highlightNet(this.before);
    this.c.routed();
  }

  /** Takes back the last click; the first one takes the route with it. False when no track is being drawn. */
  back(): boolean {
    if (!this.route) return false;
    if (this.route.back()) this.c.routed();
    else this.cancel();
    return true;
  }

  /** Goes the other way round to where the pointer is. */
  swap(): void {
    this.route?.swap();
    this.c.routed();
  }

  /** A via at the next click, or not after all. */
  toggleVia(): void {
    if (!this.route) return;
    if (this.live.stack.length < 2) return this.c.editor.notify("This board has a single copper layer, so a via would lead nowhere.");
    this.route.toggleVia();
    this.c.routed();
  }

  /** Goes on on another layer. False when no track is being drawn. */
  setLayer(name: string): boolean {
    if (!this.route) return false;
    if (this.live.stack.includes(name)) this.route.setLayer(name);
    this.c.routed();
    return true;
  }

  /** The sizes or angles were changed: what is drawn from now on has them. */
  restyle(): void {
    if (!this.route) return;
    const { net } = this.route;
    const { diameter, drill } = this.viaSize(net);
    this.route.restyle({ width: this.width(net).width, via: { diameter, drill }, corners: this.c.state.corners });
    this.c.routed();
  }

  /** Moves the end by whole grid steps. False when no track is being drawn. */
  nudge(dx: number, dy: number): boolean {
    const { route, c } = this;
    if (!route) return false;
    const { end: { x, y } } = route;
    const [tx, ty] = [x + dx * c.state.grid, y + dy * c.state.grid];
    route.aim(tx, ty, this.snap(false), 0);
    // Copper that attracts it must not hold on to it. Nothing is closer to a point than 0.
    if (route.end.x === x && route.end.y === y) route.aim(tx, ty, this.snap(false), -1);
    c.pointAt(route.end.x, route.end.y);
    return true;
  }
}
