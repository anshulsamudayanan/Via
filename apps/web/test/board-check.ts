import type { BoardCheck, BoardFinding } from "@via/types";

export function boardFinding(overrides: Partial<BoardFinding> = {}): BoardFinding {
  const fingerprint = overrides.fingerprint ?? "f1";
  return {
    id: `id-${fingerprint}`, stored_id: null, new: null, check_id: "kicad_drc", rule: "clearance", category: "manufacturing", severity: "high", source: "kicad_drc", verification: "verified",
    confidence: 1, title: "Clearance violation", description: "R1 pad 1 is 0.10 mm from a track.", explanation: "Copper this close can short.", suggested_resolution: "Move one of them.",
    objects: [], components: [], nets: [], region: null, fingerprint, evidence: [], status: "open", status_reason: null, ...overrides,
  };
}

export const boardCheck = (findings: BoardFinding[] = [], overrides: Partial<BoardCheck> = {}): BoardCheck => ({
  status: "done", message: null, run_id: null, findings, zones: null, compared_with: null, resolved: [],
  checks: [{ check_id: "kicad_drc", version: "1.1.0", status: "ok", finding_count: findings.length, duration_ms: 900, message: null }], ...overrides,
});
