/** Labels and helpers for findings, optimization metrics and change sets (pure, unit-tested). */

import type { Finding, FindingSource, FindingVerification, Severity } from "@via/types";

import type { Highlight } from "./pcb/overlay";

export const SEVERITIES: Severity[] = ["critical", "high", "medium", "low", "info"];

/** Purple is reserved for interaction, so low and info share the neutral tone (the label tells them apart). */
export function severityTone(s: Severity): "danger" | "warning" | "neutral" {
  if (s === "critical" || s === "high") return "danger";
  if (s === "medium") return "warning";
  return "neutral";
}

/** Where a result came from. Deterministic, KiCad, simulated and AI results are never mixed up. */
export const SOURCE_LABEL: Record<FindingSource, string> = {
  via_deterministic: "VIA check",
  kicad_drc: "KiCad DRC",
  external_simulation: "Simulation",
  ai_suggestion: "AI suggestion",
};

export const VERIFICATION_LABEL: Record<FindingVerification, string> = {
  verified: "Verified",
  heuristic: "Heuristic",
  unverified: "Unverified",
};

/** What to show on the board for a finding: its region, the components and nets it names. */
export function findingHighlight(f: Pick<Finding, "region" | "components" | "nets" | "severity">, focus = true): Highlight {
  return {
    references: f.components,
    nets: f.nets.slice(0, 8),
    regions: f.region ? [{ bbox: f.region.bbox, severity: f.severity, points: f.region.points }] : [],
    focus,
  };
}

export const METRIC_LABEL: Record<string, { label: string; unit: string }> = {
  board_area_mm2: { label: "Board area", unit: "mm²" },
  ratsnest_mm: { label: "Ratsnest length", unit: "mm" },
  routed_length_mm: { label: "Routed length", unit: "mm" },
  cost_index: { label: "Relative cost index", unit: "" },
  copper_layers_used: { label: "Copper layers", unit: "" },
  current_capacity_issues: { label: "Current-capacity issues", unit: "" },
  manufacturing_issues: { label: "Manufacturing issues", unit: "" },
};

export function metricLabel(key: string): string {
  return METRIC_LABEL[key]?.label ?? key.replace(/_/g, " ");
}

function trim(n: number): string {
  return String(Number(n.toFixed(Math.abs(n) >= 100 ? 1 : 3)));
}

/** Coordinates and settings, where a hundredth of a millimetre matters even at 150 mm. */
const exact = (n: number) => String(Number(n.toFixed(4)));

/** "−12.5 mm²" / "+3" / "–" (all metrics are minimized, so negative is better). */
export function formatDelta(key: string, delta: number | null | undefined): string {
  if (delta === null || delta === undefined) return "–";
  if (delta === 0) return "0";
  const unit = METRIC_LABEL[key]?.unit;
  return `${delta > 0 ? "+" : "−"}${trim(Math.abs(delta))}${unit ? ` ${unit}` : ""}`;
}

export function formatMetric(key: string, value: number | null | undefined): string {
  if (value === null || value === undefined) return "–";
  const unit = METRIC_LABEL[key]?.unit;
  return `${trim(value)}${unit ? ` ${unit}` : ""}`;
}

export const CHANGE_KIND_LABEL: Record<string, string> = {
  move_component: "Move component",
  rotate_component: "Rotate component",
  edit_component: "Edit component",
  add_component: "Add component",
  remove_component: "Remove component",
  edit_track: "Edit track",
  add_track: "Add track",
  remove_track: "Remove track",
  set_track_width: "Track width",
  set_track_ends: "Track ends",
  edit_via: "Edit via",
  add_via: "Add via",
  remove_via: "Remove via",
  move_via: "Move via",
  set_via_size: "Via size",
  edit_zone: "Edit zone",
  add_zone: "Add zone",
  remove_zone: "Remove zone",
  fill_zones: "Fill zones",
  edit_graphic: "Edit drawing",
  add_graphic: "Add drawing",
  remove_graphic: "Remove drawing",
  edit_text: "Edit text",
  add_text: "Add text",
  remove_text: "Remove text",
  edit_layer: "Edit layer",
  set_outline_rect: "Board outline",
  set_copper_layer_count: "Copper layer count",
};

/** Each value that differs, e.g. "x 5 → 9", "MPN none → RC0603", "start (5, 5) → (6, 5)", "outline 4 → 5 corners". */
function differences(before: Record<string, unknown>, after: Record<string, unknown>, prefix = ""): string[] {
  const show = (v: unknown): string => {
    if (v === null || v === undefined || v === "") return "none";
    if (typeof v === "boolean") return v ? "yes" : "no";
    return typeof v === "number" ? exact(v) : String(v);
  };
  return Object.entries(after).flatMap(([k, v]) => {
    const was = before[k];
    if (Array.isArray(v)) {
      const old = Array.isArray(was) ? was : [];
      if (v.every((n) => typeof n === "string") && v.length) return [`${k} ${old.join(", ") || "none"} → ${v.join(", ")}`];
      const count = old.length === v.length ? "moved" : `${old.length} → ${v.length}`;
      return [k === "holes" ? `cut-outs ${count}` : `${k} ${count}${count === "moved" ? "" : " corners"}`];
    }
    if (v && typeof v === "object") {
      const [to, from] = [v as Record<string, unknown>, (was ?? {}) as Record<string, unknown>];
      if ("x" in to && "y" in to) return [`${k} (${show(from.x)}, ${show(from.y)}) → (${show(to.x)}, ${show(to.y)})`];
      const differing = Object.fromEntries(Object.entries(to).filter(([name, value]) => from[name] !== value));
      return differences(from, differing, k === "pad_nets" ? "pad " : "");
    }
    // Pads are addressed by their place in the footprint, which people count from 1.
    const name = prefix ? `${prefix}${Number(k) + 1}` : k.replaceAll("_", " ");
    return [`${name} ${show(was)} → ${show(v)}`];
  });
}

/** A zone, drawing or text in a few words, e.g. "GND zone on F.Cu, 4 corners" or "“Rev A” on F.SilkS". */
function whatIsThere(state: Record<string, unknown>): string {
  if (typeof state.text === "string") return `“${state.text.replaceAll("\n", " / ")}” on ${String(state.layer)}`;
  if (state.shape) return `${String(state.shape)} on ${String(state.layer)}`;
  const layers = Array.isArray(state.layers) ? state.layers.join(", ") : "?";
  const what = state.keepout ? "keep-out area" : `${state.net ? String(state.net) : "netless"} zone`;
  return `${what} on ${layers}, ${Array.isArray(state.outline) ? state.outline.length : "?"} corners`;
}

type XY = { x?: unknown; y?: unknown } | undefined;

/** A compact "before → after" for a change, e.g. "0.1 → 0.25 mm" or "(15, 5) → (18, 5)". */
export function describeChange(kind: string, before: Record<string, unknown>, after: Record<string, unknown>): string {
  const n = (v: unknown) => (typeof v === "number" ? exact(v) : "?");
  const at = (p: unknown) => `(${n((p as XY)?.x)}, ${n((p as XY)?.y)})`;
  const net = (v: Record<string, unknown>) => (v.net ? `, ${String(v.net)}` : "");
  switch (kind) {
    case "move_component":
    case "move_via":
      return `${at(before)} → ${at(after)} mm`;
    case "rotate_component":
      return `${n(before.rotation)}° → ${n(after.rotation)}°`;
    case "set_track_width":
      return `${n(before.width)} → ${n(after.width)} mm`;
    case "set_via_size":
      return `⌀${n(before.diameter)}/${n(before.drill)} → ⌀${n(after.diameter)}/${n(after.drill)} mm`;
    case "set_outline_rect":
      return `${n(Number(after.max_x) - Number(after.min_x))} × ${n(Number(after.max_y) - Number(after.min_y))} mm`;
    case "remove_component":
    case "remove_via":
      return `was at ${at(before)} mm${net(before)}`;
    case "remove_track":
      return `was ${at(before.start)} to ${at(before.end)} mm on ${String(before.layer)}${net(before)}`;
    case "add_component":
      return `at ${at(after)} mm, ${after.side === "bottom" ? "back" : "front"}`;
    case "add_via":
      return `at ${at(after)}, ⌀${n(after.diameter)}/${n(after.drill)} mm${net(after)}`;
    case "add_track":
      return `${at(after.start)} to ${at(after.end)}, ${n(after.width)} mm wide on ${String(after.layer)}${net(after)}`;
    case "add_zone":
    case "add_graphic":
    case "add_text":
      return whatIsThere(after);
    case "remove_zone":
    case "remove_graphic":
    case "remove_text":
      return `was ${whatIsThere(before)}`;
    case "fill_zones":
      return `${n(before.zones)} ${before.zones === 1 ? "zone" : "zones"}`;
    case "set_copper_layer_count":
      return `${n(before.count)} → ${n(after.count)}`;
    case "edit_component":
    case "edit_track":
    case "edit_via":
    case "edit_zone":
    case "edit_graphic":
    case "edit_text":
    case "edit_layer":
    case "set_track_ends":
      return differences(before, after).join(" · ");
    default:
      return JSON.stringify(after);
  }
}
