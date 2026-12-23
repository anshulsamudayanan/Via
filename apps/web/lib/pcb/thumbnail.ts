/**
 * A stylised SVG of a parsed board for cards: dark substrate, copper tinted toward the accent, pads in muted
 * gold, vias, silkscreen and zones. Built from the same render model as the viewer, so it shows the real
 * board and nothing else. Top and bottom are separate markup so a card can cross-fade between them.
 */

import { isEmpty } from "./geometry";
import { THUMBNAIL_COLORS as C } from "./palette";
import type { Circle, LayerPrims, RenderModel, StrokeGroup } from "./render-model";

/** Bump when the drawing changes: cached thumbnails carry this and are re-rendered when it differs. */
export const THUMBNAIL_VERSION = 3;

export interface BoardThumbnail {
  version: number;
  viewBox: string;
  aspect: number;
  top: string;
  bottom: string;
}

const r = (n: number) => Math.round(n * 100) / 100;
/** Hairlines would vanish at card size; keep every stroke at least this wide (mm). */
const MIN_STROKE_MM = 0.12;

function poly(flat: number[], close: boolean): string {
  if (flat.length < 4) return "";
  let d = `M${r(flat[0]!)} ${r(flat[1]!)}`;
  for (let i = 2; i < flat.length; i += 2) d += `L${r(flat[i]!)} ${r(flat[i + 1]!)}`;
  return close ? `${d}Z` : d;
}

function strokes(groups: StrokeGroup[], style: string): string {
  let out = "";
  for (const g of groups) {
    let d = "";
    for (let i = 0; i + 3 < g.segments.length; i += 4) {
      d += `M${r(g.segments[i]!)} ${r(g.segments[i + 1]!)}L${r(g.segments[i + 2]!)} ${r(g.segments[i + 3]!)}`;
    }
    for (const p of g.polylines) d += poly(p, false);
    if (d) out += `<path d="${d}" fill="none" stroke-width="${r(Math.max(g.width, MIN_STROKE_MM))}" style="${style}"/>`;
  }
  return out;
}

function circles(list: Circle[], style: string): string {
  let out = "";
  for (const c of list) {
    out += c.width > 0
      ? `<circle cx="${r(c.x)}" cy="${r(c.y)}" r="${r(c.r)}" fill="none" stroke-width="${r(Math.max(c.width, MIN_STROKE_MM))}" style="${style}"/>`
      : `<circle cx="${r(c.x)}" cy="${r(c.y)}" r="${r(c.r)}" style="${style}"/>`;
  }
  return out;
}

function polygons(list: number[][], style: string): string {
  const d = list.map((p) => poly(p, true)).join("");
  return d ? `<path d="${d}" fill-rule="evenodd" style="${style}"/>` : "";
}

function side(model: RenderModel, which: "top" | "bottom"): string {
  const copperColor = which === "top" ? C.copperTop : C.copperBottom;
  const layers = model.layers.filter((l) => l.side === which || l.kind === "edge");
  const byKind = (kind: LayerPrims["kind"]) => layers.filter((l) => l.kind === kind);
  let out = "";
  for (const l of byKind("copper")) {
    out += polygons([...l.zones.filled, ...l.zones.empty], `fill:${C.zone};opacity:.22`);
    out += strokes(l.tracks, `stroke:${copperColor};stroke-linecap:round;stroke-linejoin:round;opacity:.9`);
  }
  for (const l of byKind("copper")) {
    out += polygons(l.parts.padPolygons, `fill:${C.pad}`);
    out += circles(l.parts.padCircles, `fill:${C.pad}`);
  }
  out += circles(model.vias, `fill:${C.via}`);
  out += circles(model.holes.circles, `fill:${C.substrate}`);
  out += polygons(model.holes.polygons, `fill:${C.substrate}`);
  for (const d of byKind("silkscreen").flatMap((l) => [l.drawings, l.parts])) {
    out += strokes(d.strokes, `stroke:${C.silk};opacity:.55;stroke-linecap:round`);
    out += polygons(d.fills, `fill:${C.silk};opacity:.55`);
    out += circles(d.circles, `fill:${C.silk};stroke:${C.silk};opacity:.55`);
  }
  for (const d of byKind("edge").flatMap((l) => [l.drawings, l.parts])) {
    out += strokes(d.strokes, `stroke:${C.substrateEdge}`) + circles(d.circles, `stroke:${C.substrateEdge};fill:none`);
  }
  return out;
}

/** null when the model has no extent (an empty board): the caller shows its fallback. */
export function renderThumbnail(model: RenderModel): BoardThumbnail | null {
  if (isEmpty(model.bounds)) return null;
  const pad = Math.max(model.bounds.maxX - model.bounds.minX, model.bounds.maxY - model.bounds.minY) * 0.04 + 0.5;
  const x = model.bounds.minX - pad;
  const y = model.bounds.minY - pad;
  const w = model.bounds.maxX - model.bounds.minX + pad * 2;
  const h = model.bounds.maxY - model.bounds.minY + pad * 2;
  const mirror = (inner: string) => `<g transform="translate(${r(2 * x + w)} 0) scale(-1 1)">${inner}</g>`;
  return {
    version: THUMBNAIL_VERSION,
    viewBox: `${r(x)} ${r(y)} ${r(w)} ${r(h)}`,
    aspect: w / h,
    top: side(model, "top"),
    // The bottom is drawn mirrored, as if the board were flipped over.
    bottom: mirror(side(model, "bottom")),
  };
}
