/** Studio settings remembered in this browser: a convenience, never board data. */

import type { StudioPrefs } from "./controller";
import { GRID_SIZES } from "./grid";
import { CORNERS } from "./route";

export const BROWSE_TABS = ["project", "parts", "footprints", "nets"] as const;
export const ASIDE_TABS = ["properties", "assistant", "learn"] as const;
export const RESULT_TABS = ["messages", "checks", "optimize", "connectivity", "history", "versions"] as const;

export interface PanelPrefs {
  left: boolean;
  right: boolean;
  bottom: boolean;
  leftSize: number;
  rightSize: number;
  bottomSize: number;
  /** The open tab of the browser panel, of the one on the right, and of the bottom one. */
  browse: (typeof BROWSE_TABS)[number];
  aside: (typeof ASIDE_TABS)[number];
  results: (typeof RESULT_TABS)[number];
}

export const DEFAULT_PREFS: StudioPrefs = {
  units: "mm", grid: 0.5, gridVisible: true, snapToGrid: true, labels: true, dimInactive: false, follow: true, missing: true, corners: 45, keepClear: true,
};
export const DEFAULT_PANELS: PanelPrefs = { left: true, right: true, bottom: true, leftSize: 272, rightSize: 288, bottomSize: 176, browse: "parts", aside: "properties", results: "messages" };
export const PANEL_LIMITS = { leftSize: [200, 480], rightSize: [220, 520], bottomSize: [96, 480] } as const;

const PREFS_KEY = "via-studio-prefs";
const PANELS_KEY = "via-studio-panels";

function read(key: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(key) ?? "{}");
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function write(key: string, value: object): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage unavailable: the settings last for this page only.
  }
}

const bool = (v: unknown, fallback: boolean) => (typeof v === "boolean" ? v : fallback);

export function loadPrefs(): StudioPrefs {
  const p = read(PREFS_KEY);
  const d = DEFAULT_PREFS;
  return {
    units: p.units === "mil" ? "mil" : "mm",
    grid: GRID_SIZES.find((g) => g === p.grid) ?? d.grid,
    gridVisible: bool(p.gridVisible, d.gridVisible),
    snapToGrid: bool(p.snapToGrid, d.snapToGrid),
    labels: bool(p.labels, d.labels),
    dimInactive: bool(p.dimInactive, d.dimInactive),
    follow: bool(p.follow, d.follow),
    missing: bool(p.missing, d.missing),
    corners: CORNERS.find((c) => c === p.corners) ?? d.corners,
    keepClear: bool(p.keepClear, d.keepClear),
  };
}

export const savePrefs = (p: StudioPrefs) => write(PREFS_KEY, p);

export function clampPanel(key: keyof typeof PANEL_LIMITS, size: number): number {
  const [lo, hi] = PANEL_LIMITS[key];
  return Math.round(Math.min(Math.max(size, lo), hi));
}

export function loadPanels(narrow: boolean): PanelPrefs {
  const p = read(PANELS_KEY);
  const d = DEFAULT_PANELS;
  const size = (key: keyof typeof PANEL_LIMITS) => (typeof p[key] === "number" && Number.isFinite(p[key]) ? clampPanel(key, p[key]) : d[key]);
  return {
    // On a small screen the board comes first: panels start closed whatever was remembered.
    left: !narrow && bool(p.left, d.left),
    right: !narrow && bool(p.right, d.right),
    bottom: !narrow && bool(p.bottom, d.bottom),
    leftSize: size("leftSize"),
    rightSize: size("rightSize"),
    bottomSize: size("bottomSize"),
    browse: BROWSE_TABS.find((t) => t === p.browse) ?? d.browse,
    aside: ASIDE_TABS.find((t) => t === p.aside) ?? d.aside,
    results: RESULT_TABS.find((t) => t === p.results) ?? d.results,
  };
}

export const savePanels = (p: PanelPrefs) => write(PANELS_KEY, p);
