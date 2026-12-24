"use client";

/** What is different between the board on the screen and another version of it, beside the difference that is open. */

import { Spinner } from "@via/ui";
import { AlertTriangle, ArrowLeft, Minus, PencilLine, Plus, X } from "lucide-react";

import { type Difference, said } from "@/lib/studio/compare";

import { useStore, useStudio } from "./context";
import { Note, Part, plural, Row, Split, VirtualList } from "./parts";
import { Act } from "./route-options";

const HOW = { added: { label: "Added", Icon: Plus }, removed: { label: "Removed", Icon: Minus }, changed: { label: "Changed", Icon: PencilLine } };
const KINDS: Record<Difference["kind"], string> = { board: "Board", layer: "Layer", part: "Part", copper: "Net", zone: "Zone", drawings: "Drawings", text: "Text" };

export function DifferencesPanel() {
  const { comparison } = useStudio();
  const { with: other, loading, problem, rows, open } = useStore(comparison);
  const { older, newer } = comparison.names;
  return (
    <>
      <div className="flex h-8 shrink-0 items-center gap-2 border-b border-border px-1.5 text-xs whitespace-nowrap">
        <Act label="Versions" icon={<ArrowLeft />} onClick={comparison.close} />
        <span role="status" className="flex min-w-0 flex-1 items-center gap-1.5 px-1.5 text-muted">
          {loading ? <><Spinner label="" /> Loading r{other?.revision_number}</> : rows ? `${rows.length ? plural(rows.length, "difference") : "No difference"} between ${older} and ${newer}` : null}
        </span>
      </div>
      {problem ? (
        <Note>{problem} <button type="button" onClick={() => void comparison.open(other!)} className="text-accent hover:underline">Try again</button></Note>
      ) : !rows ? null : (
        <Split list={<VirtualList items={rows} label="Differences" empty="VIA reads both boards the same." render={(d) => <DifferenceRow d={d} selected={d === open} />} />}>
          {open ? <Details key={`${open.kind} ${open.name}`} d={open} /> : <About any={rows.length > 0} />}
        </Split>
      )}
    </>
  );
}

function DifferenceRow({ d, selected }: { d: Difference; selected: boolean }) {
  const { comparison, state: { units } } = useStudio();
  const { label, Icon } = HOW[d.how];
  const note = d.note(units);
  return (
    <Row selected={selected} onClick={() => comparison.pick(selected ? null : d)}>
      <span className="flex w-20 shrink-0 items-center gap-1.5"><Icon className="size-3.5 shrink-0 text-subtle" aria-hidden="true" />{label}</span>
      <span className="w-16 shrink-0 text-muted">{KINDS[d.kind]}</span>
      <span className="w-28 shrink-0 truncate font-mono" title={d.name}>{d.kind === "board" ? "" : d.name}</span>
      <span className="min-w-0 flex-1 truncate text-muted" title={note}>{note}</span>
    </Row>
  );
}

function About({ any }: { any: boolean }) {
  const { comparison } = useStudio();
  return (
    <div className="space-y-2 px-3 py-2 leading-relaxed text-muted">
      {any ? <p>Select a difference to see it on the board.</p> : null}
      <p>Design rules, net classes and the copper that KiCad has filled zones with aren&apos;t compared.</p>
      {comparison.uneven ? (
        <p className="flex items-start gap-1.5"><AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden="true" />An older version of VIA has read one of the two files. Some differences may only be what it didn&apos;t read then.</p>
      ) : null}
    </div>
  );
}

/** What it was and what it is now. Of many small things together, first what was done and then what it adds up to. */
function Details({ d }: { d: Difference }) {
  const { comparison, state: { units } } = useStudio();
  const { older, newer } = comparison.names;
  const many = d.kind === "copper" || d.kind === "drawings";
  const columns = d.how === "added" ? [newer] : d.how === "removed" ? [older] : [older, newer];
  const table = d.facts.length ? (
    <table className="w-full table-fixed">
      <thead>
        <tr className="text-left text-muted">
          <th scope="col" className="w-22 pr-3 font-normal"><span className="sr-only">What</span></th>
          {columns.map((c) => <th key={c} scope="col" className="pr-3 font-normal">{c}</th>)}
        </tr>
      </thead>
      <tbody>
        {d.facts.map((f) => {
          const [was, now] = said(f, units);
          return (
            <tr key={f.what} className="align-baseline">
              <th scope="row" className="pr-3 text-left font-normal break-words text-muted">{f.what}</th>
              {(d.how === "added" ? [f.now!(units)] : d.how === "removed" ? [was] : [was, now]).map((text, i) => <td key={i} className="pr-3 font-mono break-words">{text}</td>)}
            </tr>
          );
        })}
      </tbody>
    </table>
  ) : null;
  return (
    <article aria-label="Difference" className="space-y-2 px-3 py-2 leading-relaxed">
      <div className="flex items-start gap-2">
        <h3 className="min-w-0 flex-1 font-medium break-words">{KINDS[d.kind]} {d.kind === "board" ? "" : <span className="font-mono">{d.name}</span>}</h3>
        <button type="button" aria-label="Close the difference" onClick={() => comparison.pick(null)} className="rounded-[4px] p-0.5 text-muted hover:bg-surface-hover hover:text-foreground"><X className="size-3.5" /></button>
      </div>
      {many ? <p>{d.note(units)}.</p> : null}
      {table && many ? <Part title={d.kind === "copper" ? "The whole net" : "The whole layer"}>{table}</Part> : table}
    </article>
  );
}
