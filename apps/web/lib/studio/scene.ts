/**
 * Studio scene: every object on the board that can be pointed at, with its identity and exact shape.
 *
 * The render model (lib/pcb/render-model.ts) merges objects so they draw fast; this keeps them apart so
 * they can be picked, box-selected, highlighted and edited (live-board.ts). It is built from VIA's parsed
 * design in the Web Worker and holds typed arrays, so handing it to the page costs no copy.
 *
 * Objects are addressed by index inside one scene. `ids` holds the design's stable ids, which is what
 * must be used for anything that outlives the scene (operations, findings, links).
 */

import type { Graphic, PCBDesign, PcbLayerDef, Side, Track, ViaDef, ZoneFill } from "@via/types";

import { arcPolyline, type Bounds, emptyBounds, extend, extendFlat } from "@/lib/pcb/geometry";
import { buildRenderModel, type KindOf, layerKinds, ownOutline, type RenderComponent, type RenderModel } from "@/lib/pcb/render-model";

import { copperStack, layerFlip } from "./component-state";
import { boundsOf, padShape } from "./shapes";

/** Object kinds. The number is also the pick priority: lower wins where objects overlap. */
export const KIND = { pad: 0, via: 1, track: 2, graphic: 3, component: 4, zone: 5 } as const;
export type KindName = keyof typeof KIND;
export const KIND_NAMES = Object.keys(KIND) as KindName[];

/** How an object's numbers in `geom` are read. Lengths in mm. */
export const SHAPE = {
  /** x1, y1, x2, y2, r: a round-ended stroke. */
  capsule: 0,
  /** x, y, r: a filled disc. */
  disc: 1,
  /** x, y, r, half-width: a circle's stroke. */
  ring: 2,
  /** half-width, then points: an open round-ended stroke. */
  polyline: 3,
  /** Points: a filled polygon. */
  polygon: 4,
  /** minX, minY, maxX, maxY: a component's selection box. */
  box: 5,
  /** half-width, then points, the first one again at the end: a closed stroke and what is inside it. */
  area: 6,
} as const;

export interface NetInfo {
  name: string;
  pads: number;
  tracks: number;
  vias: number;
  zones: number;
  /** Total track length in mm. */
  length: number;
}

/** The islands of copper that zones are filled with. */
export interface Pours {
  /** x and y of every corner. Those of island k are corners[start[k] .. start[k + 1]], the first one again at the end. */
  corners: Float64Array;
  start: Uint32Array;
  /** The zone it belongs to, as an index into the scene. */
  zone: Int32Array;
  /** Index into `layerSets`. */
  layers: Uint16Array;
  /** How far copper reaches beyond the corners. */
  reach: Float64Array;
}

/** A zone that forbids something. */
export interface Keepout {
  /** Its index in the scene. */
  object: number;
  tracks: boolean;
  vias: boolean;
}

export interface Scene {
  count: number;
  kind: Uint8Array;
  shape: Uint8Array;
  /** Index of the object in the design's own list for its kind. */
  source: Int32Array;
  /** For pads: the component's object index and the pad's position in it. -1 / 0 otherwise. */
  parent: Int32Array;
  /** Index into `nets`, or -1. */
  net: Int32Array;
  /** Index into `layerSets`. */
  layers: Uint16Array;
  /** 1 when the file locks the object in place. */
  locked: Uint8Array;
  /** minX, minY, maxX, maxY per object, including stroke width. */
  bounds: Float64Array;
  geom: Float64Array;
  /** Object i's numbers are geom[geomStart[i] .. geomStart[i + 1]]. */
  geomStart: Uint32Array;
  ids: string[];
  /** Short name for people: "R1", "R1.2", a net for copper, a layer for drawings. */
  labels: string[];
  nets: NetInfo[];
  layerSets: string[][];
  /** Objects of net n: netItems[netStart[n] .. netStart[n + 1]]. */
  netStart: Uint32Array;
  netItems: Uint32Array;
  /** False when the design predates object ids (schema 1.0): ids are then positions in the file. */
  stableIds: boolean;
  pours: Pours;
  keepouts: Keepout[];
  /** Nets with a filled zone whose copper this revision was stored without (schema before 1.2). */
  unknownPours: number[];
}

/** Buffers to hand over without copying when posting a scene from the worker. */
export function sceneTransfer(s: Scene): Transferable[] {
  const { corners, start, zone, layers, reach } = s.pours;
  return [s.kind, s.shape, s.source, s.parent, s.net, s.layers, s.locked, s.bounds, s.geom, s.geomStart, s.netStart, s.netItems, corners, start, zone, layers, reach].map((a) => a.buffer as ArrayBuffer);
}

interface Item {
  kind: number;
  shape: number;
  source: number;
  parent: number;
  net: number;
  layers: number;
  locked: boolean;
  id: string;
  label: string;
}

/** Collects objects before they go into a scene's typed arrays: all of them at first, single parts after an edit. */
export class SceneWriter {
  readonly items: Item[] = [];
  readonly bounds: number[] = [];
  readonly geom: number[] = [];
  readonly geomStart: number[] = [0];
  readonly keepouts: Keepout[] = [];
  readonly unknownPours = new Set<number>();
  stableIds = true;
  private readonly pours: { corners: Float64Array; zone: number; layers: number; reach: number }[] = [];
  private readonly copper: readonly string[];
  /** Index that the first item has in the scene. */
  private first = 0;
  private readonly layerSetIndex: Map<string, number>;
  private readonly netIndex: Map<string, number>;
  private readonly sides: { top: number; bottom: number };

  constructor(
    layers: readonly PcbLayerDef[],
    private readonly kindOf: KindOf,
    readonly layerSets: string[][] = [],
    readonly nets: NetInfo[] = [],
  ) {
    this.layerSetIndex = new Map(layerSets.map((names, i) => [names.join("\0"), i]));
    this.netIndex = new Map(nets.map((n, i) => [n.name, i]));
    this.copper = copperStack(layers);
    const side = (s: Side) => this.layerSet(layers.filter((l) => l.side === s).map((l) => l.name));
    this.sides = { top: side("top"), bottom: side("bottom") };
  }

  /** Forgets what was written. The next item will be object `first` of the scene. */
  restart(first: number): this {
    this.first = first;
    this.items.length = this.bounds.length = this.geom.length = 0;
    this.geomStart.length = 1;
    return this;
  }

  /** Most objects share a handful of layer combinations. */
  layerSet(names: string[]): number {
    const key = names.join("\0");
    let i = this.layerSetIndex.get(key);
    if (i === undefined) {
      i = this.layerSets.push(names) - 1;
      this.layerSetIndex.set(key, i);
    }
    return i;
  }

  net(name: string | null): number {
    if (!name) return -1;
    let i = this.netIndex.get(name);
    if (i === undefined) {
      i = this.nets.push({ name, pads: 0, tracks: 0, vias: 0, zones: 0, length: 0 }) - 1;
      this.netIndex.set(name, i);
    }
    return i;
  }

  /** Files the numbers added to `geom` since the last item under a new one. Returns its index in the scene. */
  add(item: Omit<Item, "id" | "locked"> & { locked?: boolean; id: string | null | undefined; fallback: string }, b: Bounds): number {
    if (!item.id) this.stableIds = false;
    this.items.push({ ...item, id: item.id || item.fallback, locked: item.locked ?? false });
    this.bounds.push(b.minX, b.minY, b.maxX, b.maxY);
    this.geomStart.push(this.geom.length);
    return this.first + this.items.length - 1;
  }

  /** Pushing in a loop: spreading a very long outline would overflow the call stack. */
  put(values: readonly number[]): void {
    for (const v of values) this.geom.push(v);
  }

  /** A component, directly followed by its pads. */
  component(c: RenderComponent): void {
    const { source: part, bbox } = c;
    this.geom.push(bbox.minX, bbox.minY, bbox.maxX, bbox.maxY);
    const fallback = `component:${c.index}`;
    const parent = this.add(
      { kind: KIND.component, shape: SHAPE.box, source: c.index, parent: -1, net: -1, layers: c.side === "bottom" ? this.sides.bottom : this.sides.top, label: c.reference, locked: part.locked, id: part.id, fallback },
      bbox,
    );
    part.pads.forEach((p, k) => {
      const { polygon, circle } = c.pads[k]!;
      const b = boundsOf(padShape(p)); // exact, where the outline cuts its round corners a little short
      let shape: number = SHAPE.polygon;
      if (circle) {
        shape = SHAPE.disc;
        this.geom.push(circle.x, circle.y, circle.r);
      } else if (polygon) this.put(polygon);
      const net = this.net(p.net);
      if (net >= 0) this.nets[net]!.pads++;
      // Only the pad's copper is drawn, so only its copper layers make it pickable.
      const layers = this.layerSet(p.layers.filter((l) => this.kindOf(l) === "copper"));
      this.add({ kind: KIND.pad, shape, source: k, parent, net, layers, label: `${c.reference}.${p.number}`, id: p.id, fallback: `${fallback}/pad:${k}` }, b);
    });
  }

  /** A through via has copper on every layer. The file names the two that another one ends on. */
  via(v: Pick<ViaDef, "position" | "diameter" | "net" | "layers" | "via_type" | "locked" | "id">, source: number): void {
    const { x, y } = v.position;
    this.geom.push(x, y, v.diameter / 2);
    const net = this.net(v.net);
    if (net >= 0) this.nets[net]!.vias++;
    const ends = v.layers.map((l) => this.copper.indexOf(l)).filter((k) => k >= 0);
    const span = v.via_type === "through" || ends.length < 2 ? this.copper : this.copper.slice(Math.min(...ends), Math.max(...ends) + 1);
    this.add({ kind: KIND.via, shape: SHAPE.disc, source, parent: -1, net, layers: this.layerSet([...span]), label: v.net ?? "", locked: v.locked, id: v.id, fallback: `via:${source}` }, boundsOf({ line: [x, y], reach: v.diameter / 2 }));
  }

  track(t: Pick<Track, "kind" | "start" | "mid" | "end" | "width" | "layer" | "net" | "length" | "locked" | "id">, source: number): void {
    const [start, end, reach] = [t.start, t.end, t.width / 2];
    const arc = t.kind === "arc" && t.mid;
    const line = arc ? arcPolyline([start.x, start.y], [arc.x, arc.y], [end.x, end.y]) : [start.x, start.y, end.x, end.y];
    if (arc) this.geom.push(reach);
    this.put(line);
    if (!arc) this.geom.push(reach);
    const net = this.net(t.net);
    if (net >= 0) {
      this.nets[net]!.tracks++;
      this.nets[net]!.length += t.length;
    }
    this.add({ kind: KIND.track, shape: arc ? SHAPE.polyline : SHAPE.capsule, source, parent: -1, net, layers: this.layerSet([t.layer]), label: t.net ?? "", locked: t.locked, id: t.id, fallback: `track:${source}` }, boundsOf({ line, reach }));
  }

  pour(zone: number, fill: ZoneFill): void {
    if (this.copper.includes(fill.layer)) this.pours.push({ corners: fillCorners(fill), zone, layers: this.layerSet([fill.layer]), reach: fill.stroke / 2 });
  }

  private allPours(): Pours {
    const { pours } = this;
    const start = new Uint32Array(pours.length + 1);
    pours.forEach((p, k) => (start[k + 1] = start[k]! + p.corners.length));
    const corners = new Float64Array(start[pours.length]!);
    pours.forEach((p, k) => corners.set(p.corners, start[k]));
    return { corners, start, zone: Int32Array.from(pours, (p) => p.zone), layers: Uint16Array.from(pours, (p) => p.layers), reach: Float64Array.from(pours, (p) => p.reach) };
  }

  finish(): Scene {
    const { items } = this;
    const net = Int32Array.from(items, (d) => d.net);
    return {
      count: items.length,
      kind: Uint8Array.from(items, (d) => d.kind),
      shape: Uint8Array.from(items, (d) => d.shape),
      source: Int32Array.from(items, (d) => d.source),
      parent: Int32Array.from(items, (d) => d.parent),
      net,
      layers: Uint16Array.from(items, (d) => d.layers),
      locked: Uint8Array.from(items, (d) => Number(d.locked)),
      bounds: Float64Array.from(this.bounds),
      geom: Float64Array.from(this.geom),
      geomStart: Uint32Array.from(this.geomStart),
      ids: items.map((d) => d.id),
      labels: items.map((d) => d.label),
      nets: this.nets,
      layerSets: this.layerSets,
      ...groupByNet(net, this.nets.length),
      stableIds: this.stableIds,
      pours: this.allPours(),
      keepouts: this.keepouts,
      unknownPours: [...this.unknownPours],
    };
  }
}

/** The render model Studio works on: with the other side of every layer in use, so that parts can be flipped to it, and all copper layers, to route on. */
export const studioModel = (design: PCBDesign): RenderModel => buildRenderModel(design, (used) => [...used.map(layerFlip(design.layers)), ...copperStack(design.layers)]);

export function buildScene(design: PCBDesign, model: RenderModel): Scene {
  const w = new SceneWriter(design.layers, layerKinds(design.layers));
  for (const n of design.nets) w.net(n.name);

  for (const c of model.components) w.component(c);

  design.vias.forEach((v, i) => w.via(v, i));
  design.tracks.forEach((t, i) => w.track(t, i));

  design.zones.forEach((z, i) => {
    if (z.outline.length < 3) return;
    // Picked by its border: what is inside belongs to the tracks and pads there.
    const flat = z.outline.flatMap((p) => [p.x, p.y]);
    flat.push(flat[0]!, flat[1]!);
    const b = emptyBounds();
    extendFlat(b, flat);
    w.geom.push(0);
    w.put(flat);
    const net = w.net(z.net);
    if (net >= 0) w.nets[net]!.zones++;
    const at = w.add({ kind: KIND.zone, shape: SHAPE.polyline, source: i, parent: -1, net, layers: w.layerSet(z.layers), label: z.name ?? z.net ?? (z.keepout ? "Keep-out" : "Zone"), id: z.id, fallback: `zone:${i}` }, b);
    const { tracks, vias } = z.keepout_rules ?? {};
    if (z.keepout) w.keepouts.push({ object: at, tracks: tracks === false, vias: vias === false });
    else if (net >= 0) {
      for (const fill of z.fills ?? []) w.pour(at, fill);
      if (z.filled && !z.fills) w.unknownPours.add(net);
    }
  });

  // Board-level drawings and the outline. They have no id in the source model yet: position in the file.
  const own = ownOutline(design).length;
  boardGraphics(design).forEach((g, i) => {
    if (i >= own && i < design.outline.graphics.length) return; // drawn by a footprint, and moves with it
    const b = emptyBounds();
    const shape = graphicShape(g, w.geom, b);
    if (shape === null) return;
    const id = `graphic:${i}`;
    w.add({ kind: KIND.graphic, shape, source: i, parent: -1, net: w.net(g.net ?? null), layers: w.layerSet([g.layer]), label: g.layer, id, fallback: id }, b);
  });
  return w.finish();
}

/** The corners of an island in mm, the first one again at the end. */
function fillCorners({ path }: ZoneFill): Float64Array {
  const out = new Float64Array(path.length + 2);
  let [x, y] = [0, 0];
  for (let k = 0; k + 1 < path.length; k += 2) {
    out[k] = (x += path[k]!) / 10_000;
    out[k + 1] = (y += path[k + 1]!) / 10_000;
  }
  out.set(out.subarray(0, 2), path.length);
  return out;
}

/** Outline first, then other drawings: the order `graphic` objects index into. */
export function boardGraphics(design: PCBDesign): Graphic[] {
  return [...design.outline.graphics, ...design.graphics];
}

/** KiCad draws the edge of a drawing with a pen, whether it is filled or not. */
export function graphicShape(g: Graphic, geom: number[], b: Bounds): number | null {
  const pts = g.points;
  const r = Math.max(g.width, 0) / 2;
  const stroke = (flat: number[]): number => {
    geom.push(r);
    for (const v of flat) geom.push(v);
    extendFlat(b, flat, r);
    return g.filled ? SHAPE.area : SHAPE.polyline;
  };
  if (pts.length < 2) return null;
  const [p, q] = [pts[0]!, pts[1]!];
  switch (g.kind) {
    case "line":
      geom.push(p.x, p.y, q.x, q.y, r);
      extend(b, p.x, p.y, r);
      extend(b, q.x, q.y, r);
      return SHAPE.capsule;
    case "arc":
      return pts[2] ? stroke(arcPolyline([p.x, p.y], [q.x, q.y], [pts[2].x, pts[2].y])) : null;
    case "circle": {
      const radius = Math.hypot(q.x - p.x, q.y - p.y);
      extend(b, p.x, p.y, radius + r);
      geom.push(p.x, p.y, ...(g.filled ? [radius + r] : [radius, r]));
      return g.filled ? SHAPE.disc : SHAPE.ring;
    }
    case "rect":
      return stroke([p.x, p.y, q.x, p.y, q.x, q.y, p.x, q.y, p.x, p.y]);
    case "polygon":
      return stroke([...pts.flatMap((v) => [v.x, v.y]), p.x, p.y]);
    default:
      return null;
  }
}

/** Lists the objects of each net, from the net of each object. */
export function groupByNet(net: Int32Array, netCount: number): Pick<Scene, "netStart" | "netItems"> {
  const netStart = new Uint32Array(netCount + 1);
  for (const n of net) if (n >= 0) netStart[n + 1]!++;
  for (let i = 0; i < netCount; i++) netStart[i + 1]! += netStart[i]!;
  const next = netStart.slice();
  const netItems = new Uint32Array(netStart[netCount]!);
  net.forEach((n, i) => {
    if (n >= 0) netItems[next[n]!++] = i;
  });
  return { netStart, netItems };
}

/** False for an object that has been removed: it keeps its index, and is nowhere. */
export const exists = (s: Scene, i: number): boolean => s.bounds[4 * i]! <= s.bounds[4 * i + 2]!;

export const netObjects = (s: Scene, net: number): number[] => Array.from(s.netItems.subarray(s.netStart[net], s.netStart[net + 1]));

export function objectBounds(s: Scene, items: Iterable<number>): Bounds | null {
  const b = emptyBounds();
  let any = false;
  for (const i of items) {
    any = true;
    extend(b, s.bounds[4 * i]!, s.bounds[4 * i + 1]!);
    extend(b, s.bounds[4 * i + 2]!, s.bounds[4 * i + 3]!);
  }
  return any ? b : null;
}
