/**
 * The board as the edits in effect make it.
 *
 * It keeps the scene that is picked from and the model that is drawn up to date, object by object, so an edit costs
 * the same on a large board as on a small one. An object keeps its index for as long as the board is open: new ones
 * get indices after everything else, and a removed one keeps its index but is nowhere (`exists`).
 */

import type { Footprint, Pad, Point } from "@via/types";

import type { StudioBoard } from "@/lib/pcb/board-loader";
import { circleThrough } from "@/lib/pcb/geometry";
import {
  addStroke, type Circle, type KindOf, layerKinds, NO_PARTS, partShapes, type RenderComponent, renderComponent, type RenderModel, type StrokeGroup,
} from "@/lib/pcb/render-model";

import { applyState, copperStack, type LayerFlip, layerFlip, newComponent } from "./component-state";
import { areasOf, Copper } from "./copper";
import type { Edit, EditHistory, TrackNow, ViaNow } from "./edits";
import { exists, groupByNet, KIND, KIND_NAMES, type Scene, SceneWriter, SHAPE } from "./scene";
import { type Area, boundsOf } from "./shapes";
import { SpatialIndex } from "./spatial-index";

export type Drawable = Pick<RenderModel, "layers" | "vias" | "holes">;

export class LiveBoard {
  readonly scene: Scene;
  /** Components by their place in the design (`scene.source`), those added behind the others. Null: removed. */
  readonly parts: (RenderComponent | null)[];
  readonly flip: LayerFlip;
  readonly kindOf: KindOf;
  /** Copper layers, front to back. */
  readonly stack: readonly string[];
  readonly copper: Copper;
  /** Scene index of each of `parts`. */
  readonly partAt: number[] = [];

  private readonly writer: SceneWriter;
  private readonly nowhere: number;
  private readonly everywhere: number;
  /** Vias as they are drawn, by their place in the design; those added behind the others. */
  private readonly vias: Circle[];
  private tracks: number;
  private ids: Map<string, number> | null = null;
  private saved: Scene | null = null;
  private savedCopper: Copper | null = null;
  private grid: SpatialIndex | null = null;
  private savedGrid: SpatialIndex | null = null;
  private pours: Area[] | null = null;
  private drawn: RenderModel;
  /** Layers whose component or track drawings have to be collected again before the next frame. */
  private readonly stale = { parts: new Set<string>(), tracks: new Set<string>(), vias: false, holes: false };
  private hidden: ReadonlySet<number> = new Set();
  private changes = { objects: new Set<number>(), nets: new Set<number>() };

  constructor(readonly board: StudioBoard) {
    const { scene, model, info } = board;
    this.scene = scene;
    this.drawn = model;
    this.parts = [...model.components];
    this.vias = [...model.vias];
    this.tracks = model.counts.tracks;
    this.flip = layerFlip(info.layers);
    this.kindOf = layerKinds(info.layers);
    this.stack = copperStack(info.layers);
    this.writer = new SceneWriter(info.layers, this.kindOf, scene.layerSets, scene.nets);
    this.nowhere = this.writer.layerSet([]);
    this.everywhere = this.writer.layerSet([...this.stack]);
    this.copper = new Copper(scene, info.layers, this.pad);
    for (let i = 0; i < scene.count; i++) if (scene.kind[i] === KIND.component) this.partAt[scene.source[i]!] = i;
  }

  /** The scene as the revision has it, for comparing. */
  get original(): Scene {
    return this.saved ?? this.scene;
  }

  /** Finds objects of `original`. */
  get originalIndex(): SpatialIndex {
    return this.saved ? (this.savedGrid ??= new SpatialIndex(this.saved)) : this.index;
  }

  /** The copper of `original`. */
  get originalCopper(): Copper {
    if (!this.saved) return this.copper;
    return (this.savedCopper ??= new Copper(this.saved, this.board.info.layers, (i) => this.board.model.components[this.scene.source[this.scene.parent[i]!]!]!.source.pads[this.scene.source[i]!]!));
  }

  /** The areas of `Scene.pours`. They are as the file has them: only KiCad fills a zone. */
  get areas(): readonly Area[] {
    return (this.pours ??= areasOf(this.scene));
  }

  private get byId(): Map<string, number> {
    return (this.ids ??= new Map(this.scene.ids.map((id, i) => [id, i])));
  }

  find(id: string): number | undefined {
    return this.byId.get(id);
  }

  /** An object as an edit names it. The server takes labels of up to 300 characters; a net's name can be longer. */
  target(i: number): Edit["target"] {
    const { kind, ids, labels } = this.scene;
    return { kind: KIND_NAMES[kind[i]!] as Edit["target"]["kind"], id: ids[i]!, label: labels[i]!.slice(0, 300) };
  }

  /** The component at a scene index. */
  part(i: number): RenderComponent {
    return this.parts[this.scene.source[i]!]!;
  }

  /** The pad at a scene index. */
  pad = (i: number): Pad => this.part(this.scene.parent[i]!).source.pads[this.scene.source[i]!]!;

  /** A component as the revision has it. */
  revisionPart(id: string): Footprint | undefined {
    const i = this.byId.get(id);
    return i === undefined ? undefined : this.board.model.components[this.scene.source[i]!]?.source;
  }

  /** The components that exist, in the order of the file. */
  components(): RenderComponent[] {
    return this.parts.filter((c) => c !== null);
  }

  /** The track at a scene index. */
  track(i: number, s = this.scene): TrackNow {
    const [a, z] = [s.geomStart[i]!, s.geomStart[i + 1]!];
    const straight = s.shape[i] === SHAPE.capsule;
    const at = (k: number): Point => ({ x: s.geom[k]!, y: s.geom[k + 1]! });
    return {
      start: at(straight ? a : a + 1), end: at(straight ? a + 2 : z - 2), width: 2 * s.geom[straight ? a + 4 : a]!,
      layer: s.layerSets[s.layers[i]!]![0]!, net: s.nets[s.net[i]!]?.name ?? "", locked: Boolean(s.locked[i]),
    };
  }

  /** How long a track is, along its arc if it is one. */
  trackLength(i: number): number {
    const { shape, geom: g, geomStart } = this.scene;
    const [a, z] = [geomStart[i]!, geomStart[i + 1]!];
    if (shape[i] === SHAPE.capsule) return Math.hypot(g[a + 2]! - g[a]!, g[a + 3]! - g[a + 1]!);
    // An arc is kept as equal pieces with their ends on the circle.
    const at = (k: number) => [g[a + 1 + 2 * k]!, g[a + 2 + 2 * k]!] as const;
    const pieces = (z - a - 1) / 2 - 1;
    const circle = circleThrough(at(0), at(pieces >> 1), at(pieces));
    const piece = Math.hypot(at(1)[0] - at(0)[0], at(1)[1] - at(0)[1]);
    return circle ? pieces * 2 * circle.r * Math.asin(Math.min(piece / (2 * circle.r), 1)) : piece * pieces;
  }

  /** The via at a scene index. */
  via(i: number, s = this.scene): ViaNow {
    const a = s.geomStart[i]!;
    const { width } = (s === this.scene ? this.vias : this.board.model.vias)[s.source[i]!]!;
    return { x: s.geom[a]!, y: s.geom[a + 1]!, diameter: 2 * s.geom[a + 2]!, drill: 2 * width, net: s.nets[s.net[i]!]?.name ?? "", locked: Boolean(s.locked[i]) };
  }

  get index(): SpatialIndex {
    return (this.grid ??= new SpatialIndex(this.scene));
  }

  get model(): RenderModel {
    const { stale } = this;
    if (stale.parts.size || stale.tracks.size || stale.vias || stale.holes) this.redraw();
    return this.drawn;
  }

  // ---------------------------------------------------------------- edits

  /** Makes these objects what the history says they are. */
  update(ids: Iterable<string>, history: EditHistory): void {
    const { scene } = this;
    // Objects are rewritten in place, so the revision's own numbers are put aside first.
    this.saved ??= {
      ...scene, bounds: scene.bounds.slice(), geom: scene.geom.slice(), net: scene.net.slice(), layers: scene.layers.slice(), locked: scene.locked.slice(),
    };
    const added: ((w: SceneWriter) => void)[] = [];
    const first = scene.count;
    for (const id of ids) {
      const edit = history.of(id);
      const i = this.byId.get(id);
      switch (i === undefined ? edit?.target.kind : KIND_NAMES[scene.kind[i]!]) {
        case "track": {
          const t = this.after(i, edit, this.track.bind(this));
          if (i !== undefined) this.putTrack(i, t);
          else if (t) {
            const source = this.tracks++;
            this.stale.tracks.add(t.layer);
            added.push((w) => w.track({ ...t, id, kind: "segment", mid: null, net: t.net || null, length: Math.hypot(t.end.x - t.start.x, t.end.y - t.start.y) }, source));
          }
          break;
        }
        case "via": {
          const v = this.after(i, edit, this.via.bind(this));
          if (i !== undefined) this.putVia(i, v);
          else if (v) {
            const source = this.vias.push(circleOf(v)) - 1;
            this.stale.vias = true;
            added.push((w) => w.via({ ...v, id, position: v, net: v.net || null, layers: [], via_type: "through" }, source));
          }
          break;
        }
        default: {
          const part = this.partAfter(id, edit);
          if (i !== undefined) this.putPart(i, part);
          else if (part) {
            const c = renderComponent(part, this.parts.push(null) - 1, this.kindOf);
            added.push((w) => {
              this.parts[c.index] = c;
              this.partAt[c.index] = first + w.items.length;
              w.component(c);
              this.touch(c);
            });
          }
        }
      }
    }
    if (added.length) {
      const w = this.writer.restart(first);
      for (const write of added) write(w);
      append(scene, w.finish());
      w.items.forEach((item, k) => {
        this.byId.set(item.id, first + k);
        this.changed(first + k);
      });
    }
    Object.assign(scene, groupByNet(scene.net, scene.nets.length));
    this.grid = null;
  }

  /** What has been edited since the last time this was asked: objects, and nets that they were or are on. */
  takeChanges(): { objects: ReadonlySet<number>; nets: ReadonlySet<number> } {
    const { changes } = this;
    this.changes = { objects: new Set(), nets: new Set() };
    return changes;
  }

  /** To be called before and after an object is something else. */
  private changed(i: number): void {
    const net = this.scene.net[i]!;
    this.changes.objects.add(i);
    if (net >= 0) this.changes.nets.add(net);
    this.copper.forget(i);
  }

  private partAfter(id: string, edit: Edit | null): Footprint | null {
    if (edit?.kind === "remove_component") return null;
    if (edit?.kind === "add_component") {
      const base = this.revisionPart(edit.after.copy_of);
      return base ? newComponent(base, id, edit.after, this.flip) : null;
    }
    const base = this.revisionPart(id);
    if (!base) return null; // added earlier, and undone
    return edit?.kind === "edit_component" ? applyState(base, edit.after, this.flip) : base;
  }

  /** A track or via with its edit in effect. Null: it isn't on the board. */
  private after<T extends TrackNow | ViaNow>(i: number | undefined, edit: Edit | null, was: (i: number, s: Scene) => T): T | null {
    if (edit?.kind.startsWith("remove_")) return null;
    if (edit?.kind.startsWith("add_")) return { net: "", locked: false, ...edit.after } as unknown as T;
    if (i === undefined || i >= this.original.count) return null; // added earlier, and undone
    return { ...was(i, this.original), ...edit?.after };
  }

  /** Takes objects off the board, from `i` up to `end`. */
  private lose(i: number, end = i + 1): void {
    const { scene } = this;
    scene.layers.fill(this.nowhere, i, end);
    scene.net.fill(-1, i, end);
    for (let k = i; k < end; k++) scene.bounds.set([Infinity, Infinity, -Infinity, -Infinity], 4 * k);
  }

  private putPart(i: number, part: Footprint | null): void {
    const { scene } = this;
    const source = scene.source[i]!;
    const was = this.parts[source];
    let end = i + 1;
    while (end < scene.count && scene.parent[end] === i) end++;
    if (was) {
      this.touch(was);
      for (let k = i + 1; k < end; k++) if (scene.net[k]! >= 0) scene.nets[scene.net[k]!]!.pads--;
    }
    for (let k = i; k < end; k++) this.changed(k);
    this.parts[source] = part && renderComponent(part, source, this.kindOf);
    if (!part) return this.lose(i, end);
    const w = this.writer.restart(i);
    w.component(this.parts[source]!);
    this.touch(this.parts[source]!);
    // The same pads, so the same number of numbers: only their values change.
    scene.geom.set(w.geom, scene.geomStart[i]!);
    scene.bounds.set(w.bounds, 4 * i);
    w.items.forEach((item, k) => {
      scene.layers[i + k] = item.layers;
      scene.net[i + k] = item.net;
      scene.locked[i + k] = Number(item.locked);
      scene.labels[i + k] = item.label;
      this.changed(i + k);
    });
  }

  private putTrack(i: number, t: TrackNow | null): void {
    const { scene: s } = this;
    const net = () => s.nets[s.net[i]!];
    if (exists(s, i)) {
      this.stale.tracks.add(s.layerSets[s.layers[i]!]![0]!);
      if (net()) {
        net()!.tracks--;
        net()!.length -= this.trackLength(i);
      }
    }
    this.changed(i);
    if (!t) return this.lose(i);
    const a = s.geomStart[i]!;
    const reach = t.width / 2;
    const straight = s.shape[i] === SHAPE.capsule;
    if (straight) s.geom.set([t.start.x, t.start.y, t.end.x, t.end.y, reach], a);
    else s.geom[a] = reach; // an arc stays where it is
    this.put(i, t, this.writer.layerSet([t.layer]), straight ? s.geom.subarray(a, a + 4) : s.geom.subarray(a + 1, s.geomStart[i + 1]), reach);
    this.stale.tracks.add(t.layer);
    if (net()) {
      net()!.tracks++;
      net()!.length += this.trackLength(i);
    }
  }

  private putVia(i: number, v: ViaNow | null): void {
    const { scene: s } = this;
    const net = () => s.nets[s.net[i]!];
    this.stale.vias = true;
    if (exists(s, i) && net()) net()!.vias--;
    this.changed(i);
    if (!v) return this.lose(i);
    const a = s.geomStart[i]!;
    s.geom.set([v.x, v.y, v.diameter / 2], a);
    this.vias[s.source[i]!] = circleOf(v);
    this.put(i, v, i < this.original.count ? this.original.layers[i]! : this.everywhere, [v.x, v.y], v.diameter / 2);
    if (net()) net()!.vias++;
  }

  /** What tracks and vias have in common. */
  private put(i: number, { net, locked }: { net: string; locked: boolean }, layers: number, line: ArrayLike<number>, reach: number): void {
    const { scene: s } = this;
    const b = boundsOf({ line, reach });
    s.bounds.set([b.minX, b.minY, b.maxX, b.maxY], 4 * i);
    s.layers[i] = layers;
    s.net[i] = this.writer.net(net);
    s.locked[i] = Number(locked);
    s.labels[i] = net;
    this.changed(i);
  }

  // ---------------------------------------------------------------- drawing

  /** Leaves objects out of the drawing while they are being carried. */
  hide(objects: ReadonlySet<number>): void {
    const { scene: s, stale } = this;
    for (const i of new Set([...this.hidden, ...objects])) {
      if (this.hidden.has(i) && objects.has(i)) continue;
      if (s.kind[i] === KIND.component) {
        if (exists(s, i)) this.touch(this.part(i));
      } else if (s.kind[i] === KIND.track) stale.tracks.add(s.layerSets[s.layers[i]!]![0]!);
      else if (s.kind[i] === KIND.via) stale.vias = true;
    }
    this.hidden = objects;
  }

  isHidden = (i: number): boolean => this.hidden.size > 0 && (this.hidden.has(i) || this.hidden.has(this.scene.parent[i]!));

  /** Parts, tracks and vias by themselves, to draw on top of the board. */
  drawable(parts: RenderComponent[], tracks: ReadonlyMap<string, StrokeGroup[]> = new Map(), vias: Circle[] = []): Drawable {
    const { layers, holes } = partShapes(parts, this.kindOf);
    return {
      layers: this.drawn.layers.map((l) => ({ ...l, zones: [], drawings: NO_PARTS, tracks: tracks.get(l.name) ?? [], parts: layers.get(l.name) ?? NO_PARTS })),
      vias,
      holes,
    };
  }

  private touch({ source: c }: RenderComponent): void {
    for (const p of c.pads) {
      for (const l of p.layers) this.stale.parts.add(l);
      if (p.drill) this.stale.holes = true;
    }
    for (const g of c.graphics) this.stale.parts.add(g.layer);
  }

  private redraw(): void {
    const { stale, scene: s, hidden, drawn } = this;
    const next = { ...drawn };
    if (stale.parts.size || stale.holes) {
      const shown = this.parts.filter((c): c is RenderComponent => c !== null && !hidden.has(this.partAt[c.index]!));
      const { layers, holes } = partShapes(shown, this.kindOf);
      next.layers = next.layers.map((l) => (stale.parts.has(l.name) ? { ...l, parts: layers.get(l.name) ?? NO_PARTS } : l));
      if (stale.holes) next.holes = holes;
    }
    if (stale.tracks.size) {
      const strokes = new Map([...stale.tracks].map((l) => [l, new Map<number, StrokeGroup>()]));
      for (let i = 0; i < s.count; i++) {
        if (s.kind[i] !== KIND.track || hidden.has(i)) continue;
        const groups = strokes.get(s.layerSets[s.layers[i]!]![0]!);
        if (groups) addTrack(groups, s, i);
      }
      next.layers = next.layers.map((l) => (strokes.has(l.name) ? { ...l, tracks: [...strokes.get(l.name)!.values()] } : l));
    }
    if (stale.vias) {
      next.vias = [];
      for (let i = 0; i < s.count; i++) if (s.kind[i] === KIND.via && exists(s, i) && !hidden.has(i)) next.vias.push(this.vias[s.source[i]!]!);
    }
    this.drawn = next;
    stale.parts.clear();
    stale.tracks.clear();
    stale.vias = stale.holes = false;
  }
}

/** A via as it is drawn. */
export const circleOf = ({ x, y, diameter, drill }: Pick<ViaNow, "x" | "y" | "diameter" | "drill">): Circle => ({ x, y, r: diameter / 2, width: drill / 2 });

/** Adds a track of the scene to strokes grouped by width, as the renderer wants them. A straight one may have other ends. */
export function addTrack(groups: Map<number, StrokeGroup>, s: Scene, i: number, start?: Point, end?: Point): void {
  const [a, z] = [s.geomStart[i]!, s.geomStart[i + 1]!];
  const g = s.geom;
  if (s.shape[i] === SHAPE.capsule) addStroke(groups, 2 * g[a + 4]!, [start?.x ?? g[a]!, start?.y ?? g[a + 1]!, end?.x ?? g[a + 2]!, end?.y ?? g[a + 3]!]);
  else addStroke(groups, 2 * g[a]!, undefined, Array.from(g.subarray(a + 1, z)));
}

function append(s: Scene, more: Scene): void {
  const at = s.geom.length;
  const joined = <T extends Uint8Array | Uint16Array | Int32Array | Float64Array>(a: T, b: T): T => {
    const out = new (a.constructor as new (n: number) => T)(a.length + b.length);
    out.set(a);
    out.set(b, a.length);
    return out;
  };
  const geomStart = new Uint32Array(s.count + more.count + 1);
  geomStart.set(s.geomStart);
  more.geomStart.forEach((v, k) => (geomStart[s.count + k] = at + v));
  Object.assign(s, {
    count: s.count + more.count,
    kind: joined(s.kind, more.kind),
    shape: joined(s.shape, more.shape),
    source: joined(s.source, more.source),
    parent: joined(s.parent, more.parent),
    net: joined(s.net, more.net),
    layers: joined(s.layers, more.layers),
    locked: joined(s.locked, more.locked),
    bounds: joined(s.bounds, more.bounds),
    geom: joined(s.geom, more.geom),
    geomStart,
    ids: [...s.ids, ...more.ids],
    labels: [...s.labels, ...more.labels],
  } satisfies Partial<Scene>);
}
