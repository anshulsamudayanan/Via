/** Units, grid sizes and snapping. Board data is always millimetres; units only change what is shown. */

export type Units = "mm" | "mil";
export const MM_PER_MIL = 0.0254;

/** Grid sizes in mm: metric steps, and the common 5 to 100 mil steps. */
export const GRID_SIZES = [0.01, 0.05, 0.1, 0.127, 0.25, 0.254, 0.5, 0.635, 1, 1.27, 2.54, 5] as const;

/** Nearest grid point. The grid starts at the board origin (0, 0), as in KiCad. */
export function snap(v: number, grid: number): number {
  const n = Math.round(v / grid) * grid;
  // 6 decimals is the file format's resolution; this removes float noise such as 0.30000000000000004.
  return Math.round(n * 1e6) / 1e6 + 0;
}

export function formatLength(mm: number, units: Units, digits?: number): string {
  return units === "mm" ? `${mm.toFixed(digits ?? 3)}` : `${(mm / MM_PER_MIL).toFixed(digits ?? 1)}`;
}

/** Square millimetres, or square inches beside mils. */
export const formatArea = (mm2: number, units: Units): string => (units === "mm" ? `${mm2.toFixed(mm2 < 10 ? 2 : 1)} mm²` : `${(mm2 / 25.4 ** 2).toFixed(3)} in²`);

/** A length to edit: as exact as the file, without padding. */
export function exactLength(mm: number, units: Units): string {
  return String(Number(units === "mm" ? mm.toFixed(6) : (mm / MM_PER_MIL).toFixed(4)));
}

const NUMBER = String.raw`([+-]?(?:\d+(?:[.,]\d*)?|[.,]\d+))`;
const LENGTH = new RegExp(String.raw`^\s*${NUMBER}\s*(mm|mils?|in|inch|")?\s*$`, "i");
const ANGLE = new RegExp(String.raw`^\s*${NUMBER}\s*(?:°|deg)?\s*$`, "i");
const number = (text: string) => Number(text.replace(",", "."));

/** A length as people type it, in mm: "12.5", "12,5 mm", "100mil", "0.1in". Without a unit it is in `units`. */
export function parseLength(text: string, units: Units): number | null {
  const m = LENGTH.exec(text);
  if (!m) return null;
  const unit = (m[2] ?? units).toLowerCase();
  return Math.round(number(m[1]!) * (unit === "mm" ? 1 : unit.startsWith("mil") ? MM_PER_MIL : 25.4) * 1e6) / 1e6 + 0;
}

/** An angle in degrees. */
export function parseAngle(text: string): number | null {
  const m = ANGLE.exec(text);
  return m ? number(m[1]!) : null;
}

export function gridLabel(mm: number, units: Units): string {
  const v = units === "mm" ? mm : mm / MM_PER_MIL;
  return `${Number(v.toFixed(units === "mm" ? 3 : 2))} ${units}`;
}

/** The step to draw: the grid itself, or a 2/5/10 multiple once lines would be closer than `minPx`. */
export function visibleStep(grid: number, scale: number, minPx = 9): number {
  let step = grid;
  const factors = [2, 2.5, 2]; // 1, 2, 5, 10, 20, 50 ...
  for (let k = 0; step * scale < minPx && k < 60; k++) step *= factors[k % 3]!;
  return step;
}
