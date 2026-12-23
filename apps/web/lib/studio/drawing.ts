/**
 * The tools that draw zones, keep-out areas, lines and shapes, and texts: what the pointer and the keys do to a shape,
 * and how it gets on the board.
 *
 * Clicks place its corners: on the grid and at the angles that tracks turn at, or on a corner that is there already, so
 * that an outline closes. All that is drawn in one go is one step to undo.
 */

import type { LayerKind } from "@via/types";

import { uuid } from "@/lib/uuid";

import { type Corner, EDGE, type GraphicNow, graphicProblem, newGraphic, newText, newZone, type Ring, type Rules, type TextNow, zoneProblem } from "./board-objects";
import { round6 } from "./component-state";
import type { StudioController } from "./controller";
import type { LiveBoard, Own } from "./live-board";
import { added } from "./new-parts";
import { gripsOf, rectCorners } from "./reshape";
import { type Chosen, usual } from "./route";
import { exists, KIND } from "./scene";

export const DRAW_TOOLS = ["zone", "keepout", "line", "rect", "circle", "arc", "polygon", "text"] as const;
export type DrawTool = (typeof DRAW_TOOLS)[number];

/** How many clicks make one of these. The others go on until they are closed or stopped. */
const CLICKS: Partial<Record<DrawTool, number>> = { rect: 2, circle: 2, arc: 3, text: 1 };
/** What the history calls it. */
const NAMES: Record<DrawTool, string> = {
  zone: "Add a zone", keepout: "Add a keep-out area", line: "Draw a line", rect: "Draw a rectangle", circle: "Draw a circle", arc: "Draw an arc", polygon: "Draw a polygon", text: "Add a text",
};

/** What was chosen for new drawings and texts. Null: as on the rest of the layer. */
export interface Pen {
  width: number | null;
  filled: boolean;
  text: string;
  /** Height and width of a character. */
  size: number | null;
}
export const NEW_PEN: Pen = { width: null, filled: false, text: "", size: null };

type TextSize = Pick<TextNow, "width" | "height" | "thickness">;

/** What KiCad starts with on each kind of layer: the width of a line, the size of a character, and the pen it is written with. */
const STARTS: Partial<Record<LayerKind, readonly [number, number, number]>> = { silkscreen: [0.1, 1, 0.1], copper: [0.2, 1.5, 0.3], edge: [0.05, 1, 0.15], courtyard: [0.05, 1, 0.15] };
const OTHERS = [0.1, 1, 0.15] as const;
/** KiCad's own for a new zone and for a new keep-out area. KiCad 5 can't forbid pads. */
const ZONE_CLEARANCE = 0.5;
const forbids = (pads: boolean): Rules => ({ tracks: false, vias: false, pads: !pads, copper_pour: true, footprints: true });

const same = (a: Corner, b: Corner): boolean => a[0] === b[0] && a[1] === b[1];

export class Drawing {
  /** The corners that were placed. */
  corners: Ring = [];
  /** Where a click would put the next one. Null: the pointer isn't on the board. */
  next: Corner | null = null;
  private sizes: { of: string; line: Chosen<{ width: number }>; text: Chosen<TextSize> } | null = null;

  constructor(
    private readonly c: StudioController,
    private readonly live: LiveBoard,
  ) {}

  /** The tool, if it is one of these. */
  get tool(): DrawTool | null {
    const { tool } = this.c.state;
    return DRAW_TOOLS.find((t) => t === tool) ?? null;
  }

  // ---------------------------------------------------------------- what is drawn

  /** The layers that it can draw on. Zones here are copper; KiCad has no use for a text on the board outline. */
  get layers(): readonly string[] {
    const { tool, live } = this;
    if (tool === "zone" || tool === "keepout") return live.stack;
    return live.layers.map((l) => l.name).filter((l) => tool !== "text" || l !== EDGE);
  }

  /** The layer that it will be on: the active one if it can be there. */
  get layer(): string {
    const { layers, live, c: { state: { activeLayer } } } = this;
    if (activeLayer !== null && layers.includes(activeLayer)) return activeLayer;
    return live.layers.find((l) => l.kind === "silkscreen" && l.side === "top" && layers.includes(l.name))?.name ?? layers[0]!;
  }

  get line(): Chosen<{ width: number }> {
    return this.sized().line;
  }
  get textSize(): Chosen<TextSize> {
    return this.sized().text;
  }

  /** The sizes for the layer, looked up again when the board or a choice is another. */
  private sized(): NonNullable<Drawing["sizes"]> {
    const { live, live: { scene: s }, layer, c: { state: { version, pen } } } = this;
    const of = [version, layer, pen.width, pen.size].join();
    if (this.sizes?.of === of) return this.sizes;
    const widths: number[] = [];
    const texts: string[] = [];
    for (let i = 0; i < s.count; i++) {
      if (!exists(s, i)) continue;
      const g = s.kind[i] === KIND.graphic ? live.graphic(i) : null;
      const t = s.kind[i] === KIND.text ? live.text(i) : null;
      if (g?.layer === layer && g.width > 0) widths.push(g.width);
      if (t?.layer === layer && t.thickness) texts.push([t.width, t.height, t.thickness].join());
    }
    const [thin, high, stroke] = STARTS[live.kindOf(layer) ?? "user"] ?? OTHERS;
    const [width, text] = [usual(widths), usual(texts)?.split(",").map(Number)];
    const chosen = <T>(typed: T | null, most: T | null, start: T): Chosen<T> =>
      typed ? { ...typed, from: "as typed" } : most ? { ...most, from: "most used on this layer" } : { ...start, from: "KiCad's default" };
    // Not thinner than the project's rules allow, and not smaller unless somebody asks for that.
    const { min_text_height: low, min_text_thickness: slim } = this.c.board.info.constraints.rules ?? {};
    const square = (size: number): TextSize => ({ width: size, height: size, thickness: Math.max(round6((size * stroke) / high), Number(slim ?? 0)) });
    return (this.sizes = {
      of,
      line: chosen(pen.width === null ? null : { width: pen.width }, width === null ? null : { width }, { width: thin }),
      text: chosen(pen.size === null ? null : square(pen.size), text ? { width: text[0]!, height: text[1]!, thickness: text[2]! } : null, square(Math.max(high, Number(low ?? 0)))),
    });
  }

  /** What these corners make: nothing while there are too few of them. */
  private shapes(points: Ring): Own[] {
    const { tool, layer, live, live: { can, scene: { nets } }, c: { state: { pen, net } } } = this;
    const [a, b, m] = points;
    const draw = (shape: GraphicNow["shape"], points: Ring): Own => ({ kind: "graphic", now: newGraphic({ shape, points, width: this.line.width, layer, filled: pen.filled && shape !== "line" && shape !== "arc" }, can) });
    const lines = (points: Ring) => points.slice(1).map((p, k) => draw("line", [points[k]!, p]));
    if (!a) return [];
    switch (tool) {
      case "line":
        return lines(points);
      case "rect": {
        if (!b || can.fill) return b ? [draw("rect", [a, b])] : [];
        const ring = rectCorners([a, b]); // KiCad 5 has no rectangles
        return lines([...ring, ring[0]!]);
      }
      case "circle":
        return b ? [draw("circle", [a, b])] : [];
      case "arc":
        return b && m ? [draw("arc", [a, m, b])] : [];
      case "polygon":
        return m ? [draw("polygon", points)] : [];
      case "zone":
        return m ? [{ kind: "zone", now: newZone({ outline: points, layers: [layer], net: nets[net ?? -1]?.name ?? "", clearance: ZONE_CLEARANCE }) }] : [];
      case "keepout":
        return m ? [{ kind: "zone", now: newZone({ outline: points, layers: [layer], keepout: forbids(can.zones) }) }] : [];
      case "text": {
        const { width, height, thickness } = this.textSize;
        const mirrored = live.layers.find((l) => l.name === layer)?.side === "bottom"; // to be read from that side
        return pen.text.trim() ? [{ kind: "text", now: newText({ text: pen.text.trim(), x: a[0], y: a[1], layer, width, height, thickness, mirrored }) }] : [];
      }
      default:
        return [];
    }
  }

  /** What there would be after a click where the pointer is, and the edges that don't make anything yet. */
  get preview(): { own: Own[]; path: Ring; closes: boolean } {
    const { tool, corners, next } = this;
    const points = next && !(corners.length && same(corners.at(-1)!, next)) ? [...corners, next] : corners;
    const own = this.shapes(points);
    return { own, path: tool === "text" || own.length ? [] : points, closes: this.canClose && next !== null && same(corners[0]!, next) };
  }

  /** What is wrong with it so far, or null. */
  get problem(): string | null {
    const { corners, next } = this;
    if (this.tool === "text" || corners.length < 2) return null;
    return problemOf(this.shapes(next && !same(corners.at(-1)!, next) && !same(corners[0]!, next) ? [...corners, next] : corners));
  }

  /** How large what is being drawn is, in mm: the edge that leads to the pointer, or a rectangle or circle. */
  get measure(): { what: string; mm: readonly number[] } | null {
    const { tool, next } = this;
    const from = this.corners.at(-1);
    if (!from || !next) return null;
    const [dx, dy] = [Math.abs(next[0] - from[0]), Math.abs(next[1] - from[1])];
    if (tool === "rect") return { what: "Size", mm: [dx, dy] };
    return tool === "circle" ? { what: "Diameter", mm: [2 * Math.hypot(dx, dy)] } : { what: "Length", mm: [Math.hypot(dx, dy)] };
  }

  // ---------------------------------------------------------------- the pointer

  /** The pointer is at this position. `free`: neither on the grid nor on what is there. */
  aim(x: number, y: number, free = false): void {
    this.next = this.tool && (free ? [round6(x), round6(y)] : (this.cornerAt(x, y) ?? this.onGrid(x, y)));
  }

  /** The pointer isn't on the board any more. */
  leave(): void {
    this.next = null;
  }

  click(x: number, y: number, free = false): void {
    if (!this.tool || !this.c.state.editable) return;
    this.aim(x, y, free);
    const last = this.corners.at(-1);
    if (last && Math.hypot(last[0] - x, last[1] - y) <= this.c.tolerance) this.next = last; // the second one here
    this.fix();
  }

  /** A drag has begun here: the first corner is where the button went down, the next where it comes up. */
  press(x: number, y: number, free = false): void {
    if (!this.corners.length && this.tool !== "text") this.click(x, y, free);
  }

  /** On the grid, and from the last corner on at one of the angles that were chosen. */
  private onGrid(x: number, y: number): Corner {
    const { c, corners, tool } = this;
    const { corners: angle } = c.state;
    const last = corners.at(-1);
    const [gx, gy] = c.snapped(x, y);
    if (!last || !angle || CLICKS[tool!]) return [round6(gx), round6(gy)];
    const [ax, ay] = last;
    const step = (angle * Math.PI) / 180;
    const turn = Math.round(Math.atan2(y - ay, x - ax) / step) * step;
    const [ux, uy] = [Math.round(Math.cos(turn)), Math.round(Math.sin(turn))];
    if (!uy) return [round6(gx), ay];
    if (!ux) return [ax, round6(gy)];
    // Diagonal: as far one way as the other, up to a grid line.
    const [px] = c.snapped(ax + (ux * (Math.abs(x - ax) + Math.abs(y - ay))) / 2, 0);
    return [round6(px), round6(ay + uy * Math.abs(px - ax))];
  }

  private get canClose(): boolean {
    return this.corners.length > 2 && this.tool !== null && !CLICKS[this.tool];
  }

  /** The nearest corner that is there: the first one of this shape, or one of a zone or drawing that can be seen. */
  private cornerAt(x: number, y: number): Corner | null {
    const { c, corners, live: { index }, live } = this;
    let reach = 2 * c.tolerance;
    let found: Corner | null = null;
    const offer = (p: Corner) => {
      const d = Math.hypot(p[0] - x, p[1] - y);
      if (d > reach) return;
      reach = d;
      found = p;
    };
    if (this.canClose) offer(corners[0]!);
    index.each({ minX: x - reach, minY: y - reach, maxX: x + reach, maxY: y + reach }, (i) => {
      const own = c.drawn(i) ? live.ownAt(i) : null;
      if (!own || (own.kind === "graphic" && own.now.shape === "circle")) return;
      for (const { what, at } of gripsOf(own)) if (what === "corner") offer([at.x, at.y]);
    });
    return found;
  }

  // ---------------------------------------------------------------- its corners

  /** Keeps the corner where the pointer is. The shape is finished with its last corner, at its first one, or with the same one twice. */
  fix(): void {
    const { tool, corners, next, c } = this;
    if (!tool || !next) return;
    if (tool === "text" && !c.state.pen.text.trim()) return c.editor.notify("Type the text first, in the row above the board.");
    const last = corners.at(-1);
    if (last && same(last, next)) return CLICKS[tool] ? undefined : this.finish();
    const closed = this.canClose && same(corners[0]!, next);
    if (closed && tool !== "line") return this.finish();
    this.corners = [...corners, next];
    if (!closed && this.corners.length !== CLICKS[tool]) return c.drew();
    if (!this.commit()) this.corners = corners;
  }

  /** Puts the shape on the board as it was placed. */
  finish(): void {
    const { tool, corners, c } = this;
    if (!corners.length) return;
    if (this.shapes(corners).length) this.commit();
    else c.editor.notify(tool === "line" ? "A line needs two ends." : "It needs at least three corners.");
  }

  /** Puts what was placed on the board if it makes something, and ends. */
  stop(): void {
    if (this.corners.length && !(this.shapes(this.corners).length && this.commit())) this.cancel();
  }

  /** False when that isn't possible, and the shape is still being drawn. */
  private commit(): boolean {
    const { tool, corners, live, c } = this;
    const made = this.shapes(corners);
    const problem = problemOf(made);
    if (problem) {
      c.editor.refuse(problem);
      return false;
    }
    const edits = made.map((own) => added(uuid(), own, live.can));
    this.cancel();
    c.editor.commit(tool === "line" && made.length > 1 ? `Draw ${made.length} lines` : NAMES[tool!], edits, edits.map((e) => e.target.id));
    return true;
  }

  /** Forgets the shape. */
  cancel(): void {
    if (!this.corners.length) return;
    this.corners = [];
    this.c.drew();
  }

  /** Takes back the last corner. False when nothing is being drawn. */
  back(): boolean {
    if (!this.corners.length) return false;
    this.corners = this.corners.slice(0, -1);
    this.c.drew();
    return true;
  }

  /** Moves the next corner by whole grid steps, from the middle of the view at first. False when none of these tools is on. */
  nudge(dx: number, dy: number): boolean {
    const { c, tool } = this;
    const from = this.next ?? (c.centre && [c.centre.x, c.centre.y]);
    if (!tool || !from) return false;
    const { grid } = c.state;
    const [x, y] = this.next ? [from[0] + dx * grid, from[1] + dy * grid] : c.snapped(from[0], from[1]);
    this.next = [round6(x), round6(y)];
    c.pointAt(x, y);
    return true;
  }
}

function problemOf(made: readonly Own[]): string | null {
  for (const { kind, now } of made) {
    const problem = kind === "zone" ? zoneProblem(now) : kind === "graphic" ? graphicProblem(now) : null;
    if (problem) return problem;
  }
  return null;
}
