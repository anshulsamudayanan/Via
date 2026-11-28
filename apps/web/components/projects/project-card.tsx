"use client";

import type { Project, Severity } from "@via/types";
import { Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, Mono } from "@via/ui";
import { MoreHorizontal } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

import { useApi } from "@/components/api-context";
import { BoardThumb, type ThumbSource, useSeen } from "@/components/boards/board-thumb";
import { SeverityBar } from "@/components/boards/severity-bar";
import { TiltCard } from "@/components/boards/tilt-card";
import { ArchivedBadge, RoleBadge, VisibilityBadge } from "@/components/projects/badges";
import { formatDateTime, relativeTime } from "@/lib/format";

/** The project's hero is its most recently updated imported design. Looked up once the card is on screen. */
function useHeroDesign(projectId: string, designCount: number, seen: boolean): ThumbSource {
  const client = useApi();
  const [found, setFound] = useState<ThumbSource | null>(null);
  useEffect(() => {
    if (!seen || designCount === 0) return;
    const ctl = new AbortController();
    client.designs
      .browse({ project_id: projectId, status: "ready", sort: "updated", limit: 1, include_archived: true }, ctl.signal)
      .then((page) => {
        const d = page.items[0];
        setFound(d?.current_revision ? { kind: "board", designId: d.id, revisionId: d.current_revision.id } : { kind: "none", reason: "no-upload" });
      })
      .catch((err: unknown) => {
        if (!(err instanceof DOMException && err.name === "AbortError")) setFound({ kind: "none", reason: "failed" });
      });
    return () => ctl.abort();
  }, [client, projectId, designCount, seen]);
  return designCount === 0 ? { kind: "none", reason: "no-upload" } : (found ?? { kind: "loading" });
}

export function ProjectCard({ p, bySeverity }: { p: Project; bySeverity: Partial<Record<Severity, number>> | null }) {
  const router = useRouter();
  const [ref, seen] = useSeen<HTMLDivElement>();
  const source = useHeroDesign(p.id, p.design_count, seen);
  return (
    <TiltCard>
      {(active) => (
        <article className="glass-regular relative flex h-full flex-col gap-4 rounded-2xl p-5 transition-colors focus-within:ring-2 focus-within:ring-ring hover:bg-surface-hover">
          <div ref={ref}>
            <BoardThumb source={source} flipped={active} label={`Board render for ${p.name}`} />
          </div>
          <div className="min-w-0 space-y-3">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <h3 className="truncate text-[15px] font-medium">
                  <Link href={`/projects/${p.id}`} className="outline-none after:absolute after:inset-0 after:rounded-2xl focus-visible:after:ring-2 focus-visible:after:ring-ring">
                    {p.name}
                  </Link>
                </h3>
                <p className="truncate text-[13px] text-muted">{p.organization.is_personal ? "Personal" : p.organization.name}</p>
              </div>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" size="sm" aria-label={`Actions for ${p.name}`} className="relative z-10 -mr-2 -mt-1 size-8 px-0">
                    <MoreHorizontal />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onSelect={() => router.push(`/projects/${p.id}`)}>Open project</DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => router.push(`/projects/${p.id}?tab=designs`)}>View designs</DropdownMenuItem>
                  {p.my_role === "owner" ? <DropdownMenuItem onSelect={() => router.push(`/projects/${p.id}?tab=settings`)}>Settings</DropdownMenuItem> : null}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
            <p className="line-clamp-2 min-h-[2.6em] text-[13px] text-muted">{p.description || "No description"}</p>
            <div className="flex items-center justify-between gap-3 text-[13px] text-muted">
              <span>
                <Mono className="text-foreground">{p.design_count}</Mono> {p.design_count === 1 ? "design" : "designs"}
              </span>
              <SeverityBar bySeverity={bySeverity} />
            </div>
            <div className="flex items-center justify-between gap-3 border-t border-border pt-3">
              <div className="flex flex-wrap gap-1.5">
                <RoleBadge role={p.my_role} />
                <VisibilityBadge visibility={p.visibility} />
                <ArchivedBadge project={p} />
              </div>
              <span className="text-xs whitespace-nowrap text-muted" title={formatDateTime(p.updated_at)}>
                {relativeTime(p.updated_at)}
              </span>
            </div>
          </div>
        </article>
      )}
    </TiltCard>
  );
}
