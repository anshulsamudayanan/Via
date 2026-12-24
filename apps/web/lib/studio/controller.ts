/**
 * Studio's interaction core: viewport, tools, hover, selection, layers and drawing.
 *
 * No React here. Panels subscribe to `state`, which changes when something they show changes. What changes
 * many times a second (the pointer and the zoom level) has its own channel, so moving around the board never
 * re-renders them. Coordinates passed in are CSS pixels relative to the canvas; everything stored about the
 * board is millimetres.
 */

import type { LayerKind } from "@via/types";

import type { StudioBoard } from "@/lib/pcb/board-loader";
import type { Bounds } from "@/lib/pcb/geometry";
import type { Region } from "@/lib/pcb/overlay";
import { type Theme, VIEWER_COLORS } from "@/lib/pcb/palette";
import { drawBoard, type LayerOptions, type ObjectToggles } from "@/lib/pcb/renderer";
import { fitViewport, focusOn, panBy, screenToWorld, type Viewport, zoomAt } from "@/lib/pcb/viewport";

import { EDGE } from "./board-objects";
import { chainOf, type End, type Missing, objectsOf } from "./connectivity";
import { type DrawTool, Drawing, NEW_PEN, type Pen } from "./drawing";
import { Editor, type Handle } from "./editor";
import { GRID_SIZES, snap, type Units, visibleStep } from "./grid";
import { objectsAt, objectsIn } from "./hit-test";
import { drawLabels } from "./labels";
import { LiveBoard } from "./live-board";
import type { Motion } from "./motion";
import { drawCarried, drawDifferences, drawGaps, drawHandles, drawMark, drawMissing, drawMoves, drawNet, drawPointer, drawRoute, drawSelection, drawShape, type Side } from "./overlay";
import type { Corners, ViaSize } from "./route";
import { Routing } from "./routing";
import { KIND, KIND_NAMES, type KindName, netObjects, objectBounds, padsOf, type Pour, type Scene } from "./scene";
import type { SpatialIndex } from "./spatial-index";

export type Tool = "select" | "pan" | "route" | "via" | DrawTool;

export interface StudioPrefs {
  units: Units;
  grid: number;
  gridVisible: boolean;
  snapToGrid: boolean;
  labels: boolean;
  dimInactive: boolean;
  /** What is connected goes along when something moves: tracks that end in a part's pads, a track's neighbours. */
  follow: boolean;
  /** Lines between the places that still have to be connected. */
  missing: boolean;
  /** The angles that new tracks turn at. */
  corners: Corners;
  /** New tracks and vias aren't placed where they would be too close to something. */
  keepClear: boolean;
}

export interface StudioState extends StudioPrefs {
  /** Whether the board can be changed, or only looked at. */
  editable: boolean;
  /** Goes up whenever the board changes. The scene is changed in place, so whatever is worked out from it depends on this. */
  version: number;
  /** What is being moved with the pointer, in the history's words. */
  carrying: string | null;
  /** The track that is being drawn: its net, the layer that a via will take it to next, and how many clicks it has had. */
  route: { net: string | null; via: string | null; clicks: number } | null;
  /** How many corners the shape that is being drawn has. */
  placed: number;
  tool: Tool;
  /** Sizes for new tracks and vias that were typed. Null: what the net's class says, or what the board has. */
  trackWidth: number | null;
  viaSize: ViaSize | null;
  /** What new drawings and texts look like. */
  pen: Pen;
  /** Selected objects, as indices into the scene. */
  selection: readonly number[];
  /** Kinds a click or box may select. */
  filter: Readonly<Record<KindName, boolean>>;
  visibleLayers: ReadonlySet<string>;
  show: Readonly<ObjectToggles>;
  activeLayer: string | null;
  /** Highlighted net, as an index into the scene's nets. */
  net: number | null;
  /** Where the finding is that somebody looks at. */
  mark: Region | null;
  /** A proposal is being looked at: whether the board is shown as proposed, or as it is now. Null: there is none. */
  preview: "proposed" | "now" | null;
}

export interface CursorInfo {
  x: number;
  y: number;
  /** Object under the pointer. */
  hover: number | null;
}

/** Another board beside this one, to see what is different. */
export interface Beside {
  live: LiveBoard;
  /** It is the older one of the two. */
  older: boolean;
  shown: "older" | "both" | "newer";
  /** What is different, as objects of the older board and of the newer one. */
  was: readonly number[];
  now: readonly number[];
  /** What somebody looks at of it. The others step back. */
  open: Pick<Beside, "was" | "now"> | null;
  show: (which: Beside["shown"]) => void;
  leave: () => void;
}

/** Where someone was looking and what they had selected, to go on from there when the next revision opens. */
export type View = Pick<StudioState, "tool" | "filter" | "visibleLayers" | "show" | "activeLayer"> & {
  viewport: Viewport | null;
  fitted: boolean;
  net: string | null;
  selected: string[];
};

export type LayerPreset = "all" | "front" | "back" | "copper" | "default";

/** Boards with more primitives than this show the last full frame, moved and scaled, while the view moves. */
const HEAVY_PRIMITIVES = 40_000;
/** So do boards with more selected than this; the selection itself comes back when the view settles. */
const HEAVY_SELECTION = 3_000;
/** And those that this computer is too slow for: so many full frames in a row took so long while the view moved. */
const [SLOW_FRAMES, SLOW_MS] = [3, 40];
const CLICK_SLOP_PX = 3;
const PICK_TOLERANCE_PX = 4;
const HANDLE_REACH_PX = 7;
const ZOOM_STEP = 1.3;
/** How much is shown around a place that somebody goes to. */
const NEARBY_MM = 2;
const NOTHING: readonly number[] = [];
const NO_POURS: readonly Pour[] = [];
/** Kinds with their own on/off switch. The rest are shown and hidden by layer alone. */
const SWITCH: Partial<Record<number, keyof ObjectToggles>> = { [KIND.pad]: "pads", [KIND.via]: "vias", [KIND.track]: "tracks", [KIND.zone]: "zones" };

type Gesture =
  | { type: "pan"; x: number; y: number }
  | { type: "press"; x: number; y: number; additive: boolean; touch: boolean }
  /** Carried parts are put down when the button comes up. */
  | { type: "carry" }
  /** A track or via that is being drawn is placed when the button comes up. */
  | { type: "draw" }
  | { type: "marquee"; from: [number, number]; to: [number, number]; startX: number; endX: number; additive: boolean }
  | { type: "pinch"; distance: number; x: number; y: number };

export interface PointerInput {
  id: number;
  x: number;
  y: number;
  button: number;
  /** Shift, Ctrl or Command: add to or remove from the selection. */
  additive: boolean;
  touch: boolean;
  /** Ctrl or Command: carried parts leave the grid. */
  free?: boolean;
}

export class StudioController {
  readonly live: LiveBoard;
  readonly editor: Editor;
  readonly routing: Routing;
  readonly drawing: Drawing;
  state: StudioState;
  cursor: CursorInfo | null = null;
  /** Zoom relative to the fitted board. */
  zoomPct = 100;
  /** A drag from where the pointer is now would move the selected parts. */
  overMovable = false;
  /** What the board is compared with. */
  beside: Beside | null = null;

  private readonly listeners = new Set<() => void>();
  private readonly viewListeners = new Set<() => void>();
  private base: HTMLCanvasElement | null = null;
  private picked: HTMLCanvasElement | null = null;
  private over: HTMLCanvasElement | null = null;
  private theme: Theme = "dark";
  private size = { width: 0, height: 0 };
  /** Where the canvas is in the window. */
  private corner = { left: 0, top: 0 };
  private dpr = 1;
  private vp: Viewport | null = null;
  private fitScale = 1;
  /** The whole board is in view and nobody has moved it, so it should stay fitted when the window changes. */
  private fitted = false;
  private frame: number | null = null;
  private dirty = { base: false, selection: false, overlay: false, preview: false, moved: false };
  /** Where the view was in the last full frame. Every frame has an object of its own. */
  private painted: Viewport | null = null;
  /** A copy of that frame, made when the view moves away from it. */
  private snapshot: { canvas: HTMLCanvasElement; vp: Viewport } | null = null;
  private idle: ReturnType<typeof setTimeout> | null = null;
  private readonly heavyBoard: boolean;
  private slowFrames = 0;

  private gesture: Gesture | null = null;
  private readonly touches = new Map<number, { x: number; y: number }>();
  private spaceHeld = false;
  /** Where the last click landed and what was there, so clicking again cycles through it. */
  private lastPick: { x: number; y: number; found: number[]; at: number } | null = null;
  private layerSetVisible: boolean[] = [];
  private selectionPads: readonly number[] = NOTHING;
  private netItems: readonly number[] = NOTHING;
  private netPours: readonly Pour[] = NO_POURS;
  /** What is drawn of the differences from the board beside this one. */
  private sides: (Side & { index: () => SpatialIndex; labelled: ReadonlySet<number> })[] = [];
  /** Whether the person may change this board. */
  private allowed = false;

  constructor(
    readonly board: StudioBoard,
    prefs: StudioPrefs,
    /** Called when the person changes a setting, to remember it. */
    private readonly onPrefs: (prefs: StudioPrefs) => void = () => undefined,
    /** Opens the board as another revision of it was being looked at. */
    private readonly from: View | null = null,
  ) {
    this.live = new LiveBoard(board);
    this.editor = new Editor(this, this.live);
    this.routing = new Routing(this, this.live);
    this.drawing = new Drawing(this, this.live);
    this.heavyBoard = board.model.counts.tracks + board.model.counts.pads > HEAVY_PRIMITIVES;
    const front = this.live.model.layers.find((l) => l.kind === "copper" && l.side === "top") ?? this.live.model.layers.find((l) => l.kind === "copper");
    this.state = {
      ...prefs,
      tool: "select",
      selection: NOTHING,
      filter: Object.fromEntries(KIND_NAMES.map((k) => [k, true])) as Record<KindName, boolean>,
      visibleLayers: this.presetLayers("default"),
      show: { tracks: true, pads: true, vias: true, zones: true },
      activeLayer: front?.name ?? null,
      net: null,
      mark: null,
      preview: null,
      editable: false,
      version: 0,
      carrying: null,
      route: null,
      placed: 0,
      trackWidth: null,
      viaSize: null,
      pen: NEW_PEN,
    };
    if (from) {
      const { tool, filter, visibleLayers, show, activeLayer } = from;
      const net = this.scene.nets.findIndex((n) => n.name === from.net);
      this.state = { ...this.state, tool, filter, visibleLayers, show, activeLayer, net: net < 0 ? null : net };
    }
    this.layerSetVisible = this.visibleSets();
    this.showNet(this.state.net);
    this.select((from?.selected ?? []).flatMap((id) => this.live.find(id) ?? []).filter(this.drawn));
  }

  view(): View {
    const { tool, filter, visibleLayers, show, activeLayer, net, selection } = this.state;
    const { ids, nets } = this.scene;
    return { tool, filter, visibleLayers, show, activeLayer, viewport: this.vp, fitted: this.fitted, net: net === null ? null : nets[net]!.name, selected: selection.map((i) => ids[i]!) };
  }

  /** The board as it is now, edits included. Always the same object, changed in place. */
  get scene(): Scene {
    return this.live.scene;
  }
  get index(): SpatialIndex {
    return this.live.index;
  }

  // ---------------------------------------------------------------- subscriptions

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  };
  getState = () => this.state;
  /** Pointer position and zoom level. */
  subscribeView = (fn: () => void) => {
    this.viewListeners.add(fn);
    return () => void this.viewListeners.delete(fn);
  };
  getCursor = () => this.cursor;
  getZoom = () => this.zoomPct;

  private set(patch: Partial<StudioState>, redraw: "base" | "selection" | "overlay" | null): void {
    this.state = { ...this.state, ...patch };
    if (redraw) this.invalidate(redraw);
    this.listeners.forEach((l) => l());
  }

  /** Puts the crosshair somewhere without the pointer: the arrow keys have moved what is being carried or drawn. */
  pointAt(x: number, y: number): void {
    this.setCursor({ x, y, hover: null });
  }

  private setCursor(c: CursorInfo | null): void {
    this.cursor = c;
    this.invalidate("overlay");
    this.viewListeners.forEach((l) => l());
  }

  // ---------------------------------------------------------------- canvases

  /** Three stacked canvases, bottom to top: the board, the selection, and what follows the pointer. */
  attach(base: HTMLCanvasElement, selection: HTMLCanvasElement, overlay: HTMLCanvasElement): () => void {
    this.base = base;
    this.picked = selection;
    this.over = overlay;
    return () => {
      if (this.frame !== null) cancelAnimationFrame(this.frame);
      if (this.idle !== null) clearTimeout(this.idle);
      this.frame = null;
      this.idle = null;
      this.base = this.picked = this.over = null;
      this.painted = this.snapshot = null;
    };
  }

  setTheme(theme: Theme): void {
    this.theme = theme;
    this.redraw();
  }

  redraw = (): void => this.invalidate("base");

  /**
   * The canvas has this size, and its corner is here in the window. The board stays where it was on the screen, so
   * nothing moves away under the pointer when a panel or the options of a tool come or go. A fitted one is fitted
   * again, but not while something is being drawn on it.
   */
  resize(width: number, height: number, dpr: number, left = 0, top = 0): void {
    if (this.heavy) this.keepFrame(); // setting its size clears a canvas
    // A frame from a screen with another pixel density would be drawn at the wrong scale.
    if (dpr !== this.dpr) this.painted = this.snapshot = null;
    this.size = { width, height };
    this.dpr = dpr;
    for (const c of [this.base, this.picked, this.over]) {
      if (!c) continue;
      c.width = Math.max(1, Math.round(width * dpr));
      c.height = Math.max(1, Math.round(height * dpr));
    }
    const { vp, fitted, corner } = this;
    const opening = !vp;
    this.corner = { left, top };
    if ((opening || (fitted && !this.draws)) && width && height) this.fit();
    else if (vp) {
      this.setViewport(panBy(vp, corner.left - left, corner.top - top));
      this.fitted = fitted;
    }
    if (opening && this.vp && this.from?.viewport && !this.from.fitted) this.setViewport(this.from.viewport);
    // Paint now rather than in the next frame, or the board would blink for as long as a panel is being dragged.
    if (this.frame !== null) {
      cancelAnimationFrame(this.frame);
      this.paint();
    }
  }

  private get heavy(): boolean {
    return this.heavyBoard || this.slowFrames >= SLOW_FRAMES || this.state.selection.length > HEAVY_SELECTION;
  }

  private invalidate(what: "base" | "selection" | "overlay" | "preview"): void {
    this.dirty[what] = true;
    // Everything is drawn in board coordinates, so when the view moves the upper canvases follow.
    if (what === "base" || what === "preview") this.dirty.selection = this.dirty.overlay = true;
    if (this.base && this.frame === null) this.frame = requestAnimationFrame(this.paint);
  }

  private paint = (): void => {
    const from = performance.now();
    this.frame = null;
    const { base, preview, selection, overlay, moved } = this.dirty;
    this.dirty = { base: false, selection: false, overlay: false, preview: false, moved: false };
    if (base) this.paintBase();
    else if (preview) this.paintPreview();
    if (selection) this.paintSelection(preview && !base);
    if (overlay) this.paintOverlay();
    // Firefox draws while it is told to, others after that. All ask for the next frame once they are done with this one.
    if (moved) requestAnimationFrame(() => (this.slowFrames = performance.now() - from > SLOW_MS ? this.slowFrames + 1 : 0));
  };

  private layerOptions(viewport: Viewport): LayerOptions {
    const { visibleLayers, show, activeLayer } = this.state;
    return { viewport, theme: this.theme, visibleLayers, show, activeLayer };
  }

  private paintBase(): void {
    const canvas = this.base;
    const vp = this.vp;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !vp || !ctx) return;
    const { state: s, dpr, live, other } = this;
    const both = this.beside?.shown === "both"; // what is the same steps back
    const { model, scene, index, outline } = other ?? live;
    drawBoard(ctx, model, {
      ...this.layerOptions(vp),
      ...this.size,
      dpr,
      selected: null,
      underlay: s.gridVisible ? (c) => this.drawGrid(c, vp) : undefined,
      dim: both || s.net !== null ? 0.3 : s.dimInactive && s.activeLayer ? 0.25 : 1,
      dimActive: both || (s.net !== null && !s.route), // what a track has to keep clear of stays in full view
    });
    if (!other) drawNet(ctx, scene, this.netItems, this.netPours, vp, dpr, this.theme);
    if (s.missing && !this.beside) drawMissing(ctx, this.editor.connectivity.missing.filter((m) => !live.isHidden(m.from.piece) && !live.isHidden(m.to.piece)), s.net, { viewport: vp, dpr, theme: this.theme });
    if (s.visibleLayers.has(EDGE)) drawGaps(ctx, outline.gaps, { viewport: vp, dpr, theme: this.theme });
    if (s.labels) drawLabels(ctx, { scene, index, viewport: vp, ...this.size, dpr, theme: this.theme, visible: other ? this.seenOn(scene) : this.inPlace });
    this.painted = { ...vp };
  }

  /** Copies the last full frame while it is still on the canvas. */
  private keepFrame(): void {
    const { base, painted, snapshot } = this;
    if (!base || !painted || snapshot?.vp === painted) return;
    const canvas = snapshot?.canvas ?? document.createElement("canvas");
    canvas.width = base.width;
    canvas.height = base.height;
    canvas.getContext("2d")?.drawImage(base, 0, 0);
    this.snapshot = { canvas, vp: painted };
  }

  /** The last full frame, moved and scaled to the current viewport. */
  private paintPreview(): void {
    this.keepFrame();
    const canvas = this.base;
    const ctx = canvas?.getContext("2d");
    const vp = this.vp;
    const snap = this.snapshot;
    if (!canvas || !ctx || !vp || !snap) return;
    const { dpr } = this;
    const k = vp.scale / snap.vp.scale;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.fillStyle = VIEWER_COLORS[this.theme].background;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.setTransform(k, 0, 0, k, dpr * (vp.tx - snap.vp.tx * k), dpr * (vp.ty - snap.vp.ty * k));
    ctx.drawImage(snap.canvas, 0, 0);
  }

  private paintSelection(moving: boolean): void {
    const ctx = this.picked?.getContext("2d");
    if (!ctx || !this.vp) return;
    const { selection, labels } = this.state;
    const items = this.editor.carrying || this.other || (moving && selection.length > HEAVY_SELECTION) ? NOTHING : selection;
    const frame = { viewport: this.vp, dpr: this.dpr, theme: this.theme };
    drawDifferences(ctx, this.sides, frame);
    if (labels && this.beside?.shown === "both") for (const { scene, index, labelled } of this.sides) drawLabels(ctx, { ...frame, ...this.size, scene, index: index(), visible: (i) => labelled.has(i) });
    drawSelection(ctx, this.scene, items, this.other ? NOTHING : this.selectionPads, frame, true);
    if (this.state.mark && !this.other) drawMark(ctx, this.state.mark, frame);
    if (this.editor.preview) drawMoves(ctx, this.editor.preview.moves, frame);
    if (!this.draws) drawHandles(ctx, this.editor.handles, (1.5 * HANDLE_REACH_PX) / this.vp.scale, frame);
  }

  private paintOverlay(): void {
    const ctx = this.over?.getContext("2d");
    if (!ctx || !this.vp) return;
    const g = this.gesture;
    const c = this.cursor;
    const frame = { viewport: this.vp, dpr: this.dpr, theme: this.theme };
    const { editor, routing, drawing, live } = this;
    const move = editor.carrying?.move;
    const copper = routing.route ?? routing.spot;
    if (move) {
      drawCarried(ctx, move, frame, this.layerOptions(this.vp));
      if (this.state.missing) drawMissing(ctx, this.carriedMissing(move), this.state.net, frame);
    } else if (copper) drawRoute(ctx, live, routing, (net) => editor.clearance.between(net, net), frame, this.layerOptions(this.vp));
    else if (drawing.tool) drawShape(ctx, live, drawing, frame, this.layerOptions(this.vp));
    const at = move?.lead ?? routing.route?.end ?? routing.spot;
    const next = drawing.next;
    drawPointer(ctx, this.scene, {
      ...frame,
      hover: g || move ? null : (c?.hover ?? null),
      marquee: g?.type === "marquee" ? { box: boxOf(g.from, g.to), enclosed: g.endX >= g.startX } : null,
      crosshair: at ? [at.x, at.y] : next ?? (c && this.state.tool !== "pan" ? this.snapped(c.x, c.y) : null),
    }, Boolean(move ?? copper ?? drawing.tool));
  }

  /** The missing connections of what is being carried, where they are now. */
  private carriedMissing(move: Motion) {
    const { live } = this;
    const now = move.places();
    const place = ({ piece, x, y }: End) => (live.isHidden(piece) ? now(piece, { x, y }) : { x, y });
    return this.editor.connectivity.missing.filter((m) => live.isHidden(m.from.piece) || live.isHidden(m.to.piece)).map((m) => ({ ...m, from: place(m.from), to: place(m.to) }));
  }

  private drawGrid(ctx: CanvasRenderingContext2D, vp: Viewport): void {
    const colors = VIEWER_COLORS[this.theme];
    const step = visibleStep(this.state.grid, vp.scale);
    const [x0, y0] = screenToWorld(vp, 0, 0);
    const [x1, y1] = screenToWorld(vp, this.size.width, this.size.height);
    const lines = (every: number, color: string) => {
      ctx.beginPath();
      for (let i = Math.ceil(x0 / every); i * every <= x1; i++) {
        ctx.moveTo(i * every, y0);
        ctx.lineTo(i * every, y1);
      }
      for (let i = Math.ceil(y0 / every); i * every <= y1; i++) {
        ctx.moveTo(x0, i * every);
        ctx.lineTo(x1, i * every);
      }
      ctx.strokeStyle = color;
      ctx.lineWidth = 1 / vp.scale;
      ctx.stroke();
    };
    lines(step, colors.grid);
    lines(step * 10, colors.gridMajor);
  }

  // ---------------------------------------------------------------- viewport

  get viewport(): Viewport | null {
    return this.vp;
  }

  private setViewport(vp: Viewport): void {
    this.vp = vp;
    this.fitted = false;
    if (this.heavy && this.painted) {
      this.invalidate("preview");
      if (this.idle !== null) clearTimeout(this.idle);
      this.idle = setTimeout(() => {
        this.idle = null;
        this.invalidate("base");
      }, 140);
    } else {
      this.dirty.moved = true;
      this.invalidate("base");
    }
    this.zoomPct = Math.round((vp.scale / this.fitScale) * 100);
    this.viewListeners.forEach((l) => l());
  }

  /** The board as large as its outline, or everything on it when it has none. */
  private get extent(): Bounds {
    return this.live.outline.bounds ?? this.board.model.bounds;
  }

  fit = (): void => {
    const { width, height } = this.size;
    if (!width || !height) return;
    const vp = fitViewport(this.extent, width, height);
    this.fitScale = vp.scale;
    this.setViewport(vp);
    this.fitted = true;
  };

  /** Shows everything, including what lies outside the board outline. */
  fitAll = (): void => {
    const { width, height } = this.size;
    if (width && height) this.setViewport(fitViewport(this.index.extent ?? this.extent, width, height));
  };

  /** Far enough out to see everything with room around it. */
  private get minScale(): number {
    const { width, height } = this.size;
    return Math.min(this.fitScale / 5, fitViewport(this.index.extent ?? this.extent, width, height).scale / 2);
  }

  zoom(direction: 1 | -1): void {
    if (this.vp) this.setViewport(zoomAt(this.vp, direction > 0 ? ZOOM_STEP : 1 / ZOOM_STEP, this.size.width / 2, this.size.height / 2, this.minScale));
  }

  pan(dx: number, dy: number): void {
    if (this.vp) this.setViewport(panBy(this.vp, dx, dy));
  }

  wheel(x: number, y: number, deltaY: number, lines: boolean): void {
    // Limited per event, so a fast wheel or trackpad can't jump across the whole range at once.
    const step = Math.min(Math.max(-deltaY * (lines ? 0.05 : 0.0015), -0.5), 0.5);
    if (this.vp) this.setViewport(zoomAt(this.vp, Math.exp(step), x, y, this.minScale));
  }

  zoomTo(items: Iterable<number>): void {
    const b = objectBounds(this.scene, items);
    const { width, height } = this.size;
    if (b && width && height) this.setViewport(focusOn(b, width, height, 0.5, this.fitScale * 40));
  }

  // ---------------------------------------------------------------- what can be seen and picked

  /** Drawn right now: its layer is on and its kind isn't hidden. */
  drawn = (i: number): boolean => this.shows(this.scene, this.layerSetVisible, i);
  private shows({ kind, layers }: Scene, on: readonly boolean[], i: number): boolean {
    const key = SWITCH[kind[i]!];
    return on[layers[i]!]! && (!key || this.state.show[key]);
  }
  /** The same for the objects of another board. */
  private seenOn(scene: Scene): (i: number) => boolean {
    const on = this.visibleSets(scene);
    return (i) => this.shows(scene, on, i);
  }
  /** Drawn, and not on its way to somewhere else. */
  private inPlace = (i: number): boolean => this.drawn(i) && !this.live.isHidden(i);
  private pickable = (i: number): boolean => this.state.filter[KIND_NAMES[this.scene.kind[i]!]!] && this.drawn(i) && !this.other;
  private onActiveLayer = (i: number): boolean =>
    this.state.activeLayer !== null && this.scene.layerSets[this.scene.layers[i]!]!.includes(this.state.activeLayer);

  private visibleSets({ layerSets }: Scene = this.scene): boolean[] {
    return layerSets.map((names) => names.some((n) => this.state.visibleLayers.has(n)));
  }

  /** Shows or hides layers and kinds. What can't be seen any more is neither selected nor highlighted. */
  private setVisibility(patch: Partial<Pick<StudioState, "visibleLayers" | "show">>): void {
    this.state = { ...this.state, ...patch };
    this.layerSetVisible = this.visibleSets();
    this.showNet(this.state.net);
    this.showSides();
    this.invalidate("base");
    this.select(this.state.selection.filter(this.drawn));
  }

  /** What is drawn of the highlighted net. */
  private showNet(net: number | null): void {
    const { scene: s, state } = this;
    this.netItems = net === null ? NOTHING : netObjects(s, net).filter(this.inPlace);
    this.netPours = net === null || !state.show.zones ? NO_POURS : s.pours.filter((p) => s.net[p.zone] === net && this.layerSetVisible[p.layers]);
  }

  /** The board was changed. What is gone is no longer selected, and what is worked out from the board is out of date. */
  refresh(): void {
    this.layerSetVisible = this.visibleSets();
    this.showNet(this.state.net);
    this.lastPick = null;
    this.overMovable = false;
    if (this.cursor) this.cursor = { ...this.cursor, hover: null };
    this.state = { ...this.state, version: this.state.version + 1 };
    this.invalidate("base");
    this.select(this.state.selection.filter(this.drawn));
  }

  /** Parts were picked up or put down, or turned on their way: what is left out of the drawing is different now. */
  carried(): void {
    const { carrying } = this.editor;
    this.showNet(this.state.net);
    this.overMovable = false;
    this.set({ carrying: carrying?.label ?? null, tool: carrying ? "select" : this.state.tool }, "base");
  }

  /** A route was begun, has come further, or is over. */
  routed(): void {
    const { route } = this.routing;
    const net = route && (this.scene.nets[route.net]?.name ?? null);
    this.set({ route: route && { net, via: route.via, clicks: route.clicks } }, "overlay");
    if (route && route.layer !== this.state.activeLayer) this.showLayer(route.layer);
  }

  /** A shape was begun, has another corner, or is over. */
  drew(): void {
    this.set({ placed: this.drawing.corners.length }, "overlay");
  }

  /** Puts on the board what was clicked of a track or a shape, and ends it. */
  finishDrawing(): void {
    this.routing.stop();
    this.drawing.stop();
  }

  /** Whether the person may change this board. Anything half done is put back when they no longer may. */
  setEditable(editable: boolean): void {
    this.allowed = editable;
    if (!editable) {
      this.editor.leave();
      this.editor.cancel();
      this.routing.cancel();
      this.drawing.cancel();
    }
    this.lock();
  }

  /** A board can't be edited while a proposal for it or another board is on the screen. */
  private lock(): void {
    const { preview } = this.editor;
    const editable = this.allowed && !preview && !this.beside;
    this.set({ editable, preview: preview && (preview.shown ? "proposed" : "now"), tool: editable || this.state.tool === "pan" ? this.state.tool : "select" }, null);
  }

  /** A proposal was put on the screen or taken off it again. */
  previewed(): void {
    this.lock();
    this.refresh();
  }

  // ---------------------------------------------------------------- beside another board

  /** Puts another board beside this one, shows it in another way, or takes it off the screen again. */
  compare(beside: Beside | null): void {
    if (beside && !this.beside) {
      this.finishDrawing();
      this.editor.leave();
      this.editor.cancel();
      this.setMark(null);
      this.highlightNet(null);
      this.select([]);
      // Layers that only the other board has aren't in the list of layers to be switched on there.
      const here = new Set(this.live.model.layers.map((l) => l.name));
      const more = beside.live.model.layers.filter((l) => l.visibleByDefault && !here.has(l.name)).map((l) => l.name);
      if (more.length) this.setVisibility({ visibleLayers: new Set([...this.state.visibleLayers, ...more]) });
    }
    this.beside = beside;
    // Drawn as a difference instead. A zone is only an outline then, and keeps its copper.
    const own = beside?.shown === "both" ? (beside.older ? beside.now : beside.was) : NOTHING;
    this.live.hide(new Set(own.filter((i) => this.scene.kind[i] !== KIND.zone)));
    this.showSides();
    this.showNet(this.state.net);
    this.lastPick = null;
    if (this.cursor) this.cursor = { ...this.cursor, hover: null }; // it may not be on the screen any more
    this.lock();
    this.invalidate("base");
  }

  /** Goes to the difference that somebody looks at, and shows what can't be seen of it. */
  showDifference(): void {
    const { beside: b } = this;
    if (!b?.open) return;
    const { was, now } = b.open;
    const sides = [[b.older ? b.live : this.live, was], [b.older ? this.live : b.live, now]] as const;
    for (const [{ scene }, items] of sides) this.uncover(scene, items);
    const [one, two] = sides.flatMap(([{ scene }, items]) => objectBounds(scene, items) ?? []);
    if (one) this.bringIntoView(two ? boxOf([Math.min(one.minX, two.minX), Math.min(one.minY, two.minY)], [Math.max(one.maxX, two.maxX), Math.max(one.maxY, two.maxY)]) : one);
  }

  /** The other board, while it is the only one on the screen. */
  private get other(): LiveBoard | null {
    const { beside: b } = this;
    return b && b.shown !== "both" && (b.shown === "older") === b.older ? b.live : null;
  }

  /** What is about to be shown is on this board. */
  private lookHere(): void {
    if (this.other) this.beside!.show("both");
  }

  /** What is drawn of the differences: all of them on both boards, or what somebody looks at on one of them. */
  private showSides(): void {
    const { beside: b } = this;
    this.sides = !b ? [] : (["older", "newer"] as const).filter((which) => b.shown === "both" || b.shown === which).map((which) => {
      const live = (which === "older") === b.older ? b.live : this.live;
      const { scene } = live;
      const seen = this.seenOn(scene);
      const whole = (items: readonly number[]) => items.flatMap((i) => (scene.kind[i] === KIND.component ? [i, ...padsOf(scene, i)] : i)).filter(seen);
      const [all, open] = which === "older" ? [b.was, b.open?.was] : [b.now, b.open?.now];
      const looked = new Set(open);
      const items = whole(open ?? (b.shown === "both" ? all : NOTHING));
      const others = open && b.shown === "both" ? whole(all.filter((i) => !looked.has(i))) : NOTHING;
      return { which, scene, items, others, index: () => live.index, labelled: new Set([...items, ...others]) };
    });
  }

  /** How close the pointer has to be to something, in mm. */
  get tolerance(): number {
    return PICK_TOLERANCE_PX / (this.vp?.scale ?? Infinity);
  }

  /** Everything selectable at a screen point, best first. */
  at(x: number, y: number): number[] {
    if (!this.vp) return [];
    const [wx, wy] = screenToWorld(this.vp, x, y);
    return objectsAt(this.scene, this.index, wx, wy, this.tolerance, this.pickable, this.onActiveLayer);
  }

  /** Pads, vias and tracks that can be seen at a point of the board: those on the active layer first. */
  copperAt(x: number, y: number): number[] {
    const { scene: { kind }, live: { copper } } = this;
    const connects = (i: number) => (kind[i] === KIND.pad || kind[i] === KIND.via || kind[i] === KIND.track) && copper.on(i) !== 0 && this.drawn(i);
    const found = objectsAt(this.scene, this.index, x, y, this.tolerance, connects);
    return [...found.filter(this.onActiveLayer), ...found.filter((i) => !this.onActiveLayer(i))];
  }

  /** The middle of what can be seen, in board coordinates. */
  get centre(): { x: number; y: number } | null {
    if (!this.vp) return null;
    const [x, y] = screenToWorld(this.vp, this.size.width / 2, this.size.height / 2);
    return { x, y };
  }

  /** Board position of a point, on the grid when snapping is on. */
  snapped(x: number, y: number): [number, number] {
    const { snapToGrid, grid } = this.state;
    return snapToGrid ? [snap(x, grid), snap(y, grid)] : [x, y];
  }

  // ---------------------------------------------------------------- pointer

  pointerDown(p: PointerInput): void {
    if (p.touch) {
      this.touches.set(p.id, { x: p.x, y: p.y });
      if (this.touches.size === 2) {
        this.gesture = this.pinch();
        this.invalidate("overlay");
        return;
      }
    }
    if (p.button === 1 || (p.button === 0 && (this.state.tool === "pan" || this.spaceHeld))) this.gesture = { type: "pan", x: p.x, y: p.y };
    else if (p.button === 0 && this.vp && this.editor.carrying) {
      // A finger wasn't anywhere before it came down, so it takes hold of the parts from where it is.
      if (p.touch) this.editor.regrip(...screenToWorld(this.vp, p.x, p.y));
      this.gesture = { type: "carry" };
    } else if (p.button === 0) this.gesture = { type: "press", x: p.x, y: p.y, additive: p.additive, touch: p.touch };
  }

  pointerMove(p: PointerInput): void {
    if (!this.vp) return;
    if (this.touches.has(p.id)) this.touches.set(p.id, { x: p.x, y: p.y });
    const g = this.gesture;
    if (g?.type === "pinch") {
      const next = this.pinch();
      if (next.type !== "pinch") return;
      this.gesture = next;
      const zoomed = zoomAt(this.vp, g.distance ? next.distance / g.distance : 1, g.x, g.y, this.minScale);
      this.setViewport(panBy(zoomed, next.x - g.x, next.y - g.y));
      return;
    }
    if (g?.type === "press" && Math.hypot(p.x - g.x, p.y - g.y) >= CLICK_SLOP_PX) {
      // One finger pans (there is no other way to pan on touch). A mouse draws with the tools for that. With the
      // selection tool it moves what is selected, and drags out a selection box from anywhere else.
      const from = screenToWorld(this.vp, g.x, g.y);
      const under = g.touch || g.additive ? NOTHING : this.at(g.x, g.y);
      const handle = this.handleAt(g.x, g.y);
      if (g.touch) this.gesture = { type: "pan", x: g.x, y: g.y };
      else if (this.draws) {
        if (this.state.tool === "route" && !this.routing.route) this.routing.click(...from, p.free);
        this.drawing.press(...from, p.free);
        // It didn't begin on anything, and has said so.
        this.gesture = this.state.tool === "route" && !this.routing.route ? null : { type: "draw" };
      } else if (handle && !g.additive) {
        this.gesture = { type: "carry" };
        this.editor.pickUpHandle(handle, { x: from[0], y: from[1] });
      } else if (this.editor.grabs(under)) {
        this.gesture = { type: "carry" };
        this.editor.pickUp({ x: from[0], y: from[1] }, under);
      } else this.gesture = { type: "marquee", from, to: screenToWorld(this.vp, p.x, p.y), startX: g.x, endX: p.x, additive: g.additive };
    }
    if (this.gesture?.type === "pan") {
      const { x, y } = this.gesture;
      this.gesture = { type: "pan", x: p.x, y: p.y };
      this.setViewport(panBy(this.vp, p.x - x, p.y - y));
    } else if (this.gesture?.type === "marquee") {
      this.gesture = { ...this.gesture, to: screenToWorld(this.vp, p.x, p.y), endX: p.x };
    }
    const [x, y] = screenToWorld(this.vp, p.x, p.y);
    if (!p.touch || this.gesture?.type === "carry") this.editor.carryTo(x, y, p.free);
    if (!p.touch) {
      this.routing.aim(x, y, p.free);
      this.drawing.aim(x, y, p.free);
    }
    const under = this.gesture || p.touch || this.state.tool === "pan" || this.editor.carrying || this.drawing.tool ? NOTHING : this.draws ? this.copperAt(x, y) : this.at(p.x, p.y);
    this.overMovable = !this.draws && !this.gesture && (this.handleAt(p.x, p.y) !== null || this.editor.grabs(under));
    const { route } = this.routing;
    this.setCursor({ x, y, hover: (route ? route.target : under[0]) ?? null });
  }

  /** The tool draws, so clicks and drags aren't about what is there already. */
  private get draws(): boolean {
    return draws(this.state.tool);
  }

  /** The handle of the selected object that is at a screen point. */
  handleAt(x: number, y: number): Handle | null {
    return this.vp && !this.draws ? this.editor.handleAt(...screenToWorld(this.vp, x, y), HANDLE_REACH_PX / this.vp.scale) : null;
  }

  pointerUp(p: PointerInput): void {
    this.touches.delete(p.id);
    const g = this.gesture;
    this.gesture = null;
    if (g?.type === "press" && this.draws) this.draw(g.x, g.y, p.free);
    else if (g?.type === "press") this.click(g.x, g.y, g.additive);
    else if (g?.type === "draw") this.draw(p.x, p.y, p.free);
    else if (g?.type === "carry") this.editor.drop();
    else if (g?.type === "marquee") {
      const found = objectsIn(this.scene, this.index, boxOf(g.from, g.to), g.endX >= g.startX, this.pickable);
      this.select(g.additive ? [...new Set([...this.state.selection, ...found])] : found);
    } else if (g?.type === "pinch") {
      // Lifting one finger of a pinch: carry on panning with the other.
      const [rest] = this.touches.values();
      if (rest) this.gesture = { type: "pan", ...rest };
    }
    this.invalidate("overlay");
  }

  /**
   * Drop what was in progress: the browser took the pointer away (a system gesture), or the object menu opened
   * (a long press, or Ctrl+click on a Mac, which would otherwise end as a click under the menu).
   */
  pointerCancel(): void {
    this.touches.clear();
    this.gesture = null;
    this.editor.cancel();
    this.invalidate("overlay");
  }

  /**
   * Whether the object menu may open. While something is being carried a right click puts it back instead, and it ends
   * what is being drawn; a long press is a finger that is about to do something.
   */
  opensMenu(): boolean {
    if (!this.editor.carrying && !this.routing.route && !this.drawing.corners.length) return true;
    if (!this.gesture) {
      this.editor.cancel();
      this.finishDrawing();
    }
    return false;
  }

  pointerLeave(): void {
    if (this.gesture) return;
    this.overMovable = false;
    this.routing.leave();
    this.drawing.leave();
    this.setCursor(null);
  }

  private draw(x: number, y: number, free?: boolean): void {
    if (this.vp) (this.drawing.tool ? this.drawing : this.routing).click(...screenToWorld(this.vp, x, y), free);
  }

  holdSpace(held: boolean): void {
    this.spaceHeld = held;
  }

  private pinch(): Gesture {
    const [a, b] = [...this.touches.values()];
    if (!a || !b) return { type: "pan", x: a?.x ?? 0, y: a?.y ?? 0 };
    return { type: "pinch", distance: Math.hypot(a.x - b.x, a.y - b.y), x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  }

  private click(x: number, y: number, additive: boolean): void {
    const found = this.at(x, y);
    if (additive) {
      const hit = found[0];
      if (hit === undefined) return;
      const has = this.state.selection.includes(hit);
      this.select(has ? this.state.selection.filter((i) => i !== hit) : [...this.state.selection, hit]);
      this.lastPick = null;
      return;
    }
    const last = this.lastPick;
    const again =
      last && Math.hypot(x - last.x, y - last.y) < CLICK_SLOP_PX && last.found.length === found.length && last.found.every((v, k) => v === found[k]) && this.state.selection[0] === found[last.at];
    const at = again ? (last.at + 1) % Math.max(found.length, 1) : 0;
    this.lastPick = { x, y, found, at };
    this.select(found.length ? [found[at]!] : []);
  }

  // ---------------------------------------------------------------- selection

  select(items: readonly number[]): void {
    const selection = items.length ? items : NOTHING;
    const parents = new Set(selection.filter((i) => this.scene.kind[i] === KIND.component));
    const pads = [...parents].flatMap((i) => padsOf(this.scene, i)).filter(this.drawn);
    this.selectionPads = pads.length ? pads : NOTHING;
    this.set({ selection }, "selection");
  }

  /** Select from a list: shows what would be invisible, and moves the view to it unless `stay`. */
  reveal(items: readonly number[], stay = false): void {
    this.lookHere();
    this.uncover(this.scene, items);
    this.select(items);
    if (!stay) this.zoomTo(items);
  }

  /** Switches on the layers and kinds of objects that can't be seen. */
  private uncover(scene: Scene, items: readonly number[]): void {
    const seen = this.seenOn(scene);
    const hidden = items.filter((i) => !seen(i));
    if (!hidden.length) return;
    const on = this.visibleSets(scene);
    const visibleLayers = new Set(this.state.visibleLayers);
    const show = { ...this.state.show };
    for (const i of hidden) {
      const key = SWITCH[scene.kind[i]!];
      if (key) show[key] = true;
      if (on[scene.layers[i]!]) continue;
      const names = scene.layerSets[scene.layers[i]!]!;
      const name = names.find((n) => n.endsWith(".Cu")) ?? names[0];
      if (name) visibleLayers.add(name);
    }
    this.setVisibility({ visibleLayers, show });
  }

  /** Selects the two ends of a missing connection, and moves the view to it. */
  showMissing({ from, to }: Missing): void {
    const { width, height } = this.size;
    this.reveal(objectsOf(this.scene, [from.piece, to.piece]), true);
    if (width && height) this.setViewport(focusOn(boxOf([from.x, from.y], [to.x, to.y]), width, height, 0.5, this.fitScale * 40));
  }

  /** Moves the view to a place on the board. */
  goTo(x: number, y: number): void {
    this.goToArea({ minX: x, minY: y, maxX: x, maxY: y });
  }

  private goToArea({ minX, minY, maxX, maxY }: Bounds, fill = 0.5): void {
    const { width, height } = this.size;
    if (width && height) this.setViewport(focusOn(boxOf([minX - NEARBY_MM, minY - NEARBY_MM], [maxX + NEARBY_MM, maxY + NEARBY_MM]), width, height, fill, this.fitScale * 40));
  }

  /** Moves the view only if the area isn't all in it, or is too small there to make anything out. */
  bringIntoView(area: Bounds): void {
    if (!this.viewport) return;
    const [left, top] = screenToWorld(this.viewport, 0, 0);
    const [right, bottom] = screenToWorld(this.viewport, this.size.width, this.size.height);
    const inside = area.minX >= left && area.minY >= top && area.maxX <= right && area.maxY <= bottom;
    if (!inside || Math.max((area.maxX - area.minX) / (right - left), (area.maxY - area.minY) / (bottom - top)) < 0.2) this.goToArea(area, 0.8);
  }

  /** Marks a place where something was found. */
  setMark(mark: Region | null): void {
    this.set({ mark }, "selection");
  }

  /** Shows what a finding is about: its objects are selected, its net stands out, and the place is marked. */
  showFinding({ items, net, mark }: { items: readonly number[]; net: number | null; mark: Region | null }): void {
    this.setMark(mark);
    this.highlightNet(net, !mark && !items.length);
    this.reveal(items, mark !== null || !items.length);
    if (mark) this.goToArea({ minX: mark.bbox.min_x, minY: mark.bbox.min_y, maxX: mark.bbox.max_x, maxY: mark.bbox.max_y });
  }

  highlightNet(net: number | null, zoom = false): void {
    if (net !== null) this.lookHere();
    this.showNet(net);
    this.set({ net }, "base");
    if (zoom && net !== null) this.zoomTo(netObjects(this.scene, net));
  }

  selectNet(net: number): void {
    this.select(netObjects(this.scene, net).filter(this.pickable));
  }

  /** A track or via with everything that it leads to, up to the pads. */
  selectChain(from: number): void {
    const { scene, index, live: { copper } } = this;
    this.select(chainOf({ scene, index, copper }, from).filter(this.drawn));
  }

  /** Everything that can be picked. Pads are part of their component. */
  selectAll(): void {
    const everywhere = { minX: -Infinity, minY: -Infinity, maxX: Infinity, maxY: Infinity };
    this.select(objectsIn(this.scene, this.index, everywhere, true, this.pickable));
  }

  /** Net of a single selected object, if it has one. */
  selectedNet(): number | null {
    const [i, more] = this.state.selection;
    return i !== undefined && more === undefined && this.scene.net[i]! >= 0 ? this.scene.net[i]! : null;
  }

  /** Escape: puts back what is being carried or ends what is being drawn, then the gesture, a proposal or another board, the tool that draws, the selection, the net highlight and the Pan tool. */
  escape(): void {
    if (this.beside && !this.gesture) this.beside.leave();
    else if (this.editor.preview && !this.gesture) this.editor.leave();
    else if (this.editor.carrying) {
      this.gesture = null;
      this.editor.cancel();
    } else if (this.routing.route || this.drawing.corners.length) {
      this.gesture = null;
      this.finishDrawing();
    } else if (this.gesture) {
      this.gesture = null;
      this.invalidate("overlay");
    } else if (this.draws) this.setTool("select");
    else if (this.state.selection.length || this.state.mark) {
      this.setMark(null);
      this.select([]);
    }
    else if (this.state.net !== null) this.highlightNet(null);
    else if (this.state.tool !== "select") this.setTool("select");
  }

  /** What the mouse pointer looks like over the canvas. */
  get mouse(): "grab" | "move" | "crosshair" {
    if (this.state.carrying !== null || this.overMovable) return "move";
    return this.state.tool === "pan" ? "grab" : "crosshair";
  }

  setTool(tool: Tool): void {
    if (!this.state.editable && draws(tool)) return;
    if (tool === "via" && this.live.stack.length < 2) return this.editor.notify("This board has a single copper layer, so a via would lead nowhere.");
    if (draws(tool)) this.editor.cancel();
    if (tool !== "route" && tool !== "pan") this.routing.stop();
    if (tool !== this.state.tool) this.drawing.stop();
    this.set({ tool }, "overlay");
    this.invalidate("selection"); // with or without its handles
    if (!this.drawing.tool) return this.drawing.leave();
    if (tool === "zone" && this.state.net === null) this.highlightNet(this.selectedNet());
    if ((tool === "zone" || tool === "keepout") && !this.state.show.zones) this.setShow("zones", true);
    this.showLayer(this.drawing.layer);
    if (this.cursor) this.drawing.aim(this.cursor.x, this.cursor.y);
  }

  /** What new drawings and texts look like. */
  setPen(pen: Partial<Pen>): void {
    this.set({ pen: { ...this.state.pen, ...pen } }, "overlay");
  }

  /** Sizes for new tracks and vias. Null: what the net's class says. */
  setSizes(sizes: Partial<Pick<StudioState, "trackWidth" | "viaSize">>): void {
    this.set(sizes, "overlay");
    this.routing.restyle();
  }

  setFilter(kind: KindName, on: boolean): void {
    this.set({ filter: { ...this.state.filter, [kind]: on } }, null);
  }

  // ---------------------------------------------------------------- layers

  private presetLayers(preset: LayerPreset): Set<string> {
    const shared: LayerKind[] = ["edge"];
    const usual: LayerKind[] = ["copper", "silkscreen", "edge"];
    const keep = (l: LiveBoard["model"]["layers"][number]) => {
      switch (preset) {
        case "all":
          return true;
        case "front":
          return shared.includes(l.kind) || (l.side === "top" && usual.includes(l.kind));
        case "back":
          return shared.includes(l.kind) || (l.side === "bottom" && usual.includes(l.kind));
        case "copper":
          return l.kind === "copper" || shared.includes(l.kind);
        default:
          return l.visibleByDefault;
      }
    };
    return new Set(this.live.model.layers.filter(keep).map((l) => l.name));
  }

  toggleLayer(name: string): void {
    const next = new Set(this.state.visibleLayers);
    if (!next.delete(name)) next.add(name);
    this.setVisibility({ visibleLayers: next });
  }

  applyPreset(preset: LayerPreset): void {
    this.setVisibility({ visibleLayers: this.presetLayers(preset) });
    if (preset === "front") this.activateSide("top");
    if (preset === "back") this.activateSide("bottom");
  }

  /** The layer drawn on top and preferred when picking. A track that is being drawn goes on there. */
  setActiveLayer(name: string): void {
    if (!this.routing.setLayer(name)) this.showLayer(name);
  }

  /** Brings a layer to the top, and shows it if it was off. */
  private showLayer(name: string): void {
    if (!this.state.visibleLayers.has(name)) this.setVisibility({ visibleLayers: new Set([...this.state.visibleLayers, name]) });
    this.set({ activeLayer: name }, "base");
  }

  activateSide(side: "top" | "bottom"): void {
    const layer = this.live.model.layers.find((l) => l.kind === "copper" && l.side === side);
    if (layer) this.setActiveLayer(layer.name);
  }

  /** Next copper layer, front to back. */
  cycleCopper(): void {
    const copper = this.live.model.layers.filter((l) => l.kind === "copper").reverse();
    if (!copper.length) return;
    const at = copper.findIndex((l) => l.name === this.state.activeLayer);
    this.setActiveLayer(copper[(at + 1) % copper.length]!.name);
  }

  setShow(key: keyof ObjectToggles, on: boolean): void {
    this.setVisibility({ show: { ...this.state.show, [key]: on } });
  }

  // ---------------------------------------------------------------- preferences

  setPrefs(p: Partial<StudioPrefs>): void {
    // The others only change what is written next to the pointer, or what is done next.
    this.set(p, Object.keys(p).some((k) => ["grid", "gridVisible", "labels", "dimInactive", "missing"].includes(k)) ? "base" : "overlay");
    const { units, grid, gridVisible, snapToGrid, labels, dimInactive, follow, missing, corners, keepClear } = this.state;
    this.onPrefs({ units, grid, gridVisible, snapToGrid, labels, dimInactive, follow, missing, corners, keepClear });
    if (p.corners !== undefined) this.routing.restyle();
  }

  stepGrid(direction: 1 | -1): void {
    const at = GRID_SIZES.findIndex((g) => g >= this.state.grid);
    const next = GRID_SIZES[Math.min(Math.max(at + direction, 0), GRID_SIZES.length - 1)];
    if (next !== undefined) this.setPrefs({ grid: next });
  }
}

const draws = (tool: Tool): boolean => tool !== "select" && tool !== "pan";

function boxOf(a: readonly [number, number], b: readonly [number, number]): Bounds {
  return { minX: Math.min(a[0], b[0]), minY: Math.min(a[1], b[1]), maxX: Math.max(a[0], b[0]), maxY: Math.max(a[1], b[1]) };
}
