"use client";

import type { DesignListItem, Severity } from "@via/types";
import { Badge, Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, Mono, StatusDot } from "@via/ui";
import { MoreHorizontal } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";

import { BoardThumb, type ThumbSource } from "@/components/boards/board-thumb";
import { SeverityBar } from "@/components/boards/severity-bar";
import { TiltCard } from "@/components/boards/tilt-card";
import { designHref, UPLOAD } from "@/components/designs/design-status";
import { RoleBadge } from "@/components/projects/badges";
import { formatDateTime, relativeTime } from "@/lib/format";

function source(d: DesignListItem): ThumbSource {
  if (d.current_revision) return { kind: "board", designId: d.id, revisionId: d.current_revision.id };
  const s = d.latest_revision?.status;
  return { kind: "none", reason: !s ? "no-upload" : s === "failed" ? "failed" : "importing" };
}

function Stat({ label, value }: { label: string; value: number | undefined }) {
  return (
    <span className="whitespace-nowrap">
      <Mono className="text-foreground">{typeof value === "number" ? value : "–"}</Mono> {label}
    </span>
  );
}

/** A design as a card: its own board render, import status, counts, findings and last update. */
export function DesignCard({ d, bySeverity }: { d: DesignListItem; bySeverity: Partial<Record<Severity, number>> | null }) {
  const router = useRouter();
  const latest = d.latest_revision;
  const status = latest ? UPLOAD[latest.status] : null;
  const counts = d.current_revision?.object_counts;
  return (
    <TiltCard>
      {(active) => (
        <article className="glass-regular relative flex h-full flex-col gap-4 rounded-2xl p-5 transition-colors focus-within:ring-2 focus-within:ring-ring hover:bg-surface-hover">
          <BoardThumb source={source(d)} flipped={active} label={`Board render of ${d.name}`} />
          <div className="min-w-0 space-y-3">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <h3 className="truncate text-[15px] font-medium">
                  <Link href={designHref(d)} className="outline-none after:absolute after:inset-0 after:rounded-2xl focus-visible:after:ring-2 focus-visible:after:ring-ring">
                    {d.name}
                  </Link>
                </h3>
                <p className="truncate text-[13px] text-muted">{d.project.name}</p>
              </div>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" size="sm" aria-label={`Actions for ${d.name}`} className="relative z-10 -mr-2 -mt-1 size-8 px-0">
                    <MoreHorizontal />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onSelect={() => router.push(designHref(d))}>Open design</DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => router.push(`${designHref(d).split("?")[0]}/viewer`)}>Open in viewer</DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => router.push(designHref(d, "analysis"))}>View analysis</DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => router.push(`/projects/${d.project.id}`)}>Open project</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[13px] text-muted">
              {latest ? <Mono className="rounded-md bg-surface-sunken px-1.5 py-0.5 text-xs">r{latest.revision_number}</Mono> : null}
              {status ? (
                <span className="inline-flex items-center gap-1.5">
                  <StatusDot tone={status.tone} /> {status.label}
                </span>
              ) : (
                <span className="text-subtle">No uploads</span>
              )}
            </div>
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-[13px] text-muted">
              <Stat label="components" value={counts?.component_count} />
              <Stat label="nets" value={counts?.net_count} />
              <Stat label="layers" value={counts?.copper_layer_count} />
            </div>
            <div className="flex items-center justify-between gap-3 border-t border-border pt-3">
              <SeverityBar bySeverity={bySeverity} />
              <span className="text-xs whitespace-nowrap text-muted" title={formatDateTime(d.updated_at)}>
                {relativeTime(d.updated_at)}
              </span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              <RoleBadge role={d.my_role} />
              {d.project_archived ? <Badge>Archived</Badge> : null}
            </div>
          </div>
        </article>
      )}
    </TiltCard>
  );
}
