"use client";

import type { Severity } from "@via/types";
import { Badge, cn, CountUp, SPRING, Skeleton } from "@via/ui";
import { LayoutGroup, m } from "motion/react";

import { SEVERITIES, severityTone } from "@/lib/findings";

const BAR: Record<Severity, string> = { critical: "bg-danger", high: "bg-danger/70", medium: "bg-warning", low: "bg-subtle", info: "bg-border-strong" };

/**
 * Five clickable severity cards. The active one gets a ring that glides between cards (shared layoutId),
 * and a thin bar under them shows how the findings are distributed. Counts are the real totals.
 */
export function SeverityCards({
  counts,
  active,
  onSelect,
}: {
  counts: Partial<Record<Severity, number>> | null;
  active: Severity | "";
  onSelect: (s: Severity | "") => void;
}) {
  const total = counts ? SEVERITIES.reduce((n, s) => n + (counts[s] ?? 0), 0) : 0;
  return (
    <div className="mb-6">
      <LayoutGroup id="severity-cards">
        <div role="group" aria-label="Filter by severity" className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
          {SEVERITIES.map((s) => {
            const isActive = active === s;
            return (
              <button
                key={s}
                type="button"
                aria-pressed={isActive}
                onClick={() => onSelect(isActive ? "" : s)}
                className="glass-regular relative isolate flex flex-col items-start gap-2 rounded-2xl p-4 text-left transition-colors duration-100 hover:bg-surface-hover"
              >
                {isActive ? (
                  <m.span layoutId="severity-active" transition={SPRING} aria-hidden="true" className="absolute inset-0 -z-10 rounded-2xl bg-accent-soft ring-2 ring-accent" />
                ) : null}
                <Badge tone={severityTone(s)} className="h-5 w-16 justify-center capitalize">
                  {s}
                </Badge>
                <span className="font-mono text-2xl leading-8 font-medium tabular-nums text-foreground">
                  {counts ? <CountUp value={counts[s] ?? 0} /> : <Skeleton className="my-1 h-6 w-10" />}
                </span>
              </button>
            );
          })}
        </div>
      </LayoutGroup>
      <div
        className="mt-3 flex h-1.5 gap-px overflow-hidden rounded-full bg-surface-sunken"
        role="img"
        aria-label={counts ? (total ? `Distribution: ${SEVERITIES.filter((s) => counts[s]).map((s) => `${counts[s]} ${s}`).join(", ")}` : "No findings") : "Loading distribution"}
      >
        {counts && total
          ? SEVERITIES.filter((s) => counts[s]).map((s) => (
              <m.span key={s} layout transition={SPRING} className={cn("h-full", BAR[s])} style={{ width: `${((counts[s] ?? 0) / total) * 100}%` }} />
            ))
          : null}
      </div>
    </div>
  );
}
