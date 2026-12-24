"use client";

import type { EditRemark } from "@via/types";
import { AlertTriangle, Info } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";

import type { Leftover } from "@/lib/studio/leftovers";
import { plural, targetName } from "@/lib/studio/words";

import { useStore, useStudio, useSync } from "./context";

/** More than anybody reads. The list scrolls. */
const MAX_REMARKS = 200;

/** What the person has to know or decide about their edits, under the toolbar. */
export function Notices() {
  const { sync, leftovers, readOnly, project, design, revision, openCurrent } = useStudio();
  const { store, problem, failure } = useSync();
  const { list, busy, problem: left, brought } = useStore(leftovers);
  const studio = `/projects/${project.id}/designs/${design.id}/studio`;
  return (
    <>
      {problem ? (
        <Notice warning>
          <p>{problem}</p>
          {store === "conflict" ? <Action onClick={() => void sync?.keepMine()}>The ones on this screen</Action> : null}
          {store === "conflict" ? <Action onClick={() => void sync?.takeTheirs()}>The other ones</Action> : null}
          {store === "outdated" ? <Action onClick={() => openCurrent()}>Open the newest revision</Action> : null}
          {store === "stopped" ? <Action onClick={() => void sync?.keepMine()}>Try again</Action> : null}
        </Notice>
      ) : null}
      {failure ? (
        <Notice warning>
          <div className="min-w-0">
            <p>Not saved. {failure.message} Your edits are still here.</p>
            <Remarks of={failure.refused} />
          </div>
          {failure.outdated ? <Action onClick={() => openCurrent()}>Open the newest revision</Action> : null}
          <Action onClick={() => sync?.dismissFailure()}>Dismiss</Action>
        </Notice>
      ) : null}
      {brought ? (
        <Notice warning>
          <div className="min-w-0">
            <p>
              {!brought.some ? `None of your edits to r${brought.number} fit this board:`
                : `Your edits to r${brought.number} are on this board now, as one step${brought.refused.length ? ", except for these:" : "."}`}
            </p>
            <Remarks of={brought.refused} />
            {brought.notes.length ? <p>Worth a second look:</p> : null}
            <Remarks of={brought.notes} />
          </div>
          <Action onClick={leftovers.dismiss}>Dismiss</Action>
        </Notice>
      ) : null}
      {left ? <Notice warning><p>{left}</p></Notice> : null}
      {list.map((l) => {
        const them = (l.unfit ?? l.stored + l.here) === 1 ? "it" : "them";
        return (
          <Notice key={l.revisionId}>
            <p>{leftoverIs(l, l.revisionId === revision.id)}</p>
            {busy === l.revisionId ? <span role="status" className="shrink-0 text-muted">Bringing {them} here</span>
              : readOnly === null && !l.unfit ? <Action onClick={() => void leftovers.bring(l)}>Bring {them} to r{revision.revision_number}</Action> : null}
            {l.stored ? <Link href={`${studio}?revision=${l.revisionId}`} className="shrink-0 text-accent hover:underline">Open r{l.number}</Link> : null}
            <Action onClick={() => void leftovers.discard(l)}>Discard {them}</Action>
          </Notice>
        );
      })}
    </>
  );
}

function leftoverIs({ number, stored, here, unfit }: Leftover, thisRevision: boolean): string {
  if (unfit) return `${plural(unfit, "edit")} to r${number} ${unfit === 1 ? "doesn't" : "don't"} fit this board.`;
  if (thisRevision) return `This browser has ${plural(here, "edit")} to r${number} that VIA didn't get. The board has been edited elsewhere since.`;
  if (!stored) return `You have ${plural(here, "unsaved edit")} to r${number}, in this browser only.`;
  return `You have ${plural(stored, "unsaved edit")} to r${number}${here ? `, and ${here} more in this browser only` : ""}.`;
}

/** What there is to say about some objects. The same about several with one name is said once. */
function Remarks({ of }: { of: readonly EditRemark[] }) {
  if (!of.length) return null;
  const said = new Map<string, { name: string; reason: string; times: number }>();
  for (const { target, reason } of of) {
    const name = targetName(target);
    const key = `${name}\n${reason}`;
    said.set(key, { name, reason, times: (said.get(key)?.times ?? 0) + 1 });
  }
  const all = [...said.values()];
  return (
    <ul className="max-h-24 overflow-y-auto text-muted">
      {all.slice(0, MAX_REMARKS).map(({ name, reason, times }) => (
        <li key={`${name} ${reason}`}><span className="font-mono">{name}</span>{times > 1 ? ` (${times})` : ""}: {reason}</li>
      ))}
      {all.length > MAX_REMARKS ? <li>and {all.length - MAX_REMARKS} more</li> : null}
    </ul>
  );
}

function Notice({ warning, children }: { warning?: boolean; children: ReactNode }) {
  return (
    <div role={warning ? "alert" : "status"} className="flex shrink-0 items-start gap-3 border-b border-border bg-surface-sunken px-3 py-1.5 text-xs">
      {warning ? <AlertTriangle className="mt-px size-3.5 shrink-0 text-warning" aria-hidden="true" /> : <Info className="mt-px size-3.5 shrink-0 text-subtle" aria-hidden="true" />}
      {children}
    </div>
  );
}

const Action = ({ onClick, children }: { onClick: () => void; children: ReactNode }) => (
  <button type="button" onClick={onClick} className="shrink-0 text-accent hover:underline">{children}</button>
);
