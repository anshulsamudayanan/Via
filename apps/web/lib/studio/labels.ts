/**
 * Reference designators, pad numbers and pad nets, drawn at a readable size once there is room.
 * These are labels made by Studio from the parsed data. The board's own silkscreen text isn't parsed.
 */

import { type Theme, VIEWER_COLORS } from "@/lib/pcb/palette";
import { screenToWorld, type Viewport, worldToScreen } from "@/lib/pcb/viewport";

import { KIND, type Scene } from "./scene";
import type { SpatialIndex } from "./spatial-index";

const MIN_COMPONENT_PX = 22;
const MIN_TEXT_PX = 8;
const MIN_PAD_PX = 20;
const MIN_NET_PX = 44;
const MAX_LABELS = 1500;

interface LabelOptions {
  scene: Scene;
  index: SpatialIndex;
  viewport: Viewport;
  width: number;
  height: number;
  dpr: number;
  theme: Theme;
  visible: (i: number) => boolean;
}

/** Text at screen positions, outlined in the background colour so it reads over copper, holes and silkscreen alike. */
export function drawText(ctx: CanvasRenderingContext2D, { dpr, theme }: { dpr: number; theme: Theme }, draw: (text: (value: string, x: number, y: number, px: number) => void) => void): void {
  const colors = VIEWER_COLORS[theme];
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.globalAlpha = 1;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.lineJoin = "round";
  ctx.strokeStyle = colors.background;
  ctx.fillStyle = colors.label;
  ctx.lineWidth = 3;
  draw((value, x, y, px) => {
    ctx.font = `500 ${px}px "IBM Plex Mono", ui-monospace, monospace`;
    ctx.strokeText(value, x, y);
    ctx.fillText(value, x, y);
  });
}

export function drawLabels(ctx: CanvasRenderingContext2D, o: LabelOptions): void {
  const { scene: s, viewport: vp } = o;
  const [minX, minY] = screenToWorld(vp, 0, 0);
  const [maxX, maxY] = screenToWorld(vp, o.width, o.height);
  const minPx = Math.min(MIN_COMPONENT_PX, MIN_PAD_PX);
  const items: { i: number; size: number; short: number }[] = [];
  o.index.each({ minX, minY, maxX, maxY }, (i) => {
    const kind = s.kind[i];
    if ((kind !== KIND.component && kind !== KIND.pad) || !o.visible(i)) return;
    const w = (s.bounds[4 * i + 2]! - s.bounds[4 * i]!) * vp.scale;
    const h = (s.bounds[4 * i + 3]! - s.bounds[4 * i + 1]!) * vp.scale;
    const size = kind === KIND.component ? Math.max(w, h) : Math.min(w, h);
    if (size >= minPx) items.push({ i, size, short: Math.min(w, h) });
  });
  // Too many to read: keep the largest rather than an arbitrary subset.
  if (items.length > MAX_LABELS) items.sort((a, b) => b.size - a.size).length = MAX_LABELS;

  drawText(ctx, o, (text) => {
    for (const { i, size, short } of items) {
      const [x, y] = worldToScreen(vp, (s.bounds[4 * i]! + s.bounds[4 * i + 2]!) / 2, (s.bounds[4 * i + 1]! + s.bounds[4 * i + 3]!) / 2);
      if (s.kind[i] === KIND.component) {
        // Sized to fit the part, so neighbours' references don't run into each other.
        const px = Math.round(Math.min(Math.max(size * 0.18, 9), 16, short * 0.8));
        if (size >= MIN_COMPONENT_PX && px >= MIN_TEXT_PX && s.labels[i]) text(s.labels[i]!, x, y, px);
        continue;
      }
      if (size < MIN_PAD_PX) continue;
      const number = s.labels[i]!.slice(s.labels[i]!.lastIndexOf(".") + 1);
      const net = s.net[i]! >= 0 && size >= MIN_NET_PX ? s.nets[s.net[i]!]!.name : "";
      const px = Math.round(Math.min(Math.max(size * 0.3, 9), 18));
      if (number) text(number, x, net ? y - px * 0.55 : y, px);
      if (net) {
        // Shrink to the pad's width; skip it when it would be unreadable.
        const fit = Math.floor(Math.min(px, (0.92 * size) / (0.6 * net.length)));
        if (fit >= 7) text(net, x, y + px * 0.65, fit);
      }
    }
  });
}
