import type { DraftProposals, Proposal, ProposedChange } from "@via/types";

/** A part that goes somewhere else. */
export const moving = (id: string, label: string, before: { x: number; y: number }, after: { x: number; y: number }): ProposedChange => ({
  kind: "move_component", target: { kind: "component", id, label }, before, after, reason: "Move towards the parts it connects to.", blocked: null,
  edits: [{ kind: "edit_component", target: { kind: "component", id, label }, after }],
});

export const proposal = (changes: ProposedChange[], overrides: Partial<Proposal> = {}): Proposal => ({
  key: "placement_ratsnest", algorithm: "ratsnest_placement", algorithm_version: "1.0.0", objectives: ["placement"], title: "Move parts closer to what they connect to", summary: "Parts moved.",
  metrics_before: { ratsnest_mm: 62.3, board_area_mm2: 1500 }, metrics_after: { ratsnest_mm: 50, board_area_mm2: 1500 }, expected_benefits: [], trade_offs: [], pareto: true,
  validation: { status: "requires_rerouting", checks_run: [], new_problems: [], resolved_problems: 0, constraint_violations: [], notes: [], constraints: [] },
  warnings: [], limitations: [], execution: {}, score: null, candidate_hash: `hash-${overrides.key ?? "placement_ratsnest"}`, changes, details: {}, ...overrides,
});

export const proposed = (candidates: Proposal[], notes: string[] = []): DraftProposals => ({ status: "done", candidates, baseline: {}, pareto: candidates.filter((p) => p.pareto).map((p) => p.key), notes, analysis: {} as never });
