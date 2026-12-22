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

import type { Graphic, PCBDesign, PcbLayerDef, Side } from "@via/types";

import { arcPolyline, type Bounds, emptyBounds, extend, extendFlat } from "@/lib/pcb/geometry";
import { buildRenderModel, type KindOf, layerKinds, ownOutline, type RenderComponent, type RenderModel } from "@/lib/pcb/render-model";

import { copperStack, layerFlip } from "./component-state";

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
}

/** Buffers to hand over without copying when posting a scene from the worker. */
export function sceneTransfer(s: Scene): Transferable[] {
  return [s.kind, s.shape, s.source, s.parent, s.net, s.layers, s.locked, s.bounds, s.geom, s.geomStart, s.netStart, s.netItems].map((a) => a.buffer as ArrayBuffer);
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
  stableIds = true;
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
      const b = emptyBounds();
      let shape: number = SHAPE.polygon;
      if (circle) {
        shape = SHAPE.disc;
        this.geom.push(circle.x, circle.y, circle.r);
        extend(b, circle.x, circle.y, circle.r);
      } else if (polygon) {
        this.put(polygon);
        extendFlat(b, polygon);
      }
      const net = this.net(p.net);
      if (net >= 0) this.nets[net]!.pads++;
      // Only the pad's copper is drawn, so only its copper layers make it pickable.
      const layers = this.layerSet(p.layers.filter((l) => this.kindOf(l) === "copper"));
      this.add({ kind: KIND.pad, shape, source: k, parent, net, layers, label: `${c.reference}.${p.number}`, id: p.id, fallback: `${fallback}/pad:${k}` }, b);
    });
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
    };
  }
}

/** The render model Studio works on: with the other side of every layer in use, so that parts can be flipped to it. */
export const studioModel = (design: PCBDesign): RenderModel => buildRenderModel(design, (used) => used.map(layerFlip(design.layers)));

export function buildScene(design: PCBDesign, model: RenderModel): Scene {
  const w = new SceneWriter(design.layers, layerKinds(design.layers));
  for (const n of design.nets) w.net(n.name);

  for (const c of model.components) w.component(c);

  const stack = copperStack(design.layers);
  design.vias.forEach((v, i) => {
    const b = emptyBounds();
    extend(b, v.position.x, v.position.y, v.diameter / 2);
    w.geom.push(v.position.x, v.position.y, v.diameter / 2);
    const net = w.net(v.net);
    if (net >= 0) w.nets[net]!.vias++;
    // The file names the two layers a via ends on; it has copper on every layer between them too.
    const ends = v.layers.map((l) => stack.indexOf(l)).filter((k) => k >= 0);
    const span = v.via_type === "through" || ends.length < 2 ? stack : stack.slice(Math.min(...ends), Math.max(...ends) + 1);
    w.add({ kind: KIND.via, shape: SHAPE.disc, source: i, parent: -1, net, layers: w.layerSet(span), label: v.net ?? "", locked: v.locked, id: v.id, fallback: `via:${i}` }, b);
  });

  design.tracks.forEach((t, i) => {
    const b = emptyBounds();
    const r = t.width / 2;
    let shape: number = SHAPE.capsule;
    if (t.kind === "arc" && t.mid) {
      const poly = arcPolyline([t.start.x, t.start.y], [t.mid.x, t.mid.y], [t.end.x, t.end.y]);
      shape = SHAPE.polyline;
      w.geom.push(r);
      w.put(poly);
      extendFlat(b, poly, r);
    } else {
      w.geom.push(t.start.x, t.start.y, t.end.x, t.end.y, r);
      extend(b, t.start.x, t.start.y, r);
      extend(b, t.end.x, t.end.y, r);
    }
    const net = w.net(t.net);
    if (net >= 0) {
      w.nets[net]!.tracks++;
      w.nets[net]!.length += t.length;
    }
    w.add({ kind: KIND.track, shape, source: i, parent: -1, net, layers: w.layerSet([t.layer]), label: t.net ?? "", locked: t.locked, id: t.id, fallback: `track:${i}` }, b);
  });

  design.zones.forEach((z, i) => {
    if (z.outline.length < 3) return;
    // Picked by its border. VIA doesn't store the filled copper, so "inside the outline" is not "on the copper".
    const flat = z.outline.flatMap((p) => [p.x, p.y]);
    flat.push(flat[0]!, flat[1]!);
    const b = emptyBounds();
    extendFlat(b, flat);
    w.geom.push(0);
    w.put(flat);
    const net = w.net(z.net);
    if (net >= 0) w.nets[net]!.zones++;
    w.add({ kind: KIND.zone, shape: SHAPE.polyline, source: i, parent: -1, net, layers: w.layerSet(z.layers), label: z.name ?? z.net ?? (z.keepout ? "Keep-out" : "Zone"), id: z.id, fallback: `zone:${i}` }, b);
  });

  // Board-level drawings and the outline. They have no id in the source model yet: position in the file.
  const own = ownOutline(design).length;
  boardGraphics(design).forEach((g, i) => {
    if (i >= own && i < design.outline.graphics.length) return; // drawn by a footprint, and moves with it
    const b = emptyBounds();
    const shape = graphicShape(g, w.geom, b);
    if (shape === null) return;
    const id = `graphic:${i}`;
    w.add({ kind: KIND.graphic, shape, source: i, parent: -1, net: -1, layers: w.layerSet([g.layer]), label: g.layer, id, fallback: id }, b);
  });
  return w.finish();
}

/** Outline first, then other drawings: the order `graphic` objects index into. */
export function boardGraphics(design: PCBDesign): Graphic[] {
  return [...design.outline.graphics, ...design.graphics];
}

function graphicShape(g: Graphic, geom: number[], b: Bounds): number | null {
  const pts = g.points;
  const r = Math.max(g.width, 0) / 2;
  const stroke = (flat: number[]): number => {
    geom.push(r);
    for (const v of flat) geom.push(v);
    extendFlat(b, flat, r);
    return SHAPE.polyline;
  };
  const fill = (flat: number[]): number => {
    for (const v of flat) geom.push(v);
    extendFlat(b, flat);
    return SHAPE.polygon;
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
      geom.push(p.x, p.y, radius);
      extend(b, p.x, p.y, radius + (g.filled ? 0 : r));
      if (g.filled) return SHAPE.disc;
      geom.push(r);
      return SHAPE.ring;
    }
    case "rect": {
      const flat = [p.x, p.y, q.x, p.y, q.x, q.y, p.x, q.y];
      return g.filled ? fill(flat) : stroke([...flat, p.x, p.y]);
    }
    case "polygon": {
      const flat = pts.flatMap((v) => [v.x, v.y]);
      return g.filled ? fill(flat) : stroke([...flat, p.x, p.y]);
    }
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
