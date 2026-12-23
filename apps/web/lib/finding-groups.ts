import type { Finding, FindingListItem, Severity } from "@via/types";

import { SEVERITIES } from "@/lib/findings";

export interface FindingGroup<T extends Grouped = FindingListItem> {
  /** The rule id: findings of one rule are one problem seen in several places. */
  rule: string;
  /** The shared title when every finding says the same thing, otherwise the rule's name. */
  title: string;
  /** The most severe of its findings. */
  severity: Severity;
  items: T[];
}
type Grouped = Pick<Finding, "rule" | "title" | "severity">;

const rank = (s: Severity) => SEVERITIES.indexOf(s);

/** "copper_spacing_too_small" -> "Copper spacing too small". */
export function ruleLabel(rule: string): string {
  const text = rule.replace(/_/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Group a page of findings by rule, keeping the order in which each rule first appears (the list arrives most severe first). */
export function groupFindings<T extends Grouped>(items: readonly T[]): FindingGroup<T>[] {
  const groups = new Map<string, FindingGroup<T>>();
  for (const f of items) {
    const g = groups.get(f.rule);
    if (!g) {
      groups.set(f.rule, { rule: f.rule, title: f.title, severity: f.severity, items: [f] });
      continue;
    }
    g.items.push(f);
    if (rank(f.severity) < rank(g.severity)) g.severity = f.severity;
    if (g.title !== f.title) g.title = ruleLabel(f.rule);
  }
  return [...groups.values()];
}

/** The distinct designs a group touches. */
export function groupDesigns(g: FindingGroup): { id: string; name: string; project: string; revision: number }[] {
  const seen = new Map<string, { id: string; name: string; project: string; revision: number }>();
  for (const f of g.items) if (!seen.has(f.design.id)) seen.set(f.design.id, { id: f.design.id, name: f.design.name, project: f.project.name, revision: f.revision_number });
  return [...seen.values()];
}

/** Every distinct affected part reference in a group, in first-seen order. */
export function groupReferences(g: FindingGroup): string[] {
  return [...new Set(g.items.flatMap((f) => f.components))];
}
