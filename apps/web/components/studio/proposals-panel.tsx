"use client";

/** What VIA's optimizer proposes for the board, beside the proposal that is open. Its changes are only made once the person takes them. */

import type { CandidateValidation, Proposal, ProposedChange } from "@via/types";
import { cn, Spinner } from "@via/ui";
import { AlertTriangle, Bot, CircleCheck, CircleX, Eye, Lightbulb, SlidersHorizontal, X } from "lucide-react";
import { useState } from "react";

import { Check, GoalsForm } from "@/components/analysis/optimize-options";
import { CHANGE_KIND_LABEL, describeChange, formatDelta, formatMetric, metricLabel } from "@/lib/findings";
import { exists } from "@/lib/studio/scene";

import { useStore, useStudio } from "./context";
import { Note, Part, plural, Row, VirtualList } from "./parts";
import { TakeButton } from "./preview-bar";
import { Act } from "./route-options";

/** What VIA's checks say about a board with all changes of a proposal. "Passed" is not "verified". */
const STATUS: Record<CandidateValidation["status"], { label: string; tone: string; Icon: typeof X; hint: string }> = {
  passed: { label: "Passed checks", tone: "text-success", Icon: CircleCheck, hint: "VIA ran its own checks on the changed board and found no new problem. KiCad's design rules haven't been checked." },
  requires_rerouting: { label: "Needs routing", tone: "text-warning", Icon: AlertTriangle, hint: "It moves parts that have tracks. Those have to be looked after before VIA can say whether the board is right." },
  manual: { label: "Partly by hand", tone: "text-warning", Icon: AlertTriangle, hint: "Some of its changes can only be made by hand." },
  unverified: { label: "Can't be checked", tone: "text-warning", Icon: AlertTriangle, hint: "It depends on a requirement that VIA can't check." },
  failed: { label: "Failed checks", tone: "text-danger", Icon: CircleX, hint: "It breaks a constraint, or VIA's own checks found a new problem on the changed board." },
};
const MAX_PROBLEMS = 6;

/** Measures that would be different. Lower is better for all of them. */
const measures = ({ metrics_before: was, metrics_after: now }: Proposal) =>
  Object.keys(was).flatMap((key) => {
    const [a, b] = [was[key], now[key]];
    return typeof a === "number" && typeof b === "number" && a !== b ? [{ key, was: a, now: b, delta: b - a }] : [];
  });

export function ProposalsPanel() {
  const { proposals, readOnly } = useStudio(); // which also says when the board changes
  const { running, problem, result } = useStore(proposals);
  const [setting, setSetting] = useState(false);
  if (readOnly) return <Note>{readOnly} Improvements are proposed for a board that you can edit.</Note>;
  const form = setting || !result;
  const ask = async () => {
    if (await proposals.run()) setSetting(false);
  };
  return (
    <>
      <div className="flex h-8 shrink-0 items-center gap-2 border-b border-border px-1.5 text-xs whitespace-nowrap">
        <Act label={result ? "Propose again" : "Propose improvements"} icon={<Lightbulb />} disabled={running} onClick={() => void ask()} />
        {result ? <Act label="Goals" icon={<SlidersHorizontal />} pressed={form} onClick={() => setSetting(!form)} /> : null}
        <span role="status" className="flex min-w-0 flex-1 items-center gap-1.5 px-1.5 text-muted">
          {running ? (
            <><Spinner label="" /> Looking for improvements</>
          ) : problem ? (
            <><AlertTriangle className="size-3.5 shrink-0 text-warning" aria-hidden="true" /><span className="truncate" title={problem}>{problem}</span></>
          ) : result && !proposals.current ? (
            <><AlertTriangle className="size-3.5 shrink-0 text-warning" aria-hidden="true" /> From before your last edits</>
          ) : result ? (
            plural(result.candidates.length, "proposal")
          ) : null}
        </span>
      </div>
      {form ? <Goals /> : <Result />}
    </>
  );
}

/** What to look for. Kept when another tab is opened. */
function Goals() {
  const { proposals } = useStudio();
  const { goals, onlySelected } = useStore(proposals);
  return (
    // The form is the design page's, in the size of the text here.
    <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 py-2 text-xs [&_input:not([type=checkbox])]:h-7 [&_input:not([type=checkbox])]:text-xs [&_label]:text-xs [&_summary]:text-xs">
      <p className="max-w-3xl leading-relaxed text-muted">VIA works out changes for the board as it is on the screen, with your unsaved edits, and checks the result. You see each proposal on the board first. Nothing is changed until you take it.</p>
      <GoalsForm value={goals} onChange={(next) => proposals.wish({ goals: next })} />
      <Check label="Only the selected parts may move" checked={onlySelected} onChange={(v) => proposals.wish({ onlySelected: v })} />
    </div>
  );
}

function Result() {
  const { proposals } = useStudio();
  const { result, open, rejected, without } = useStore(proposals);
  const all = result!.candidates;
  const wanted = (p: Proposal) => !rejected.has(p.candidate_hash);
  const rows = [...all.filter(wanted), ...all.filter((p) => !wanted(p))].flatMap((p): (Proposal | ProposedChange)[] => (p === open ? [p, ...p.changes] : [p]));
  return (
    <div className="flex min-h-0 flex-1 max-md:flex-col">
      <div className="@container flex min-h-0 min-w-0 flex-1 flex-col">
        <VirtualList
          items={rows}
          label="Proposals"
          empty="VIA found nothing to improve for these goals."
          render={(row) => ("candidate_hash" in row ? <ProposalRow p={row} /> : <Change ch={row} out={without.has(row)} />)}
        />
      </div>
      <div className="min-h-0 w-2/5 min-w-64 overflow-y-auto border-l border-border text-xs max-md:w-full max-md:flex-1 max-md:border-t max-md:border-l-0">
        {open ? <Details key={open.key} p={open} /> : <About />}
      </div>
    </div>
  );
}

function ProposalRow({ p }: { p: Proposal }) {
  const { proposals } = useStudio();
  const { open, rejected } = useStore(proposals);
  const { label, tone, Icon, hint } = STATUS[p.validation.status];
  const [gain] = measures(p).filter((m) => m.delta < 0);
  const no = rejected.has(p.candidate_hash);
  return (
    <Row selected={p === open} onClick={() => proposals.show(p === open ? null : p)}>
      <span title={hint} className={cn("flex w-30 shrink-0 items-center gap-1.5", no ? "text-muted" : tone)}><Icon className="size-3.5 shrink-0" aria-hidden="true" />{label}</span>
      <span className={cn("min-w-0 flex-1 truncate", no && "text-muted")} title={p.summary}>{p.title}</span>
      {proposals.isTaken(p) ? <span className="shrink-0">Taken</span> : no ? <span className="shrink-0 text-muted">Rejected</span> : null}
      {gain ? <span className="hidden shrink-0 text-muted tabular-nums @2xl:inline">{metricLabel(gain.key)} {formatDelta(gain.key, gain.delta)}</span> : null}
      <span className="shrink-0 text-subtle tabular-nums">{plural(p.changes.length, "change")}</span>
    </Row>
  );
}

/** One change of the open proposal. It can be left out. */
function Change({ ch, out }: { ch: ProposedChange; out: boolean }) {
  const { proposals, controller: { live, scene }, controller } = useStudio();
  const name = ch.target.label ?? ch.target.id;
  const what = `${CHANGE_KIND_LABEL[ch.kind] ?? ch.kind} ${name}`;
  const i = live.find(ch.edits[0]?.target.id ?? ch.target.id);
  const text = (
    <>
      <span className="w-28 shrink-0 truncate text-muted">{CHANGE_KIND_LABEL[ch.kind] ?? ch.kind}</span>
      <span className="max-w-32 min-w-12 shrink-0 truncate font-mono">{name}</span>
      <span className="min-w-0 flex-1 truncate text-muted" title={ch.reason}>{ch.blocked ? `Only by hand: ${ch.blocked}` : describeChange(ch.kind, ch.before, ch.after)}</span>
    </>
  );
  const row = "flex h-full min-w-0 flex-1 items-center gap-2 pr-3 text-left text-xs";
  return (
    <div className={cn("flex h-full items-center gap-2 pl-8", (out || ch.blocked) && "text-subtle")}>
      <input type="checkbox" aria-label={what} checked={!out && !ch.blocked} disabled={ch.blocked !== null || !proposals.current} onChange={(e) => proposals.leaveOut([ch], !e.target.checked)} className="shrink-0 accent-[var(--color-accent)]" />
      {i !== undefined && exists(scene, i) ? <button type="button" onClick={() => controller.reveal([i])} className={cn(row, "hover:bg-surface-hover focus-visible:outline-offset-[-2px]")}>{text}</button> : <span className={row}>{text}</span>}
    </div>
  );
}

/** What the optimizer has to say about the board, and about what it found nothing for. */
function About() {
  const { proposals } = useStudio();
  const { candidates, notes } = useStore(proposals).result!;
  return (
    <div className="space-y-2 px-3 py-2 leading-relaxed text-muted">
      {candidates.length ? <p>Select a proposal to see it on the board. Nothing is changed until you take it.</p> : null}
      {notes.length ? <ul aria-label="Notes" className="space-y-1">{notes.map((n, i) => <li key={i}>{n}</li>)}</ul> : null}
    </div>
  );
}

/** The open proposal: what it would do, what it would cost, and what VIA's checks say about it. */
function Details({ p }: { p: Proposal }) {
  const { proposals, controller: { editor }, assistant, showAside } = useStudio();
  const { rejected, result } = useStore(proposals);
  const ask = () => {
    assistant.pick("proposal");
    showAside("assistant");
  };
  const { validation: v, score } = p;
  const no = rejected.has(p.candidate_hash);
  const taken = proposals.isTaken(p);
  const possible = p.changes.filter((ch) => !ch.blocked);
  const chosen = proposals.chosen(p);
  const different = measures(p);
  const facts = [STATUS[v.status].label, p.pareto && result!.candidates.length > 1 ? "No other proposal is better in every measure" : null, score?.rank ? `Preference ${score.rank}` : null, taken ? "Taken" : no ? "Rejected" : null].filter(Boolean);
  const objection = proposals.objection(p) ?? (possible.length ? null : "All of its changes can only be made by hand.");
  return (
    <article aria-label="Proposal" className="space-y-2.5 px-3 py-2 leading-relaxed">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <h3 className="font-medium break-words">{p.title}</h3>
          <p className="text-muted">{facts.join(". ")}.</p>
        </div>
        <button type="button" aria-label="Close the proposal" onClick={() => proposals.show(null)} className="rounded-[4px] p-0.5 text-muted hover:bg-surface-hover hover:text-foreground"><X className="size-3.5" /></button>
      </div>
      <p>{p.summary}</p>
      {taken ? null : (
        <div className="-mx-1.5 flex flex-wrap items-center gap-1">
          {editor.preview ? <TakeButton /> : <Act label="Show on the board" icon={<Eye />} disabled={!proposals.current || !chosen.length} onClick={proposals.look} />}
          {no ? <Act label="Consider again" onClick={() => proposals.reject(p, false)} /> : <Act label="Reject" onClick={() => proposals.reject(p, true)} />}
          <Act label="Ask about it" icon={<Bot />} onClick={ask} />
          {possible.length > 1 ? (
            <span className="ml-auto flex items-center text-muted tabular-nums">
              {chosen.length} of {possible.length}
              <Act label="All" disabled={chosen.length === possible.length} onClick={() => proposals.leaveOut(possible, false)} />
              <Act label="None" disabled={!chosen.length} onClick={() => proposals.leaveOut(possible, true)} />
            </span>
          ) : null}
        </div>
      )}
      {objection ? <p className="text-muted">{objection}</p> : proposals.current || taken ? null : <p className="text-muted">It is for the board as it was before your last edits. Undo them, or let VIA propose again.</p>}
      {different.length ? (
        <Part title={chosen.length < p.changes.length ? "Measured with all of its changes" : "Measured"}>
          <table className="w-full tabular-nums">
            <thead className="sr-only"><tr><th>Measure</th><th>Now</th><th>Proposed</th><th>Difference</th></tr></thead>
            <tbody>
              {different.map((m) => (
                <tr key={m.key}>
                  <td className="pr-2 text-muted">{metricLabel(m.key)}</td>
                  <td className="pr-2 font-mono whitespace-nowrap">{formatMetric(m.key, m.was)} → {formatMetric(m.key, m.now)}</td>
                  <td className={cn("text-right font-mono whitespace-nowrap", m.delta > 0 && "text-warning")}>{formatDelta(m.key, m.delta)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Part>
      ) : null}
      <Checked v={v} />
      {p.trade_offs.length ? <Lines title="Trade-offs" items={p.trade_offs} /> : null}
      {p.limitations.length ? <Lines title="Limits of this proposal" items={p.limitations} /> : null}
      <p className="text-muted">Worked out by <span className="font-mono">{p.algorithm} {p.algorithm_version}</span>. The same board and goals give the same proposal.</p>
    </article>
  );
}

const Lines = ({ title, items }: { title: string; items: readonly string[] }) => (
  <Part title={title}><ul className="list-disc space-y-0.5 pl-4">{items.map((t, i) => <li key={i}>{t}</li>)}</ul></Part>
);

/** What VIA's checks found on the changed board. */
function Checked({ v }: { v: CandidateValidation }) {
  const [all, setAll] = useState(false);
  const problems = [...v.constraint_violations, ...v.new_problems];
  if (!problems.length) return null;
  return (
    <Part title={v.status === "requires_rerouting" ? "What VIA's checks find while the tracks stay where they are" : "What VIA's checks find"}>
      <ul className="list-disc space-y-0.5 pl-4">
        {(all ? problems : problems.slice(0, MAX_PROBLEMS)).map((t, i) => <li key={i}>{t}</li>)}
        {all || problems.length <= MAX_PROBLEMS ? null : <li className="list-none"><button type="button" onClick={() => setAll(true)} className="text-muted hover:text-foreground">and {problems.length - MAX_PROBLEMS} more</button></li>}
      </ul>
    </Part>
  );
}
