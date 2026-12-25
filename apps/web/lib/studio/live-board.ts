/**
 * The board as the edits in effect make it.
 *
 * It keeps the scene that is picked from and the model that is drawn up to date, object by object, so an edit costs
 * the same on a large board as on a small one. An object keeps its index for as long as the board is open: new ones
 * get indices after everything else, and a removed one keeps its index but is nowhere (`exists`).
 *
 * The copper of zones is KiCad's. It is drawn as the file has it, or as KiCad filled them since; a zone that was edited
 * after that has none until they are filled again, and the others may be out of date (`filling`).
 */

import type { DraftFill, Footprint, Pad, PcbLayerDef, Point } from "@via/types";

import type { StudioBoard } from "@/lib/pcb/board-loader";
import { yShown } from "@/lib/pcb/coordinates";
import { circleThrough } from "@/lib/pcb/geometry";
import {
  addGraphic, addStroke, type Circle, emptyLayer, fillCorners, finished, inOrder, type KindOf, layerKinds, type LayerPrims, NO_PARTS, NO_ZONES, partShapes, type RenderComponent,
  renderComponent, type RenderModel, sheet, type StrokeGroup, zoneBorders, type ZoneShapes,
} from "@/lib/pcb/render-model";

import {
  abilities, type Abilities, asGraphic, type Corner, EDGE, type GraphicFacts, type GraphicNow, keepsFill, layerWith, movesCopper, newGraphic, newText, newZone, setGraphic, type TextFacts, type TextNow,
  withCopperLayers, type ZoneFacts, type ZoneNow,
} from "./board-objects";
import { applyState, copperStack, type LayerFlip, layerFlip, newComponent } from "./component-state";
import { Copper } from "./copper";
import { type Edit, type EditHistory, STACKUP, type TrackNow, type ViaNow } from "./edits";
import { boardOutline, type Outline } from "./outline";
import { exists, groupByNet, KIND, KIND_NAMES, type Pour, type Scene, SceneWriter, SHAPE } from "./scene";
import { boundsOf } from "./shapes";
import { SpatialIndex } from "./spatial-index";

export type Drawable = Pick<RenderModel, "layers" | "vias" | "holes">;

/** A zone, drawing or text of the board. */
export type Own =
  | { kind: "zone"; now: ZoneNow & ZoneFacts }
  | { kind: "graphic"; now: GraphicNow & GraphicFacts }
  | { kind: "text"; now: TextNow & TextFacts };
const LISTS = { zone: "zones", graphic: "graphics", text: "texts" } as const;
const isOwn = (kind: string | undefined): kind is Own["kind"] => kind !== undefined && kind in LISTS;

/** What is known about the copper of the zones. */
export interface Filling {
  /** Who filled them since the file was opened, and whose clearances were used. Null: nobody, it is the file's. */
  by: Pick<Extract<DraftFill, { status: "done" }>, "kicad_version" | "rules"> | null;
  /** Something was edited since then that may change it. */
  outdated: boolean;
}

/** What can be carried, to draw it on top of the board. */
export interface Loose {
  parts?: RenderComponent[];
  tracks?: ReadonlyMap<string, StrokeGroup[]>;
  vias?: Circle[];
  own?: readonly Own[];
}

export class LiveBoard {
  readonly scene: Scene;
  /** Components by their place in the design (`scene.source`), those added behind the others. Null: removed. */
  readonly parts: (RenderComponent | null)[];
  /** The layer table, with the edits to it. */
  layers: readonly PcbLayerDef[];
  flip: LayerFlip;
  kindOf: KindOf;
  /** Copper layers, front to back. */
  stack: readonly string[];
  readonly copper: Copper;
  /** What the board's file can store. */
  readonly can: Abilities;
  filling: Filling = { by: null, outdated: false };
  /** Zones in which the last filling left no copper. */
  leftEmpty: ReadonlySet<number> = new Set();
  /** Scene index of each of `parts`. */
  readonly partAt: number[] = [];

  private writer: SceneWriter;
  private readonly nowhere: number;
  /** Vias as they are drawn, by their place in the design; those added behind the others. */
  private readonly vias: Circle[];
  private tracks: number;
  /** Zones, drawings and texts by their place in the design, like `parts`. */
  private readonly own: { [K in Own["kind"]]: (Extract<Own, { kind: K }>["now"] | null)[] };
  /** The copper that KiCad made of the zones, by the edit that asked for it. A draft doesn't keep it. */
  private readonly fills = new WeakMap<Edit, { by: NonNullable<Filling["by"]>; pours: readonly Pour[]; empty: readonly number[] }>();
  /** Parts as the revision has them, but with pads on the copper layers that there are now. */
  private relayered = new WeakMap<Footprint, Footprint>();
  private ids: Map<string, number> | null = null;
  private saved: Scene | null = null;
  private savedCopper: Copper | null = null;
  private grid: SpatialIndex | null = null;
  private savedGrid: SpatialIndex | null = null;
  private edges: Outline | null = null;
  private drawn: RenderModel;
  /** Layers whose drawings have to be collected again before the next frame: those of components, tracks, or the board itself. */
  private readonly stale = { parts: new Set<string>(), tracks: new Set<string>(), own: new Set<string>(), vias: false, holes: false };
  private hidden: ReadonlySet<number> = new Set();
  private changes = { objects: new Set<number>(), nets: new Set<number>() };

  constructor(readonly board: StudioBoard) {
    const { scene, model, info, objects } = board;
    this.scene = scene;
    this.drawn = model;
    this.parts = [...model.components];
    this.vias = [...model.vias];
    this.tracks = model.counts.tracks;
    this.own = { zone: [...objects.zones], graphic: [...objects.graphics], text: [...objects.texts] };
    this.can = abilities(info.source.format_version as string | null);
    this.layers = info.layers;
    this.flip = layerFlip(info.layers);
    this.kindOf = layerKinds(info.layers);
    this.stack = copperStack(info.layers);
    this.writer = new SceneWriter(info.layers, this.kindOf, scene.layerSets, scene.nets);
    this.nowhere = this.writer.layerSet([]);
    this.copper = new Copper(scene, info.layers, this.pad);
    for (let i = 0; i < scene.count; i++) if (scene.kind[i] === KIND.component) this.partAt[scene.source[i]!] = i;
  }

  /** Whether it is a KiCad board. Others can only be looked at, and their files hold no copper for zones. */
  get isKicad(): boolean {
    return this.board.info.source.format === "kicad";
  }

  /** Y as the board's own tool counts it, for showing. Only boards that count it down like VIA can be edited. */
  yShown(y: number): number {
    return yShown(y, this.board.info.source.y_axis);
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

  /** A component as the revision has it, on the copper layers that there are now. */
  revisionPart(id: string): Footprint | undefined {
    const i = this.byId.get(id);
    const part = i === undefined ? undefined : this.board.model.components[this.scene.source[i]!]?.source;
    if (!part || this.stack.length === this.revisionStack.length) return part;
    let now = this.relayered.get(part);
    if (!now) this.relayered.set(part, (now = this.relayer(part)));
    return now;
  }

  /** A pad through the board is on every copper layer. */
  private relayer(part: Footprint): Footprint {
    const { stack, revisionStack: was } = this;
    const [added, gone] = [stack.filter((l) => !was.includes(l)), new Set(was.filter((l) => !stack.includes(l)))];
    const [front, back] = [stack[0]!, stack.at(-1)!];
    const pads = part.pads.map((p) => {
      const through = p.layers.includes(front) && p.layers.includes(back);
      return { ...p, layers: p.layers.flatMap((l) => (gone.has(l) ? [] : l === back && through ? [...added, l] : [l])) };
    });
    return { ...part, pads };
  }

  private get revisionStack(): string[] {
    return copperStack(this.board.info.layers);
  }

  /** The components that exist, in the order of the file. */
  components(): RenderComponent[] {
    return this.parts.filter((c) => c !== null);
  }

  /** The zone at a scene index. */
  zone(i: number): ZoneNow & ZoneFacts {
    return this.own.zone[this.scene.source[i]!]!;
  }

  /** The board's own drawing at a scene index. */
  graphic(i: number): GraphicNow & GraphicFacts {
    return this.own.graphic[this.scene.source[i]!]!;
  }

  /** The board's own text at a scene index. */
  text(i: number): TextNow & TextFacts {
    return this.own.text[this.scene.source[i]!]!;
  }

  /** The zone, drawing or text at a scene index, or null when it is something else. */
  ownAt(i: number): Own | null {
    const kind = KIND_NAMES[this.scene.kind[i]!];
    return isOwn(kind) ? ({ kind, now: this.own[kind][this.scene.source[i]!]! } as Own) : null;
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

  /** What the drawings on Edge.Cuts make, those of footprints included. */
  get outline(): Outline {
    return (this.edges ??= boardOutline([
      ...this.own.graphic.flatMap((g) => (g?.layer === EDGE ? { kind: g.shape, points: g.points } : [])),
      ...this.components().flatMap((c) => c.source.graphics.flatMap((g) => (g.layer === EDGE ? { kind: g.kind, points: g.points.map((p): Corner => [p.x, p.y]) } : []))),
    ]));
  }

  get model(): RenderModel {
    const { stale } = this;
    if (stale.parts.size || stale.tracks.size || stale.own.size || stale.vias || stale.holes) this.redraw();
    return this.drawn;
  }

  // ---------------------------------------------------------------- edits

  /** Makes these objects what the history says they are. */
  update(ids: ReadonlySet<string>, history: EditHistory): void {
    const { scene } = this;
    // Objects are rewritten in place, so the revision's own numbers are put aside first.
    this.saved ??= {
      ...scene, shape: scene.shape.slice(), bounds: scene.bounds.slice(), geom: scene.geom.slice(), net: scene.net.slice(), layers: scene.layers.slice(), locked: scene.locked.slice(),
    };
    if (ids.has(STACKUP) || this.board.info.layers.some((l) => ids.has(l.name)) || this.layers.some((l) => ids.has(l.name))) this.setLayers(history);
    const added: ((w: SceneWriter) => void)[] = [];
    const reshaped = new Map<number, number[]>();
    const first = scene.count;
    for (const id of ids) {
      const edit = history.of(id);
      const i = this.byId.get(id);
      const kind = i === undefined ? edit?.target.kind : KIND_NAMES[scene.kind[i]!];
      switch (kind) {
        case "zone":
        case "graphic":
        case "text": {
          const own = this.ownAfter(kind, i, edit);
          if (i !== undefined) this.putOwn(i, own, reshaped);
          else if (own) {
            const list = this.own[own.kind] as Own["now"][];
            const source = list.push(own.now) - 1;
            for (const l of layersOf(own)) this.stale.own.add(l);
            added.push((w) => writeOwn(w, own, source, id));
          }
          break;
        }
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
        case "component": {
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
    reshape(scene, reshaped);
    if (added.length) {
      const w = this.writer.restart(first);
      for (const write of added) write(w);
      append(scene, w.finish());
      w.items.forEach((item, k) => {
        this.byId.set(item.id, first + k);
        this.changed(first + k);
      });
    }
    this.pour(history);
    Object.assign(scene, groupByNet(scene.net, scene.nets.length));
    this.grid = this.edges = null;
  }

  /** The layer table after the edits in effect. */
  private setLayers(history: EditHistory): void {
    const { scene: s } = this;
    const stackup = history.of(STACKUP);
    const layers = stackup?.kind === "set_copper_layer_count" ? withCopperLayers(this.board.info.layers, stackup.after.count) : this.board.info.layers;
    this.layers = layers.map((l) => {
      const edit = history.of(l.name);
      return edit?.kind === "edit_layer" ? layerWith(l, edit.after) : l;
    });
    const stack = copperStack(layers);
    if (stack.length === this.stack.length) return;
    this.stack = stack;
    this.flip = layerFlip(layers);
    this.kindOf = layerKinds(layers);
    this.writer = new SceneWriter(layers, this.kindOf, s.layerSets, s.nets);
    this.copper.relayer(layers);
    this.relayered = new WeakMap();
    const inner = stack.slice(1, -1);
    const drawn = new Map(this.drawn.layers.map((l) => [l.name, l]));
    this.drawn = {
      ...this.drawn,
      layers: [
        ...this.drawn.layers.filter((l) => l.kind !== "copper" || stack.includes(l.name)),
        ...inner.filter((l) => !drawn.has(l)).map((l) => emptyLayer(l, "copper", "inner", inner.indexOf(l))),
      ].sort(inOrder),
    };
    // Whatever goes through the board is on other layers now.
    for (let i = 0; i < s.count; i++) {
      if (s.kind[i] === KIND.component) this.putPart(i, this.partAfter(s.ids[i]!, history.of(s.ids[i]!)));
      else if (s.kind[i] === KIND.via) this.putVia(i, this.after(i, history.of(s.ids[i]!), this.via.bind(this)));
    }
  }

  /** KiCad filled the zones as they are now: what it made of them, for the edit that asked for it. */
  addFill(edit: Edit, { ids, copper, kicad_version, rules }: Extract<DraftFill, { status: "done" }>): void {
    const pours = ids.flatMap((id, k) => {
      const zone = this.byId.get(id);
      return zone === undefined ? [] : copper[k]!.map((f): Pour => ({ zone, layers: this.writer.layerSet([f.layer]), corners: fillCorners(f), reach: f.stroke / 2 }));
    });
    const empty = ids.flatMap((id, k) => (copper[k]!.length ? [] : (this.byId.get(id) ?? [])));
    this.fills.set(edit, { by: { kicad_version, rules }, pours, empty });
  }

  /** The copper of the zones after the edits in effect. */
  private pour(history: EditHistory): void {
    const { scene: s, board } = this;
    const { fill, since } = history.lastFill((e) => this.fills.has(e));
    const made = fill && this.fills.get(fill)!;
    const gone = new Set(since.filter((e) => e.target.kind === "zone" && (e.kind === "remove_zone" || !keepsFill(e.after))).map((e) => this.byId.get(e.target.id)));
    const all = made ? made.pours : this.original.pours;
    const now = gone.size ? all.filter((p) => !gone.has(p.zone)) : all;
    const layerOf = (id: string) => {
      const i = this.byId.get(id);
      return i !== undefined && i < this.original.count ? this.original.layerSets[this.original.layers[i]!]![0] : undefined;
    };
    this.leftEmpty = new Set(made?.empty.filter((i) => !gone.has(i)));
    const outdated = now.length > 0 && (since.some((e) => e.kind === "fill_zones") || movesCopper(since, board.info.layers, (id) => [layerOf(id), ...history.editsOf(id).map((e) => (e.after as { layer?: string }).layer)]));
    this.filling = { by: made ? made.by : null, outdated };
    if (now.length === s.pours.length && now.every((p, k) => p === s.pours[k])) return;
    const [before, after] = [new Set(s.pours), new Set(now)];
    for (const p of [...before, ...after]) {
      if (before.has(p) && after.has(p)) continue;
      this.stale.own.add(s.layerSets[p.layers]![0]!);
      if (s.net[p.zone]! >= 0) this.changes.nets.add(s.net[p.zone]!); // a zone that is gone has already said so
    }
    s.pours = now;
  }

  /** Copper zones that have no copper, except where KiCad has filled them as they are and none was left. */
  unfilled(): number[] {
    const { scene: s } = this;
    const poured = new Set(s.pours.map((p) => p.zone));
    const out: number[] = [];
    for (let i = 0; i < s.count; i++) if (s.kind[i] === KIND.zone && exists(s, i) && !poured.has(i) && !this.leftEmpty.has(i) && !this.zone(i).keepout && this.copper.mask(s.layers[i]!)) out.push(i);
    return out;
  }

  /** What is on these copper layers, e.g. `["3 tracks", "1 zone"]`. Pads and vias through the board don't count: they lose nothing. */
  usersOf(names: readonly string[]): string[] {
    const { scene: s } = this;
    const found: Record<string, number> = { track: 0, via: 0, zone: 0, drawing: 0, text: 0, pad: 0 };
    const on = (i: number) => s.layerSets[s.layers[i]!]!;
    for (let i = 0; i < s.count; i++) {
      if (!exists(s, i)) continue;
      const layers = on(i);
      const kind = KIND_NAMES[s.kind[i]!]!;
      if (kind === "component") found.drawing! += this.part(i).source.graphics.filter((g) => names.includes(g.layer)).length;
      else if (kind === "pad") found.pad! += Number(layers.length > 0 && layers.every((l) => names.includes(l)));
      else if (kind === "via") found.via! += Number(names.includes(layers[0]!) || names.includes(layers.at(-1)!));
      else if (layers.some((l) => names.includes(l))) found[kind === "graphic" ? "drawing" : kind]!++;
    }
    return Object.entries(found).filter(([, n]) => n).map(([what, n]) => `${n} ${what}${n === 1 ? "" : "s"}`);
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

  /** A zone, drawing or text with its edit in effect. Null: it isn't on the board. */
  private ownAfter(kind: Own["kind"], i: number | undefined, edit: Edit | null): Own | null {
    const was = i === undefined || i >= this.original.count ? null : this.board.objects[LISTS[kind]][this.scene.source[i]!]!;
    const now = () => {
      switch (edit?.kind) {
        case undefined:
          return was;
        case "add_zone":
          return newZone(edit.after);
        case "add_graphic":
          return newGraphic(edit.after, this.can);
        case "add_text":
          return newText(edit.after);
        case "edit_graphic":
          return was && setGraphic(was as GraphicNow & GraphicFacts, edit.after, this.can);
        case "edit_zone":
        case "edit_text":
          return was && { ...was, ...edit.after };
        default:
          return null;
      }
    };
    const after = now();
    return after && ({ kind, now: after } as Own);
  }

  private putOwn(i: number, own: Own | null, reshaped: Map<number, number[]>): void {
    const { scene: s } = this;
    const [source, was] = [s.source[i]!, this.ownAt(i)!];
    if (was.now) {
      for (const l of layersOf(was)) this.stale.own.add(l);
      if (was.kind === "zone" && s.net[i]! >= 0) s.nets[s.net[i]!]!.zones--;
    }
    this.changed(i);
    (this.own[was.kind] as (Own["now"] | null)[])[source] = own && own.now;
    if (!own) return this.lose(i);
    const w = this.writer.restart(i);
    writeOwn(w, own, source, s.ids[i]!);
    const [item] = w.items;
    if (!item) return this.lose(i); // too few points to be anywhere
    reshaped.set(i, w.geom.slice());
    s.shape[i] = item.shape;
    s.layers[i] = item.layers;
    s.net[i] = item.net;
    s.locked[i] = Number(item.locked);
    s.labels[i] = item.label;
    s.bounds.set(w.bounds, 4 * i);
    this.changed(i);
    for (const l of layersOf(own)) this.stale.own.add(l);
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
    // Its layers are those between the two that it ends on.
    const ends = i < this.original.count ? this.original.layerSets[this.original.layers[i]!]! : this.stack;
    const span = this.stack.slice(this.stack.indexOf(ends[0]!), this.stack.indexOf(ends.at(-1)!) + 1);
    this.put(i, v, this.writer.layerSet(span), [v.x, v.y], v.diameter / 2);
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
      else for (const l of s.layerSets[s.layers[i]!]!) stale.own.add(l);
    }
    this.hidden = objects;
  }

  isHidden = (i: number): boolean => this.hidden.size > 0 && (this.hidden.has(i) || this.hidden.has(this.scene.parent[i]!));

  /** Objects by themselves, to draw on top of the board. */
  drawable({ parts = [], tracks = new Map(), vias = [], own = [] }: Loose): Drawable {
    const { layers, holes } = partShapes(parts, this.kindOf);
    const sheets = ownShapes(own.map((o) => [o, false] as const));
    return {
      layers: this.drawn.layers.map((l) => ({ ...l, ...NOTHING, ...sheets.get(l.name), pours: [], tracks: tracks.get(l.name) ?? [], parts: layers.get(l.name) ?? NO_PARTS })),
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
    if (stale.own.size) {
      const pours = s.pours.filter((p) => !hidden.has(p.zone));
      const sheets = ownShapes(this.shown(stale.own, new Set(pours.map((p) => `${p.zone} ${p.layers}`))));
      const missing = [...stale.own].filter((name) => sheets.has(name) && !next.layers.some((l) => l.name === name));
      next.layers = [...next.layers, ...missing.map((l) => this.blank(l))]
        .map((l) => (stale.own.has(l.name) ? { ...l, ...NOTHING, ...sheets.get(l.name), pours: pours.filter((p) => s.layerSets[p.layers]![0] === l.name) } : l)).sort(inOrder);
    }
    if (stale.vias) {
      next.vias = [];
      for (let i = 0; i < s.count; i++) if (s.kind[i] === KIND.via && exists(s, i) && !hidden.has(i)) next.vias.push(this.vias[s.source[i]!]!);
    }
    this.drawn = next;
    stale.parts.clear();
    stale.tracks.clear();
    stale.own.clear();
    stale.vias = stale.holes = false;
  }

  /** The zones, drawings and texts on these layers that aren't hidden, and whether a zone has copper there. */
  private *shown(layers: ReadonlySet<string>, poured: ReadonlySet<string>): Generator<readonly [Own, boolean, string]> {
    const { scene: s, hidden } = this;
    for (let i = 0; i < s.count; i++) {
      if (s.kind[i]! <= KIND.track || s.kind[i] === KIND.component || !exists(s, i) || hidden.has(i)) continue;
      const own = this.ownAt(i)!;
      for (const l of layersOf(own)) if (layers.has(l)) yield [own, poured.has(`${i} ${this.writer.layerSet([l])}`), l];
    }
  }

  /** A layer that nothing was on so far. */
  private blank(name: string): LayerPrims {
    const { kind = "user", side = "none" } = this.layers.find((l) => l.name === name) ?? {};
    return emptyLayer(name, kind, side, 0);
  }
}

const layersOf = ({ kind, now }: Own): readonly string[] => (kind === "zone" ? now.layers : [now.layer]);

function writeOwn(w: SceneWriter, { kind, now }: Own, source: number, id: string): void {
  if (kind === "zone") w.zone(now, source, id);
  else if (kind === "graphic") w.graphic(now, source, id);
  else w.text(now, source, id);
}

type OwnShapes = Pick<LayerPrims, "zones" | "drawings" | "texts">;
const NOTHING: OwnShapes = { zones: NO_ZONES, drawings: { strokes: [], fills: [], circles: [] }, texts: [] };

/** Zones, drawings and texts as they are drawn, by layer. With each, whether it has copper (a zone), and the layer if it isn't all of its own. */
function ownShapes(objects: Iterable<readonly [Own, boolean, string?]>): Map<string, OwnShapes> {
  const sheets = new Map<string, { zones: ZoneShapes; drawings: ReturnType<typeof sheet>; texts: TextNow[] }>();
  const on = (name: string) => {
    let s = sheets.get(name);
    if (!s) sheets.set(name, (s = { zones: { filled: [], empty: [], keepouts: [] }, drawings: sheet(), texts: [] }));
    return s;
  };
  for (const [own, poured, layer] of objects) {
    if (own.kind === "graphic") addGraphic(on(own.now.layer).drawings, asGraphic(own.now));
    else if (own.kind === "text") on(own.now.layer).texts.push(own.now);
    else {
      const { layers, outline, holes, keepout } = own.now;
      const borders = zoneBorders(outline, holes);
      for (const l of layer ? [layer] : layers) on(l).zones[keepout ? "keepouts" : poured ? "filled" : "empty"].push(...borders);
    }
  }
  return new Map([...sheets].map(([name, s]) => [name, { ...s, drawings: finished(s.drawings) }]));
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

/** Gives objects other numbers in `geom`. They may be more or fewer than before. */
function reshape(s: Scene, changed: ReadonlyMap<number, readonly number[]>): void {
  const length = (i: number) => s.geomStart[i + 1]! - s.geomStart[i]!;
  if ([...changed].every(([i, g]) => g.length === length(i))) {
    for (const [i, g] of changed) s.geom.set(g, s.geomStart[i]!);
    return;
  }
  const geomStart = new Uint32Array(s.count + 1);
  for (let i = 0; i < s.count; i++) geomStart[i + 1] = geomStart[i]! + (changed.get(i)?.length ?? length(i));
  const geom = new Float64Array(geomStart[s.count]!);
  let from = 0;
  const keep = (to: number) => geom.set(s.geom.subarray(s.geomStart[from]!, s.geomStart[to]!), geomStart[from]!);
  for (const i of [...changed.keys()].sort((a, b) => a - b)) {
    keep(i);
    geom.set(changed.get(i)!, geomStart[i]!);
    from = i + 1;
  }
  keep(s.count);
  Object.assign(s, { geom, geomStart } satisfies Partial<Scene>);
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
