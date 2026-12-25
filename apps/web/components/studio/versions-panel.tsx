"use client";

/** The versions of the design, beside the one that is picked: what it is, what KiCad says about its file, and the way back to it. */

import type { LineageEntry, Revision } from "@via/types";
import { cn, useToast } from "@via/ui";
import { AlertTriangle, Diff, Download, Eye, History } from "lucide-react";
import Link from "next/link";
import { useState } from "react";

import { useApi } from "@/components/api-context";
import { errorMessage } from "@/lib/errors";
import { formatDateTime } from "@/lib/format";
import { kicadOn, madeFrom } from "@/lib/revisions";
import { useAsync } from "@/lib/use-async";

import { useStore, useStudio } from "./context";
import { DifferencesPanel } from "./differences-panel";
import { TextField } from "./fields";
import { plural, Prop, Row, Split, VirtualList } from "./parts";
import { Act, actStyle } from "./route-options";

const MAX_NAME = 120;

export function VersionsPanel() {
  const { design, revision, comparison } = useStudio();
  const compared = useStore(comparison).with !== null;
  const client = useApi();
  const { revisions } = design;
  const { data: made } = useAsync((s) => client.changes.lineage(design.id, s), [client, design.id, revisions.length]);
  const [id, setId] = useState(revision.id);
  const picked = revisions.find((r) => r.id === id) ?? revision;
  if (compared) return <DifferencesPanel />;
  return (
    <Split
      list={
        <div className="@container flex min-h-0 min-w-0 flex-1 flex-col">
          <VirtualList items={revisions} label="Versions" empty="" render={(r) => <VersionRow r={r} made={made} selected={r === picked} onClick={() => setId(r.id)} />} />
        </div>
      }
    >
      <Version key={picked.id} r={picked} made={made} />
    </Split>
  );
}

interface Props {
  r: Revision;
  /** What made each of them. */
  made: LineageEntry[] | undefined;
}

function VersionRow({ r, made, selected, onClick }: Props & { selected: boolean; onClick: () => void }) {
  const { design, revision } = useStudio();
  const wrong = r.status === "failed" ? "VIA couldn't read it." : kicadOn(r)?.ok === false ? kicadOn(r)!.text : null;
  return (
    <Row selected={selected} onClick={onClick}>
      <span className="w-8 shrink-0 font-mono tabular-nums">r{r.revision_number}</span>
      <span className={cn("min-w-0 flex-1 truncate", r.name ? "font-medium" : "text-muted")}>{r.name ?? madeFrom(r, design.revisions, made)?.title ?? r.source_file?.original_filename}</span>
      {wrong ? <span title={wrong}><AlertTriangle className="size-3.5 text-warning" aria-label={wrong} /></span> : null}
      {r.id === design.current_revision?.id ? <span className="shrink-0">Current</span> : r.id === revision.id ? <span className="shrink-0">On the screen</span> : null}
      <span className="hidden shrink-0 text-muted @2xl:inline">{r.created_by?.display_name}</span>
      <span className="shrink-0 text-subtle tabular-nums">{formatDateTime(r.created_at)}</span>
    </Row>
  );
}

function Version({ r, made }: Props) {
  const { design, project, revision, controller, sync, comparison, onRevision, openCurrent } = useStudio();
  const client = useApi();
  const { push } = useToast();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const editable = project.my_role !== "viewer" && !project.archived_at;
  const now = design.current_revision;
  const current = r.id === now?.id;
  const ready = r.status === "ready";
  const from = madeFrom(r, design.revisions, made);
  const says = kicadOn(r);
  const findings = made?.find((l) => l.revision_id === r.id)?.finding_count;
  const edits = controller.editor.history.cursor;
  const here = r.id === revision.id;
  const counts = r.object_counts;

  const act = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (err) {
      setError(errorMessage(err));
    }
    setBusy(false);
  };
  const rename = (name: string) => act(async () => onRevision(await client.revisions.rename(r.id, name || null)));
  const restore = () => act(async () => {
    // Edits that are still on their way can't be stored any more once another revision is the current one.
    if (sync && !(await sync.settled())) return setError("Your last edits aren't stored yet. Try again once they are.");
    const restored = await client.revisions.restore(r.id);
    push({ title: `r${r.revision_number} is the current version again`, tone: "success" });
    openCurrent(restored);
  });

  return (
    <article aria-label={`Version r${r.revision_number}`} className="py-1.5">
      <div className="flex flex-wrap items-center gap-1 px-1.5 pb-1">
        {here || !ready ? null : (
          <Link href={`/projects/${project.id}/designs/${design.id}/studio${current ? "" : `?revision=${r.id}`}`} className={actStyle()}><Eye aria-hidden="true" />Open</Link>
        )}
        {ready && (!here || edits) ? <Act label={here ? "Compare with your edits" : `Compare with r${revision.revision_number}`} icon={<Diff />} onClick={() => void comparison.open(r)} /> : null}
        {editable && ready && !current ? <Act label="Make current" icon={<History />} pressed={asking} disabled={busy} onClick={() => setAsking(!asking)} /> : null}
        {r.source_file ? <a href={client.files.downloadUrl(r.source_file.id)} download className={actStyle()}><Download aria-hidden="true" />Download</a> : null}
      </div>
      {asking ? (
        <div role="group" aria-label="Make current" className="flex flex-wrap items-baseline gap-x-3 px-3 pb-1.5">
          <p className="w-full leading-relaxed text-muted">
            The design goes on from r{r.revision_number}. Nothing is deleted: r{now?.revision_number} stays in this list{edits ? `, and so ${edits === 1 ? "does your unsaved edit" : `do your ${edits} unsaved edits`} to r${revision.revision_number}` : ""}.
          </p>
          <button type="button" autoFocus disabled={busy} onClick={() => void restore()} className="text-accent hover:underline disabled:text-subtle">Make r{r.revision_number} current</button>
          <button type="button" onClick={() => setAsking(false)} className="text-muted hover:text-foreground">Cancel</button>
        </div>
      ) : null}
      {error ? <p role="alert" className="px-3 pb-1 text-danger">{error}</p> : null}
      <dl>
        <TextField
          label="Name" value={r.name ?? ""} shown={r.name ?? "None"} placeholder="None" editable={editable} mono={false}
          check={(t) => (t.length > MAX_NAME ? `A name can have up to ${MAX_NAME} characters.` : null)} onCommit={(name) => void rename(name)}
        />
        <Prop label="Made from" mono={false} value={from ? `r${from.from}: ${from.title}` : `Uploaded${r.source_file ? ` as ${r.source_file.original_filename}` : ""}`} />
        <Prop label="By" mono={false} value={[r.created_by?.display_name, formatDateTime(r.created_at)].filter(Boolean).join(", ")} />
        {ready ? (
          <>
            {says ? <Prop label="KiCad" mono={false} value={says.text} /> : <Prop label="Format" mono={false} value={r.format_name} />}
            {findings === undefined ? null : <Prop label="Checks" mono={false} value={findings === null ? "Not analysed yet" : `${plural(findings, "finding")} in the last analysis`} />}
            <Prop
              label="On the board" mono={false}
              value={([["component_count", "part"], ["track_count", "track"], ["via_count", "via"], ["zone_count", "zone"], ["copper_layer_count", "copper layer"]] as const).map(([k, one]) => plural(counts[k] ?? 0, one)).join(", ")}
            />
          </>
        ) : (
          <Prop label="State" mono={false} value={r.status === "failed" ? `VIA couldn't read it. ${r.error_message ?? ""}` : "VIA is reading it."} />
        )}
      </dl>
      {r.conversion?.notes.length ? (
        <section aria-label="Different from the original" className="px-3 pt-1.5">
          <p className="text-muted">Different from the {r.conversion.from_format}:</p>
          <ul className="list-disc space-y-0.5 pt-0.5 pl-4 leading-relaxed">{r.conversion.notes.map((n, i) => <li key={i}>{n.message}</li>)}</ul>
        </section>
      ) : null}
    </article>
  );
}
