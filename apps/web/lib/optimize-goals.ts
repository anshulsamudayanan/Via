/** What the optimizer is asked for: the form's fields, and the request they make (pure, unit-tested). */

import type { Objective, OptimizationGoals } from "@via/types";

export const OBJECTIVES: { id: Objective; label: string; hint: string }[] = [
  { id: "area", label: "Board area", hint: "Shrink the outline to fit the parts" },
  { id: "manufacturability", label: "Manufacturability", hint: "Fix widths and vias below the profile" },
  { id: "placement", label: "Placement", hint: "Shorten the ratsnest by moving unlocked parts" },
  { id: "routing", label: "Routing length", hint: "Shorter routed copper" },
  { id: "thermal", label: "Current capacity", hint: "Widen tracks for the currents you enter" },
  { id: "cost", label: "Relative cost", hint: "Illustrative index from area, layers and class" },
  { id: "layers", label: "Layer count", hint: "Take away copper layers that are empty" },
];
export const OBJECTIVE_LABEL = Object.fromEntries(OBJECTIVES.map((o) => [o.id, o.label])) as Record<Objective, string>;

export interface Requirement {
  kind: string;
  description: string;
  hard: boolean;
}

export interface ConstraintsInput {
  edge_margin_mm: string;
  component_gap_mm: string;
  fixed_components: string;
  max_board_width_mm: string;
  max_board_height_mm: string;
  outline_fixed: boolean;
  keep_locked_fixed: boolean;
  keep_connectors_fixed: boolean;
  allow_rotation: boolean;
  requirements: Requirement[];
}

export const DEFAULT_CONSTRAINTS: ConstraintsInput = {
  edge_margin_mm: "1",
  component_gap_mm: "0.25",
  fixed_components: "",
  max_board_width_mm: "",
  max_board_height_mm: "",
  outline_fixed: false,
  keep_locked_fixed: true,
  keep_connectors_fixed: true,
  allow_rotation: true,
  requirements: [],
};

export interface CurrentsInput {
  /** One net per line, with its current in amps. */
  nets: string;
  temperature_rise_c: string;
  copper_thickness_mm: string;
}

/** The form. */
export interface GoalsInput {
  objectives: ReadonlySet<Objective>;
  constraints: ConstraintsInput;
  weights: Partial<Record<Objective, string>>;
  currents: CurrentsInput;
}

export const NEW_GOALS: GoalsInput = {
  objectives: new Set<Objective>(["area", "manufacturability"]),
  constraints: DEFAULT_CONSTRAINTS,
  weights: {},
  currents: { nets: "", temperature_rise_c: "10", copper_thickness_mm: "" },
};

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

function num(label: string, text: string, min: number, max: number, optional = false): Parsed<number | undefined> {
  if (!text.trim()) return optional ? { ok: true, value: undefined } : { ok: false, error: `${label} is required.` };
  const n = Number(text);
  if (!Number.isFinite(n) || n < min || n > max) return { ok: false, error: `${label} must be between ${min} and ${max}.` };
  return { ok: true, value: n };
}

/** The API's constraints body from the form, or the first problem to show. */
export function constraintsBody(c: ConstraintsInput): Parsed<Record<string, unknown>> {
  const margin = num("Edge margin", c.edge_margin_mm, 0, 50);
  const gap = num("Component gap", c.component_gap_mm, 0, 20);
  const width = num("Maximum width", c.max_board_width_mm, 0.001, 100000, true);
  const height = num("Maximum height", c.max_board_height_mm, 0.001, 100000, true);
  for (const r of [margin, gap, width, height]) if (!r.ok) return r;
  const body: Record<string, unknown> = {
    edge_margin_mm: margin.ok ? margin.value : 1,
    component_gap_mm: gap.ok ? gap.value : 0.25,
    fixed_components: c.fixed_components.split(/[\s,]+/).filter(Boolean),
    outline_fixed: c.outline_fixed,
    keep_locked_fixed: c.keep_locked_fixed,
    keep_connectors_fixed: c.keep_connectors_fixed,
    allow_rotation: c.allow_rotation,
    requirements: c.requirements.filter((r) => r.kind.trim()).map((r) => ({ kind: r.kind.trim(), description: r.description.trim(), hard: r.hard })),
  };
  if (width.ok && width.value !== undefined) body.max_board_width_mm = width.value;
  if (height.ok && height.value !== undefined) body.max_board_height_mm = height.value;
  return { ok: true, value: body };
}

/** Weights for the objectives that have one; none when every box is empty. */
export function weightsBody(weights: Partial<Record<Objective, string>>, objectives: ReadonlySet<Objective>): Parsed<Partial<Record<Objective, number>> | undefined> {
  const out: Partial<Record<Objective, number>> = {};
  for (const o of objectives) {
    const text = weights[o]?.trim();
    if (!text) continue;
    const n = Number(text);
    if (!Number.isFinite(n) || n < 0 || n > 1000) return { ok: false, error: "Weights must be between 0 and 1000." };
    out[o] = n;
  }
  return { ok: true, value: Object.keys(out).length ? out : undefined };
}

/** The current per net that tracks are widened for. `known`: the names of the board's nets, where they are at hand. */
export function currentsBody(c: CurrentsInput, known?: ReadonlySet<string>): Parsed<Record<string, unknown>> {
  const nets: Record<string, number> = {};
  for (const line of c.nets.split("\n").map((l) => l.trim()).filter(Boolean)) {
    const [, net, amps] = /^(.+?)[\s:=]+([\d.]+)\s*A?$/i.exec(line) ?? [];
    if (!net || !(Number(amps) > 0 && Number(amps) <= 1000)) return { ok: false, error: `“${line}” isn't a net with its current in amps, like VCC 1.5.` };
    if (known && !known.has(net)) return { ok: false, error: `This board has no net called ${net}.` };
    nets[net] = Number(amps);
  }
  if (!Object.keys(nets).length) return { ok: false, error: "Current capacity needs at least one net with its current." };
  const rise = num("Temperature rise", c.temperature_rise_c, 0.1, 100);
  const thickness = num("Copper thickness", c.copper_thickness_mm, 0.001, 0.5, true);
  for (const r of [rise, thickness]) if (!r.ok) return r;
  return { ok: true, value: { nets, temperature_rise_c: rise.ok ? rise.value : 10, ...(thickness.ok && thickness.value !== undefined ? { copper_thickness_mm: thickness.value } : {}) } };
}

/** The request that the form makes, or the first problem to show. */
export function goalsBody({ objectives, constraints, weights, currents }: GoalsInput, knownNets?: ReadonlySet<string>): Parsed<OptimizationGoals> {
  if (!objectives.size) return { ok: false, error: "Choose at least one objective." };
  const c = constraintsBody(constraints);
  if (!c.ok) return c;
  const w = weightsBody(weights, objectives);
  if (!w.ok) return w;
  const power = objectives.has("thermal") ? currentsBody(currents, knownNets) : null;
  if (power && !power.ok) return power;
  return { ok: true, value: { objectives: [...objectives], constraints: c.value, weights: w.value, ...(power ? { options: { power: power.value } } : {}) } };
}

export function buildQuantityBody(text: string): Parsed<number | undefined> {
  return num("Build quantity", text, 1, 1_000_000, true);
}
