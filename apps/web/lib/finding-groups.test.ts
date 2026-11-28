import type { FindingListItem } from "@via/types";
import { describe, expect, it } from "vitest";

import { groupDesigns, groupFindings, groupReferences, ruleLabel } from "./finding-groups";

const f = (o: Partial<FindingListItem>): FindingListItem => ({
  id: "f", run_id: "r", design: { id: "d1", name: "A" }, project: { id: "p1", name: "P" }, revision_id: "r1", revision_number: 1,
  check_id: "c", rule: "x", category: "manufacturing", severity: "low", source: "via_deterministic", verification: "verified",
  title: "T", status: "open", components: [], nets: [], created_at: "2026-11-25T10:00:00Z", ...o,
});

describe("groupFindings", () => {
  it("groups by rule in first-seen order and takes the most severe severity", () => {
    const groups = groupFindings([
      f({ id: "1", rule: "spacing", severity: "low", title: "Spacing below 0.15 mm: GND / A" }),
      f({ id: "2", rule: "outline", severity: "high", title: "Outline open" }),
      f({ id: "3", rule: "spacing", severity: "high", title: "Spacing below 0.15 mm: GND / A" }),
    ]);
    expect(groups.map((g) => [g.rule, g.items.length, g.severity])).toEqual([["spacing", 2, "high"], ["outline", 1, "high"]]);
  });

  it("keeps a shared title, and falls back to the rule's name when titles differ", () => {
    const same = groupFindings([f({ id: "1", rule: "a_b", title: "Same" }), f({ id: "2", rule: "a_b", title: "Same" })]);
    expect(same[0]!.title).toBe("Same");
    const differ = groupFindings([f({ id: "1", rule: "copper_spacing_too_small", title: "GND / VBUS" }), f({ id: "2", rule: "copper_spacing_too_small", title: "GND / SIG" })]);
    expect(differ[0]!.title).toBe("Copper spacing too small");
  });

  it("lists distinct designs and part references once", () => {
    const [g] = groupFindings([
      f({ id: "1", rule: "r", components: ["J1", "R1"] }),
      f({ id: "2", rule: "r", components: ["R1", "C1"], design: { id: "d2", name: "B" }, revision_number: 3 }),
    ]);
    expect(groupDesigns(g!).map((d) => d.id)).toEqual(["d1", "d2"]);
    expect(groupReferences(g!)).toEqual(["J1", "R1", "C1"]);
  });
});

describe("ruleLabel", () => {
  it("humanises a rule id", () => expect(ruleLabel("single_pad_net")).toBe("Single pad net"));
});
