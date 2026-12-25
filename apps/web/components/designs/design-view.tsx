"use client";

import { ApiError } from "@via/api-client";
import type { BoardSummary, DesignDetail, Project } from "@via/types";
import {
  Badge,
  Button,
  Card,
  CardHeader,
  CardTitle,
  cn,
  Dialog,
  DialogContent,
  DialogTrigger,
  EmptyState,
  ErrorState,
  Field,
  Input,
  Skeleton,
  useToast,
} from "@via/ui";
import { AlertTriangle, FolderX, Pencil, PencilRuler, Trash2 } from "lucide-react";
import Link from "next/link";
import { useParams, usePathname, useRouter, useSearchParams } from "next/navigation";
import { type ReactNode, useEffect, useState } from "react";

import { AnalysisPanel } from "@/components/analysis/analysis-panel";
import { ChangesPanel } from "@/components/analysis/changes-panel";
import { OptimizePanel } from "@/components/analysis/optimize-panel";
import { useApi } from "@/components/api-context";
import { ConversionNotes, ConvertToKiCad } from "@/components/designs/convert-to-kicad";
import { ComponentsTable, LayersTable, NetsTable } from "@/components/designs/data-tables";
import { isTerminal, RevisionStatusBadge } from "@/components/designs/revision-status";
import { UploadPanel } from "@/components/designs/upload-panel";
import { useRevisionPoll } from "@/components/designs/use-revision-poll";
import { BoardViewer } from "@/components/viewer/board-viewer";
import { errorMessage } from "@/lib/errors";
import { formatBytes, formatDateTime, mm } from "@/lib/format";
import type { Highlight } from "@/lib/pcb/overlay";
import { cantWrite, kicadBoardOf, kicadOn, madeFrom } from "@/lib/revisions";
import { useAsync } from "@/lib/use-async";

const TABS = [
  { id: "components", label: "Components" },
  { id: "nets", label: "Nets" },
  { id: "layers", label: "Layers" },
  { id: "analysis", label: "Analysis" },
  { id: "optimize", label: "Optimize" },
  { id: "changes", label: "Changes" },
  { id: "revisions", label: "Revisions" },
] as const;
type Tab = (typeof TABS)[number]["id"];

export function DesignView() {
  const client = useApi();
  const { projectId, designId } = useParams<{ projectId: string; designId: string }>();
  const params = useSearchParams();
  const requestedRevision = params.get("revision") ?? undefined;
  const project = useAsync((s) => client.projects.get(projectId, s), [client, projectId]);
  const design = useAsync((s) => client.designs.get(designId, s), [client, designId]);
  const latest = design.data?.revisions[0] ?? null;
  const polled = useRevisionPoll(latest && !isTerminal(latest.status) ? latest : null);

  // When the latest upload finishes parsing, reload the design (current revision changes).
  useEffect(() => {
    if (polled && isTerminal(polled.status)) design.reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [polled?.status]);

  if (design.error || project.error) {
    const err = design.error ?? project.error;
    if (err instanceof ApiError && (err.status === 404 || err.status === 422)) {
      return (
        <EmptyState
          icon={<FolderX />}
          title="Design not found"
          description="It may have been deleted, or you don't have access to it."
          action={<Button asChild size="sm"><Link href={`/projects/${projectId}?tab=designs`}>Back to designs</Link></Button>}
        />
      );
    }
    return <ErrorState title="Couldn't load this design" description={errorMessage(err)} />;
  }
  if (!design.data || !project.data) {
    return (
      <div className="space-y-3">
        <Skeleton className="h-7 w-72" />
        <Skeleton className="h-28 w-full" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  const d = design.data;
  const p = project.data;
  const canEdit = p.my_role !== "viewer" && !p.archived_at;
  const viewedRevisionId = requestedRevision ?? d.current_revision?.id;
  const latestStatus = polled?.status ?? latest?.status;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="text-xs text-muted">
            <Link href="/projects" className="hover:text-foreground hover:underline">Projects</Link> /{" "}
            <Link href={`/projects/${p.id}?tab=designs`} className="hover:text-foreground hover:underline">{p.name}</Link> / Designs
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="truncate text-lg font-semibold tracking-tight">{d.name}</h1>
            {latestStatus ? <RevisionStatusBadge status={latestStatus} /> : null}
            <Badge>{d.revision_count} revision{d.revision_count === 1 ? "" : "s"}</Badge>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {viewedRevisionId && d.revisions.find((r) => r.id === viewedRevisionId)?.status === "ready" ? (
            <Button asChild size="sm" variant="primary">
              <Link href={`/projects/${p.id}/designs/${d.id}/studio${requestedRevision ? `?revision=${requestedRevision}` : ""}`}><PencilRuler /> Open in Studio</Link>
            </Button>
          ) : null}
          {canEdit ? <DesignActions design={d} project={p} onRenamed={design.setData} /> : null}
        </div>
      </div>

      {latest && latest.status === "failed" && latest.id !== d.current_revision?.id ? (
        <ErrorState
          icon={<AlertTriangle />}
          title={latest.conversion ? "The board wasn't converted to KiCad" : `Revision ${latest.revision_number} failed to parse`}
          description={`${latest.error_message ?? "Unknown error"} (${latest.error_code})${d.current_revision ? ` Showing revision ${d.current_revision.revision_number}.` : ""}`}
        />
      ) : null}
      {polled && !isTerminal(polled.status) ? (
        <div role="status" className="rounded-md border border-border bg-surface-raised px-3 py-2 text-sm text-muted">
          {polled.conversion ? `Revision ${polled.revision_number}, the KiCad board, is being made.` : `Revision ${polled.revision_number} is being parsed.`} This page updates automatically.
        </div>
      ) : null}

      {viewedRevisionId ? (
        <ParsedDesign
          design={d}
          projectId={p.id}
          canEdit={canEdit}
          isOwner={p.my_role === "owner"}
          revisionId={viewedRevisionId}
          isCurrent={viewedRevisionId === d.current_revision?.id}
          onDesignChanged={() => design.reload()}
        />
      ) : (
        <Card>
          <EmptyState
            title="No parsed revision yet"
            description={latest?.status === "failed" ? "The upload couldn't be parsed. Upload a corrected file below." : "Parsing results will appear here."}
          />
        </Card>
      )}

      {canEdit ? (
        <section aria-labelledby="new-revision" className="space-y-2">
          <h2 id="new-revision" className="text-sm font-medium">Upload a new revision</h2>
          <UploadPanel projectId={p.id} designId={d.id} onUploaded={() => design.reload()} onSettled={() => design.reload()} />
        </section>
      ) : null}
    </div>
  );
}

function Stat({ label, value, hint }: { label: string; value: ReactNode; hint?: string }) {
  return (
    <div className="px-4 py-3" title={hint}>
      <div className="text-xs text-muted">{label}</div>
      <div className="mt-0.5 font-mono text-sm tabular-nums">{value}</div>
    </div>
  );
}

function ParsedDesign({ design, projectId, canEdit, isOwner, revisionId, isCurrent, onDesignChanged }: {
  design: DesignDetail;
  projectId: string;
  canEdit: boolean;
  isOwner: boolean;
  revisionId: string;
  isCurrent: boolean;
  onDesignChanged: () => void;
}) {
  const client = useApi();
  const params = useSearchParams();
  const pathname = usePathname();
  const router = useRouter();
  const { push } = useToast();
  const [highlight, setHighlight] = useState<Highlight | null>(null);
  const tab = (TABS.find((t) => t.id === params.get("tab"))?.id ?? "components") as Tab;
  const summary = useAsync((s) => client.pcb.summary(design.id, isCurrent ? undefined : revisionId, s), [client, design.id, revisionId, isCurrent]);

  if (summary.error) {
    return <ErrorState title="Couldn't load board information" description={errorMessage(summary.error)} />;
  }
  if (!summary.data) return <Skeleton className="h-48 w-full" />;
  const s = summary.data;
  const rev = s.revision;
  const kicad = kicadOn(rev);
  const readOnly = cantWrite(rev);
  const converted = kicadBoardOf(rev, design.revisions);
  const original = design.revisions.find((r) => r.id === rev.parent_revision_id);
  const convert = (
    <ConvertToKiCad
      revision={rev}
      onConverted={(made) => {
        push({ title: `Converted to KiCad as revision ${made.revision_number}`, tone: "success", description: "What is different from the original is listed on this page." });
        onDesignChanged();
        router.replace(pathname);
      }}
    />
  );
  const query = (t: string) => {
    const next = new URLSearchParams(params.toString());
    next.set("tab", t);
    return `${pathname}?${next.toString()}`;
  };

  return (
    <div className="space-y-4">
      {!isCurrent ? (
        <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-surface-raised px-3 py-2 text-sm">
          <span>Viewing revision {rev.revision_number}, not the current one.</span>
          <Link href={pathname} className="text-accent hover:underline">View current</Link>
        </div>
      ) : null}
      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader>
            <div>
              <CardTitle>Board</CardTitle>
              {s.title ? <p className="text-xs text-muted">{s.title}</p> : null}
            </div>
            {s.geometry && !s.geometry.outline_closed ? <Badge tone="warning">Outline not closed</Badge> : null}
          </CardHeader>
          <div className="grid grid-cols-2 divide-border sm:grid-cols-4">
            <Stat label="Dimensions" value={s.stats.board_width !== null ? `${Number(s.stats.board_width.toFixed(2))} × ${Number((s.stats.board_height ?? 0).toFixed(2))} mm` : "-"} hint="Bounding box of the board outline" />
            <Stat label="Area" value={s.stats.board_area !== null ? `${Number(s.stats.board_area.toFixed(1))} mm²` : "-"} />
            <Stat label="Thickness" value={mm(s.stats.board_thickness)} />
            <Stat label="Layers" value={`${s.stats.copper_layer_count} Cu / ${s.stats.layer_count}`} />
            <Stat label="Components" value={`${s.stats.component_count}`} hint={`${s.stats.components_top} top, ${s.stats.components_bottom} bottom`} />
            <Stat label="Pads" value={`${s.stats.pad_count}`} hint={`${s.stats.smd_pad_count} SMD, ${s.stats.through_hole_pad_count} through-hole`} />
            <Stat label="Nets" value={`${s.stats.net_count}`} />
            <Stat label="Tracks / vias" value={`${s.stats.track_count} / ${s.stats.via_count}`} />
            <Stat label="Track length" value={mm(s.stats.total_track_length, 1)} />
            <Stat label="Min track width" value={mm(s.stats.min_track_width, 3)} />
            <Stat label="Min via drill" value={mm(s.stats.min_via_drill, 3)} />
            <Stat label="Zones" value={`${s.stats.zone_count}`} />
          </div>
        </Card>
        <Card>
          <CardHeader><CardTitle>Source</CardTitle></CardHeader>
          <dl className="divide-y divide-border text-sm">
            {[
              ["File", s.source.filename ?? rev.source_file?.original_filename ?? "-"],
              ...(s.source.board_file ? [["Board file", s.source.board_file]] : []),
              ["Size", rev.source_file ? formatBytes(rev.source_file.size_bytes) : "-"],
              ["Design rules", designRulesLabel(s)],
              ["Format", `${rev.format_name} ${s.source.format_version ?? ""}`.trim()],
              ["Generator", [s.source.generator, s.source.generator_version].filter(Boolean).join(" ") || "-"],
              ["Revision", `${rev.revision_number}`],
              ["Parsed", rev.imported_at ? formatDateTime(rev.imported_at) : "-"],
              ["Parser", `v${rev.parser_version} · schema ${rev.schema_version}`],
            ].map(([k, v]) => (
              <div key={k} className="flex justify-between gap-3 px-4 py-1.5">
                <dt className="text-muted">{k}</dt>
                <dd className="truncate text-right" title={v}>{v}</dd>
              </div>
            ))}
            {kicad ? (
              <div className="px-4 py-1.5">
                <dt className="text-muted">Checked with KiCad</dt>
                <dd className={kicad.ok ? undefined : "text-warning"}>{kicad.text}</dd>
              </div>
            ) : null}
            {rev.conversion ? (
              <div className="px-4 py-1.5">
                <dt className="text-muted">Converted by VIA</dt>
                <dd>
                  From {original ? <Link href={`${pathname}?revision=${original.id}`} className="text-accent hover:underline">revision {original.revision_number}</Link> : "a file"} ({rev.conversion.from_format}).
                </dd>
              </div>
            ) : null}
            {readOnly ? (
              <div className="space-y-1.5 px-4 py-1.5">
                <dt className="text-muted">View only</dt>
                <dd>{readOnly}</dd>
                {converted?.status === "ready" ? (
                  <dd><Link href={`${pathname}?revision=${converted.id}`} className="text-accent hover:underline">Open the KiCad board, revision {converted.revision_number}</Link></dd>
                ) : canEdit && !converted ? <dd>{convert}</dd> : null}
              </div>
            ) : null}
            <div className="px-4 py-1.5">
              <dt className="text-muted">SHA-256</dt>
              <dd className="font-mono text-[11px] break-all text-muted">{rev.source_sha256}</dd>
            </div>
          </dl>
        </Card>
      </div>

      {rev.conversion?.notes.length ? (
        <Card>
          <CardHeader>
            <div>
              <CardTitle>Different from the original ({rev.conversion.notes.length})</CardTitle>
              <p className="text-xs text-muted">What KiCad holds in another way than the {rev.conversion.from_format}, and what isn&apos;t in this board.</p>
            </div>
          </CardHeader>
          <ConversionNotes notes={rev.conversion.notes} />
        </Card>
      ) : null}

      {s.warnings.length ? <Warnings summary={s} /> : null}

      <BoardViewer
        designId={design.id}
        revisionId={isCurrent ? undefined : revisionId}
        designName={design.name}
        expandHref={`${pathname}/viewer${isCurrent ? "" : `?revision=${revisionId}`}`}
        className="h-[560px]"
        highlight={highlight ?? undefined}
      />
      {highlight ? (
        <div className="-mt-2 flex justify-end">
          <button type="button" className="text-xs text-accent hover:underline" onClick={() => setHighlight(null)}>Clear highlight</button>
        </div>
      ) : null}

      <nav aria-label="Design data" className="-mx-1 flex gap-0.5 overflow-x-auto border-b border-border px-1">
        {TABS.map((t) => (
          <Link
            key={t.id}
            href={query(t.id)}
            aria-current={tab === t.id ? "page" : undefined}
            className={cn(
              "-mb-px border-b-2 px-2.5 py-2 text-sm whitespace-nowrap",
              tab === t.id ? "border-accent font-medium text-foreground" : "border-transparent text-muted hover:text-foreground",
            )}
          >
            {t.label}
          </Link>
        ))}
      </nav>
      {tab === "components" ? <ComponentsTable designId={design.id} revisionId={isCurrent ? undefined : revisionId} yAxis={rev.y_axis} /> : null}
      {tab === "nets" ? <NetsTable designId={design.id} revisionId={isCurrent ? undefined : revisionId} /> : null}
      {tab === "layers" ? <LayersTable designId={design.id} revisionId={isCurrent ? undefined : revisionId} /> : null}
      {tab === "analysis" ? (
        <AnalysisPanel projectId={projectId} designId={design.id} revisionId={revisionId} canEdit={canEdit} isOwner={isOwner} onHighlight={setHighlight} />
      ) : null}
      {tab === "optimize" ? (
        readOnly ? <EmptyState title="This board can't be optimized" description={readOnly} action={canEdit && !converted ? convert : undefined} />
        : isCurrent ? (
          <OptimizePanel projectId={projectId} isOwner={isOwner} designId={design.id} revisionId={revisionId} canEdit={canEdit} onHighlight={setHighlight}
            onChangeSetCreated={() => router.push(query("changes"))} />
        ) : <EmptyState title="Optimization works on the current revision" description="Switch to the current revision to optimize it." />
      ) : null}
      {tab === "changes" ? (
        <ChangesPanel designId={design.id} currentRevisionId={design.current_revision?.id ?? null} readOnly={design.current_revision && cantWrite(design.current_revision)} canEdit={canEdit} onRevisionChanged={onDesignChanged} />
      ) : null}
      {tab === "revisions" ? <Revisions design={design} viewing={revisionId} canEdit={canEdit} onChanged={onDesignChanged} /> : null}
    </div>
  );
}

/** Where the design rules came from; KiCad 6+ keeps them in the .kicad_pro, not the board file. */
export function designRulesLabel(s: BoardSummary): string {
  const c = s.constraints;
  if (c.rules_source === "project_file") {
    const classes = c.net_classes?.length ?? 0;
    const custom = c.custom_rules?.length ?? 0;
    return `Project file · ${classes} net class${classes === 1 ? "" : "es"}${custom ? ` · ${custom} custom rule${custom === 1 ? "" : "s"}` : ""}`;
  }
  if (s.source.format === "ipc2581") return "None, the format doesn't have them";
  return s.source.format === "kicad" ? "Board file only (upload the project .zip for its rules)" : "Board file";
}

function Warnings({ summary }: { summary: BoardSummary }) {
  return (
    <Card>
      <CardHeader>
        <div>
          <CardTitle>Parser warnings ({summary.warnings.length})</CardTitle>
          <p className="text-xs text-muted">Things the parser skipped or found suspicious. Nothing here was guessed or filled in.</p>
        </div>
      </CardHeader>
      <ul className="divide-y divide-border text-sm">
        {summary.warnings.map((w, i) => (
          <li key={i} className="flex gap-3 px-4 py-1.5">
            <code className="shrink-0 text-xs text-warning">{w.code}</code>
            <span className="text-muted">{w.message}</span>
          </li>
        ))}
      </ul>
    </Card>
  );
}

function Revisions({ design, viewing, canEdit, onChanged }: { design: DesignDetail; viewing: string; canEdit: boolean; onChanged: () => void }) {
  const pathname = usePathname();
  const client = useApi();
  const lineage = useAsync((s) => client.changes.lineage(design.id, s), [client, design.id]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const restore = async (id: string) => {
    setBusy(true);
    setError(null);
    try {
      await client.revisions.restore(id);
      onChanged();
    } catch (err) {
      setError(errorMessage(err));
    }
    setBusy(false);
  };
  return (
    <Card>
      {error ? <ErrorState title={error} /> : null}
      <ul aria-label="Revisions" className="divide-y divide-border">
        {design.revisions.map((r) => {
          const from = madeFrom(r, design.revisions, lineage.data);
          const findings = lineage.data?.find((l) => l.revision_id === r.id)?.finding_count;
          const says = kicadOn(r);
          const current = r.id === design.current_revision?.id;
          return (
            <li key={r.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 text-sm">
              <span className="w-12 font-mono text-xs text-muted">rev {r.revision_number}</span>
              <RevisionStatusBadge status={r.status} />
              <span className="min-w-0 flex-1 truncate">
                {r.name ?? r.source_file?.original_filename ?? "-"}
                {from ? <span className="ml-2 text-xs text-muted">from rev {from.from}: {from.title}</span> : null}
              </span>
              {current ? <Badge tone="success">Current</Badge> : null}
              <span className="text-xs text-muted">{r.created_by?.display_name ?? ""} · {formatDateTime(r.created_at)}</span>
              {r.status === "ready" ? (
                <>
                  {r.id === viewing ? <Badge tone="accent">Viewing</Badge> : <Link href={`${pathname}?revision=${r.id}`} className="text-xs text-accent hover:underline">View</Link>}
                  {!current && design.current_revision?.status === "ready" ? <Link href={`${pathname}/studio?compare=${r.id}`} aria-label={`Compare revision ${r.revision_number} with the current one in Studio`} className="text-xs text-accent hover:underline">Compare</Link> : null}
                  {canEdit && !current ? <button type="button" disabled={busy} onClick={() => void restore(r.id)} aria-label={`Make revision ${r.revision_number} current`} className="text-xs text-accent hover:underline disabled:text-subtle">Make current</button> : null}
                  <span className="w-full text-xs text-muted">
                    <span className={says?.ok === false ? "text-warning" : undefined}>{says?.text ?? `${r.format_name}, view only.`}</span>
                    {findings === undefined ? "" : findings === null ? " Not analysed yet." : ` ${findings} finding${findings === 1 ? "" : "s"} in the last analysis.`}
                  </span>
                </>
              ) : r.status === "failed" ? (
                <span className="w-full text-xs text-danger">{r.error_message} ({r.error_code})</span>
              ) : null}
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

function DesignActions({ design, project, onRenamed }: { design: DesignDetail; project: Project; onRenamed: (d: DesignDetail) => void }) {
  const client = useApi();
  const router = useRouter();
  const [name, setName] = useState(design.name);
  const [renameOpen, setRenameOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function rename() {
    setBusy(true);
    setError(null);
    try {
      onRenamed(await client.designs.update(design.id, { name: name.trim() }));
      setRenameOpen(false);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    setBusy(true);
    try {
      await client.designs.delete(design.id);
      router.replace(`/projects/${project.id}?tab=designs`);
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <div className="flex gap-2">
      <Dialog open={renameOpen} onOpenChange={(o) => { setRenameOpen(o); setName(design.name); setError(null); }}>
        <DialogTrigger asChild>
          <Button size="sm"><Pencil /> Rename</Button>
        </DialogTrigger>
        <DialogContent title="Rename design">
          <form onSubmit={(e) => { e.preventDefault(); void rename(); }} className="space-y-3">
            {error ? <ErrorState title={error} /> : null}
            <Field label="Name">{(p) => <Input {...p} autoFocus maxLength={120} value={name} onChange={(e) => setName(e.target.value)} />}</Field>
            <div className="flex justify-end">
              <Button type="submit" variant="primary" disabled={busy || !name.trim() || name === design.name}>Save</Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
      <Dialog>
        <DialogTrigger asChild>
          <Button size="sm" variant="ghost" aria-label="Delete design"><Trash2 /></Button>
        </DialogTrigger>
        <DialogContent title="Delete design" description={`This deletes "${design.name}", all ${design.revision_count} revision(s), parsed data and stored files.`}>
          {error ? <ErrorState className="mb-3" title={error} /> : null}
          <div className="flex justify-end">
            <Button variant="danger" disabled={busy} onClick={() => void remove()}>{busy ? "Deleting..." : "Delete design"}</Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
