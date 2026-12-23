"use client";

/** What VIA's checks and KiCad's design rules found on the board, beside the finding that is open. */

import type { BoardCheck, BoardFinding, FindingDetail, Severity } from "@via/types";
import { cn, Spinner } from "@via/ui";
import { AlertTriangle, ChevronDown, ChevronRight, Info, ScanSearch, X } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useState } from "react";

import { Review } from "@/components/analysis/finding-parts";
import { groupFindings, ruleLabel } from "@/lib/finding-groups";
import { SOURCE_LABEL, VERIFICATION_LABEL } from "@/lib/findings";

import { useStore, useStudio } from "./context";
import { Note, Row, VirtualList } from "./parts";
import { Act } from "./route-options";

type Shown = "all" | "new" | "solved";

const TONE: Record<Severity, string> = { critical: "text-danger", high: "text-danger", medium: "text-warning", low: "text-muted", info: "text-muted" };
const MAX_OBJECTS = 12;

/** How bad it is, in words and not by colour alone. */
function Bad({ severity }: { severity: Severity }) {
  const Icon = severity === "low" || severity === "info" ? Info : AlertTriangle;
  return (
    <span className={cn("flex w-18 shrink-0 items-center gap-1.5", TONE[severity])}>
      <Icon className="size-3.5 shrink-0" aria-hidden="true" />
      {ruleLabel(severity)}
    </span>
  );
}

const checkName = (id: string) => (id === "kicad_drc" ? "KiCad's design rules" : ruleLabel(id));
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

export function ChecksPanel() {
  const { checks, sync } = useStudio(); // which also says when the board changes
  const { running, problem, result, open } = useStore(checks);
  const [choice, setShown] = useState<Shown>("all");
  const shown = result?.compared_with ? choice : "all";
  useEffect(() => void checks.load(), [checks]);

  const fresh = useMemo(() => result?.findings.filter((f) => f.new) ?? [], [result]);
  const found = shown === "solved" ? result?.resolved : shown === "new" ? fresh : result?.findings;
  const stale = result && !checks.current;
  return (
    <>
      <div className="flex h-8 shrink-0 items-center gap-2 border-b border-border px-1.5 text-xs whitespace-nowrap">
        {sync ? <Act label={result ? "Check again" : "Check the board"} keys="Shift+C" icon={<ScanSearch />} disabled={running} onClick={() => void checks.run()} /> : null}
        {result?.compared_with ? (
          <span role="group" aria-label="Findings shown" className="flex">
            <Act label={`All ${result.findings.length}`} pressed={shown === "all"} onClick={() => setShown("all")} />
            <Act label={`New ${fresh.length}`} pressed={shown === "new"} onClick={() => setShown("new")} />
            <Act label={`Solved ${result.resolved.length}`} pressed={shown === "solved"} onClick={() => setShown("solved")} />
          </span>
        ) : null}
        <span role="status" className="flex min-w-0 flex-1 items-center gap-1.5 px-1.5 text-muted">
          {running ? (
            <><Spinner label="" /> Checking the board</>
          ) : problem ? (
            <><AlertTriangle className="size-3.5 shrink-0 text-warning" aria-hidden="true" /><span className="truncate" title={problem}>{problem}</span></>
          ) : stale ? (
            <><AlertTriangle className="size-3.5 shrink-0 text-warning" aria-hidden="true" /> From before your last edits</>
          ) : result ? (
            plural(result.findings.length, "finding")
          ) : null}
        </span>
      </div>
      {result ? (
        <div className="flex min-h-0 flex-1 max-md:flex-col">
          <Findings key={shown} items={found!} empty={shown === "new" ? "Your edits have brought no new finding." : shown === "solved" ? "Your edits have solved none of the findings." : "The checks found nothing."} />
          <div className="min-h-0 w-2/5 min-w-64 overflow-y-auto border-l border-border text-xs max-md:w-full max-md:flex-1 max-md:border-t max-md:border-l-0">
            {open ? <Finding key={open.id} f={open} solved={result.resolved.includes(open)} /> : <About result={result} />}
          </div>
        </div>
      ) : running ? null : sync ? (
        <Note>This board hasn&apos;t been checked yet. VIA&apos;s own checks and KiCad&apos;s design rules run on the board as it is on the screen, with your unsaved edits.</Note>
      ) : (
        <Note>Nobody has checked this revision yet. Only people who can edit the project can do that.</Note>
      )}
    </>
  );
}

/** By rule: findings of one rule are one problem seen in several places. Those that somebody has decided about come last. */
function Findings({ items, empty }: { items: readonly BoardFinding[]; empty: string }) {
  const { checks } = useStudio();
  const { open } = useStore(checks);
  const groups = useMemo(() => groupFindings([...items.filter((f) => f.status === "open"), ...items.filter((f) => f.status !== "open")]), [items]);
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(new Set());
  const rows = groups.flatMap((g) => (g.items.length === 1 ? g.items : unfolded.has(g.rule) || g.items.some((f) => f.id === open?.id) ? [g, ...g.items] : [g]));
  const toggle = (rule: string) => {
    if (open && groups.find((g) => g.rule === rule)?.items.some((f) => f.id === open.id)) checks.show(null);
    setUnfolded((was) => {
      const now = new Set(was);
      if (!now.delete(rule)) now.add(rule);
      return now;
    });
  };
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <VirtualList
        items={rows}
        label="Findings"
        empty={empty}
        render={(row, i) => {
          if ("items" in row) {
            const isOpen = rows[i + 1] === row.items[0];
            return (
              <button type="button" aria-expanded={isOpen} onClick={() => toggle(row.rule)} className="flex h-full w-full items-center gap-2 px-3 text-left text-xs hover:bg-surface-hover focus-visible:outline-offset-[-2px]">
                {isOpen ? <ChevronDown className="size-3.5 shrink-0 text-subtle" aria-hidden="true" /> : <ChevronRight className="size-3.5 shrink-0 text-subtle" aria-hidden="true" />}
                <Bad severity={row.severity} />
                <span className="min-w-0 flex-1 truncate">{row.title}</span>
                <span className="shrink-0 text-subtle tabular-nums">{row.items.length}</span>
              </button>
            );
          }
          const alone = groups.some((g) => g.items.length === 1 && g.items[0] === row);
          return (
            <Row selected={open?.id === row.id} onClick={() => checks.show(row)}>
              <span className="w-3.5 shrink-0" />
              {alone ? <Bad severity={row.severity} /> : <span className="w-18 shrink-0" />}
              <span className={cn("min-w-0 flex-1 truncate", row.status !== "open" && "text-muted")} title={row.description}>{alone ? `${row.title}. ${row.description}` : row.description}</span>
              {row.new ? <span className="shrink-0">New</span> : null}
              {row.status !== "open" ? <span className="shrink-0 text-muted">{ruleLabel(row.status)}</span> : null}
              <span className="shrink-0 text-subtle">{SOURCE_LABEL[row.source]}</span>
            </Row>
          );
        }}
      />
    </div>
  );
}

/** What was checked, what it was compared with, and what couldn't be checked. */
function About({ result }: { result: BoardCheck }) {
  const { checks, revision } = useStudio();
  const { compared_with: base, zones } = result;
  const { cursor } = checks.about;
  const of = `r${revision.revision_number}`;
  const missed = result.checks.filter((c) => c.status !== "ok");
  return (
    <div className="space-y-2 px-3 py-2 leading-relaxed text-muted">
      <p>
        {cursor ? `${of} with ${plural(cursor, "unsaved edit")}. ` : `The stored analysis of ${of}. `}
        {!cursor ? null : base ? `Compared with the analysis of ${of}. ` : `Nothing to compare it with, because ${of} itself hasn't been analysed the same way. `}
        {zones ? (zones.filled ? `KiCad ${zones.kicad_version} filled the zones first${zones.rules === "defaults" ? ", with its default clearances, because the board came without its project" : ""}.` : `The zones count with the copper they have in the file. ${zones.message ?? ""}`) : null}
      </p>
      <p>{result.findings.length ? "Select a finding to see its evidence here and its place on the board." : null}</p>
      {missed.length ? (
        <ul aria-label="Checks that didn't run" className="space-y-1">
          {missed.map((c) => <li key={c.check_id}><span className="text-foreground">{checkName(c.check_id)}</span> {c.status === "error" ? "failed" : "didn't run"}{c.message ? `: ${c.message}` : "."}</li>)}
        </ul>
      ) : null}
    </div>
  );
}

const Part = ({ title, children }: { title: string; children: ReactNode }) => (
  <section>
    <h4 className="mb-0.5 text-muted">{title}</h4>
    {children}
  </section>
);

/** One finding with its evidence. */
function Finding({ f, solved }: { f: BoardFinding; solved: boolean }) {
  const { checks, sync } = useStudio();
  const decided = (d: FindingDetail) => checks.decided(f.id, d);
  const facts = [ruleLabel(f.severity), SOURCE_LABEL[f.source], VERIFICATION_LABEL[f.verification], f.new ? "New" : null, solved ? "Solved by your edits" : null, f.status === "open" ? null : ruleLabel(f.status)].filter(Boolean);
  return (
    <article aria-label="Finding" className="space-y-2.5 px-3 py-2 leading-relaxed">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <h3 className="font-medium break-words">{f.title}</h3>
          <p className="text-muted">{facts.join(", ")}</p>
        </div>
        <button type="button" aria-label="Close the finding" onClick={() => checks.show(null)} className="rounded-[4px] p-0.5 text-muted hover:bg-surface-hover hover:text-foreground"><X className="size-3.5" /></button>
      </div>
      <p>{f.description}</p>
      {f.explanation ? <p className="text-muted">{f.explanation}</p> : null}
      {f.evidence.length ? (
        <Part title="Measured">
          <dl className="grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-3">
            {f.evidence.map((e, i) => (
              <div key={i} className="contents">
                <dt className="text-muted">{e.label}</dt>
                <dd className="font-mono break-words tabular-nums">{e.value}{e.expected ? <span className="text-muted"> (expected {e.expected})</span> : null}</dd>
              </div>
            ))}
          </dl>
        </Part>
      ) : null}
      {f.suggested_resolution ? <Part title="What to do"><p>{f.suggested_resolution}</p></Part> : null}
      {f.objects.length ? <Part title="What it is about"><Objects f={f} /></Part> : null}
      <p className="text-muted">Found by <span className="font-mono">{f.check_id}</span>, rule <span className="font-mono">{f.rule}</span>.{f.status_reason ? ` ${ruleLabel(f.status)}: ${f.status_reason}` : ""}</p>
      {!sync || solved ? null : f.stored_id ? <Review finding={{ id: f.stored_id, status: f.status }} onDone={decided} /> : <p className="text-muted">It isn&apos;t in the analysis of the saved revision. Once the board is saved and analysed, it can be marked as reviewed or dismissed.</p>}
    </article>
  );
}

/** Its objects, each a way to select it on the board. */
function Objects({ f }: { f: BoardFinding }) {
  const { checks, controller } = useStudio();
  const [all, setAll] = useState(false);
  const items = all ? f.objects : f.objects.slice(0, MAX_OBJECTS);
  return (
    <ul className="flex flex-wrap gap-x-2.5 gap-y-0.5">
      {items.map((o, k) => {
        const label = o.label || o.id;
        const i = checks.objectOf(o);
        const net = o.kind === "net" ? controller.scene.nets.findIndex((n) => n.name === o.id) : -1;
        const go = i !== null ? () => controller.reveal([i]) : net >= 0 ? () => controller.highlightNet(net, true) : null;
        const gone = !go && o.kind !== "outline" && o.kind !== "layer";
        return (
          <li key={k} className="font-mono">
            {go ? <button type="button" onClick={go} className="text-left break-all text-accent hover:underline">{label}</button> : <span className={gone ? "text-subtle line-through" : ""} title={gone ? "It isn't on the board any more." : undefined}>{label}</span>}
          </li>
        );
      })}
      {f.objects.length > items.length ? <li><button type="button" onClick={() => setAll(true)} className="text-muted hover:text-foreground">and {f.objects.length - items.length} more</button></li> : null}
    </ul>
  );
}
