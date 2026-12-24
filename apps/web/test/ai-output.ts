import type { AIOutput } from "@via/types";

/** What a model has answered. */
export const aiOutput = (output: Partial<AIOutput["output"]> = {}, overrides: Partial<AIOutput> = {}): AIOutput => ({
  id: "o1", kind: "explanation", source: "ai_suggestion", verification: "unverified", question: null, focus: null, output: { answer: "It filters the supply.", ...output },
  grounding: { ok: true }, provider: "fake", model: "fake-1", prompt_version: "3", analysis_run_id: null, revision_id: "r1", created_at: "2026-12-23T10:00:00Z", ...overrides,
});
