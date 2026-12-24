import type { LearnEntry } from "@via/types";

export const entry = (o: Partial<LearnEntry> = {}): LearnEntry => ({
  id: "e1", category: "thermal_design", title: "Copper pour under a regulator", description: "Use a pour under the thermal pad.",
  technical_metadata: {}, source: "Datasheet", provenance: {}, origin: "free_text", status: "approved", verification_status: "unverified",
  verification_basis: null, version: 1, mine: false, score: 0.5, permissions: null, review_note: null, submitted_at: null,
  reviewed_at: null, withdrawn_at: null, created_at: "2026-11-27T10:00:00Z", updated_at: "2026-11-27T10:00:00Z", ...o,
});
