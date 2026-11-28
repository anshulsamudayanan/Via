import type { Severity } from "@via/types";

const GROUPS: { label: string; of: Severity[]; className: string }[] = [
  { label: "high or critical", of: ["critical", "high"], className: "bg-danger" },
  { label: "medium", of: ["medium"], className: "bg-warning" },
  { label: "low or info", of: ["low", "info"], className: "bg-subtle" },
];

/** A tiny proportional bar of a design's open findings by severity. Real counts only: no analysis, no bar. */
export function SeverityBar({ bySeverity }: { bySeverity: Partial<Record<Severity, number>> | null }) {
  if (!bySeverity) return <span className="text-xs text-subtle">Not analysed</span>;
  const parts = GROUPS.map((g) => ({ ...g, n: g.of.reduce((sum, s) => sum + (bySeverity[s] ?? 0), 0) }));
  const total = parts.reduce((sum, p) => sum + p.n, 0);
  if (total === 0) return <span className="text-xs text-muted">No findings</span>;
  const summary = parts.filter((p) => p.n).map((p) => `${p.n} ${p.label}`).join(", ");
  return (
    <div className="flex items-center gap-2" title={summary}>
      <div className="flex h-1.5 w-20 gap-px overflow-hidden rounded-full bg-surface-sunken" role="img" aria-label={`Findings: ${summary}`}>
        {parts.filter((p) => p.n).map((p) => (
          <span key={p.label} className={p.className} style={{ width: `${(p.n / total) * 100}%` }} />
        ))}
      </div>
      <span className="text-xs tabular-nums text-muted">{total}</span>
    </div>
  );
}
