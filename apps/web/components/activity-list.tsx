"use client";

import type { ActivityItem } from "@via/types";
import { Button, cn, EmptyState, ErrorState, Skeleton } from "@via/ui";
import { ChevronRight, CircuitBoard, FolderKanban, GitCommitHorizontal, GraduationCap, History, ScanSearch, ShieldCheck, Sparkles, UserRound } from "lucide-react";
import Link from "next/link";
import { type ReactNode, useState } from "react";

import { useApi } from "@/components/api-context";
import { activityFailed, type ActivityKind, activityKind, collapseRuns, describeActivity, groupByDay } from "@/lib/activity";
import { errorMessage } from "@/lib/errors";
import { formatDateTime, relativeTime } from "@/lib/format";
import { useAsync } from "@/lib/use-async";

interface Props {
  projectId?: string;
  pageSize?: number;
  /** Show the project name next to each entry (global feed). */
  showProject?: boolean;
  /** Hide the "Load more" control (dashboard preview). */
  preview?: boolean;
  /** Hide account events (sign-ins, password changes): the dashboard shows engineering work only. */
  engineeringOnly?: boolean;
  /** Group by day on a vertical timeline, collapsing identical consecutive entries (the Activity page). */
  timeline?: boolean;
  /** Show only this type of event. The API can't filter by type, so this trims what has been loaded. */
  kind?: ActivityKind | "";
}

const ICONS: Record<ActivityKind, typeof History> = {
  account: UserRound,
  project: FolderKanban,
  design: CircuitBoard,
  analysis: ScanSearch,
  change: GitCommitHorizontal,
  ai: Sparkles,
  consent: ShieldCheck,
  learn: GraduationCap,
};

/** Icon tones by event type. Purple stays for interaction, so these use the status tokens and neutrals. */
const TONES: Record<ActivityKind, string> = {
  account: "text-subtle",
  project: "text-muted",
  design: "text-success",
  analysis: "text-foreground",
  change: "text-foreground",
  ai: "text-warning",
  consent: "text-success",
  learn: "text-muted",
};

/** One feed entry: what happened (first line), where and when (second line). */
export function ActivityEntry({ item, showProject = true }: { item: ActivityItem; showProject?: boolean }) {
  const Icon = ICONS[activityKind(item)];
  const failed = activityFailed(item);
  const designHref = item.project && item.target_type === "design" && item.target_id ? `/projects/${item.project.id}/designs/${item.target_id}` : null;
  const text = (
    <>
      <span className="font-medium text-foreground">{item.actor?.display_name ?? "Someone"}</span>{" "}
      <span className={failed ? "text-danger" : "text-muted"}>{describeActivity(item)}</span>
    </>
  );
  return (
    <li className="flex gap-3 px-4 py-2">
      <Icon aria-hidden="true" className={cn("mt-0.5 size-4 shrink-0", failed ? "text-danger" : "text-subtle")} />
      <div className="min-w-0 flex-1">
        <p className="text-[13px] leading-5">{designHref ? <Link href={designHref} className="hover:underline">{text}</Link> : text}</p>
        <p className="flex min-w-0 items-center gap-1.5 text-xs leading-4 text-subtle">
          {showProject && item.project ? (
            <>
              <Link href={`/projects/${item.project.id}`} className="truncate text-muted hover:text-foreground hover:underline">
                {item.project.name}
              </Link>
              <span aria-hidden="true">·</span>
            </>
          ) : null}
          <time dateTime={item.created_at} title={formatDateTime(item.created_at)} className="shrink-0 tabular-nums">
            {relativeTime(item.created_at)}
          </time>
        </p>
      </div>
    </li>
  );
}

export function ActivityList({ projectId, pageSize = 20, showProject = true, preview = false, engineeringOnly = false, timeline = false, kind = "" }: Props) {
  const client = useApi();
  const [extra, setExtra] = useState<ActivityItem[]>([]);
  const [loadingMore, setLoadingMore] = useState(false);
  // The API can't filter by type, so a filtered preview reads a larger page and trims it.
  const fetchSize = engineeringOnly ? Math.min(pageSize * 3, 100) : pageSize;
  const first = useAsync(() => client.activity.list({ project_id: projectId, limit: fetchSize }), [client, projectId, fetchSize]);

  if (first.loading && !first.data) {
    return (
      <div className="space-y-3 p-4" aria-busy="true">
        {Array.from({ length: Math.min(pageSize, 5) }, (_, i) => (
          <Skeleton key={i} className="h-8 w-full" />
        ))}
      </div>
    );
  }
  if (first.error) {
    return (
      <ErrorState
        className="m-4"
        title="Couldn't load activity"
        description={errorMessage(first.error)}
        action={
          <Button size="sm" onClick={first.reload}>
            Retry
          </Button>
        }
      />
    );
  }
  const all = [...(first.data?.items ?? []), ...extra];
  const scoped = engineeringOnly ? all.filter((i) => activityKind(i) !== "account") : all;
  const items = (kind ? scoped.filter((i) => activityKind(i) === kind) : scoped).slice(0, preview ? pageSize : undefined);
  if (items.length === 0) {
    return (
      <EmptyState
        icon={<History />}
        title="No activity yet"
        description={kind ? "Nothing of this type has been loaded. Load more, or choose another type." : engineeringOnly ? "Uploads, imports and analyses in your projects will appear here." : "Changes to your projects will appear here."}
      />
    );
  }
  const total = first.data?.total ?? 0;

  async function loadMore() {
    setLoadingMore(true);
    try {
      const page = await client.activity.list({ project_id: projectId, limit: pageSize, offset: all.length });
      setExtra((e) => [...e, ...page.items]);
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <div>
      {timeline ? (
        <Timeline items={items} showProject={showProject} />
      ) : (
        <ol className="divide-y divide-border">
          {items.map((item) => (
            <ActivityEntry key={item.id} item={item} showProject={showProject} />
          ))}
        </ol>
      )}
      {!preview && all.length < total ? (
        <div className="border-t border-border p-2 text-center">
          <Button size="sm" variant="ghost" onClick={() => void loadMore()} disabled={loadingMore}>
            {loadingMore ? "Loading…" : `Load more (${total - all.length} remaining)`}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/** One entry on the timeline rail. */
function TimelineEntry({ item, showProject, count, children }: { item: ActivityItem; showProject: boolean; count?: number; children?: ReactNode }) {
  const kind = activityKind(item);
  const Icon = ICONS[kind];
  const failed = activityFailed(item);
  const designHref = item.project && item.target_type === "design" && item.target_id ? `/projects/${item.project.id}/designs/${item.target_id}` : null;
  const text = (
    <>
      <span className="font-medium text-foreground">{item.actor?.display_name ?? "Someone"}</span>{" "}
      <span className={failed ? "text-danger" : "text-muted"}>{describeActivity(item)}</span>
    </>
  );
  return (
    <li className="relative flex gap-4 pb-6 last:pb-0">
      <span className="absolute top-8 bottom-0 left-4 w-px bg-border [li:last-child>&]:hidden" aria-hidden="true" />
      <span className={cn("relative z-10 grid size-8 shrink-0 place-items-center rounded-full bg-surface ring-1 ring-border", failed ? "text-danger" : TONES[kind])}>
        <Icon aria-hidden="true" className="size-4" />
      </span>
      <div className="min-w-0 flex-1 pt-1">
        <p className="text-[14px] leading-5">
          {designHref ? <Link href={designHref} className="hover:underline">{text}</Link> : text}
          {count && count > 1 ? <span className="ml-2 rounded-full bg-surface-sunken px-2 py-0.5 text-xs tabular-nums text-muted">×{count}</span> : null}
        </p>
        <p className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[13px] text-subtle">
          {showProject && item.project ? (
            <>
              <Link href={`/projects/${item.project.id}`} className="truncate text-muted hover:text-foreground hover:underline">{item.project.name}</Link>
              <span aria-hidden="true">·</span>
            </>
          ) : null}
          <time dateTime={item.created_at} title={formatDateTime(item.created_at)} className="shrink-0 tabular-nums">
            {new Date(item.created_at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}
          </time>
        </p>
        {children}
      </div>
    </li>
  );
}

function RunEntry({ run, showProject }: { run: ReturnType<typeof collapseRuns>[number]; showProject: boolean }) {
  const [open, setOpen] = useState(false);
  if (run.items.length === 1) return <TimelineEntry item={run.head} showProject={showProject} />;
  return (
    <TimelineEntry item={run.head} showProject={showProject} count={run.items.length}>
      <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} className="mt-1.5 inline-flex items-center gap-1 text-[13px] text-muted hover:text-foreground">
        <ChevronRight className={cn("size-3.5 transition-transform", open && "rotate-90")} aria-hidden="true" />
        {open ? "Hide" : "Show"} all {run.items.length}
      </button>
      {open ? (
        <ul className="mt-2 space-y-1 border-l border-border pl-3 text-[13px] text-subtle">
          {run.items.map((i) => (
            <li key={i.id}>
              <time dateTime={i.created_at} title={formatDateTime(i.created_at)} className="tabular-nums">
                {new Date(i.created_at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit", second: "2-digit" })}
              </time>
            </li>
          ))}
        </ul>
      ) : null}
    </TimelineEntry>
  );
}

function Timeline({ items, showProject }: { items: ActivityItem[]; showProject: boolean }) {
  return (
    <div>
      {groupByDay(items).map((g) => (
        <section key={g.key} aria-label={g.label} className="group/day">
          <h3 className="sticky top-0 z-20 -mx-2 rounded-lg bg-surface/90 px-3 py-2 text-[13px] font-medium text-muted backdrop-blur">{g.label}</h3>
          <ol className="py-3">
            {collapseRuns(g.items).map((run) => (
              <RunEntry key={run.head.id} run={run} showProject={showProject} />
            ))}
          </ol>
        </section>
      ))}
    </div>
  );
}
