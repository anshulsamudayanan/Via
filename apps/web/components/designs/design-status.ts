import type { DesignListItem, RevisionBrief, RunListItem, Severity } from "@via/types";
import type { StatusTone } from "@via/ui";

export const UPLOAD: Record<RevisionBrief["status"], { label: string; tone: StatusTone }> = {
  pending: { label: "Queued", tone: "accent" },
  processing: { label: "Importing", tone: "accent" },
  ready: { label: "Imported", tone: "ok" },
  failed: { label: "Import failed", tone: "error" },
};

export function designHref(d: Pick<DesignListItem, "id" | "project">, tab?: string) {
  return `/projects/${d.project.id}/designs/${d.id}${tab ? `?tab=${tab}` : ""}`;
}

/** The newest succeeded run of each design. Runs arrive newest first, so the first one seen wins. */
export function latestSeverityByDesign(runs: RunListItem[]): Map<string, { projectId: string; bySeverity: Partial<Record<Severity, number>> }> {
  const out = new Map<string, { projectId: string; bySeverity: Partial<Record<Severity, number>> }>();
  for (const r of runs) {
    if (r.status === "succeeded" && !out.has(r.design.id)) out.set(r.design.id, { projectId: r.project.id, bySeverity: r.by_severity });
  }
  return out;
}

export function sumSeverity(list: Partial<Record<Severity, number>>[]): Partial<Record<Severity, number>> {
  const out: Partial<Record<Severity, number>> = {};
  for (const b of list) for (const [k, v] of Object.entries(b) as [Severity, number][]) out[k] = (out[k] ?? 0) + v;
  return out;
}
