"use client";

import { AlertTriangle, Info } from "lucide-react";
import Link from "next/link";
import { type ReactNode, useState } from "react";

import { useApi } from "@/components/api-context";
import { errorMessage } from "@/lib/errors";

import { useStudio, useSync } from "./context";

const MAX_REASONS = 4;

/** What the person has to know or decide about their edits, under the toolbar. */
export function Notices() {
  const { sync, others, project, design, openCurrent } = useStudio();
  const { store, problem, failure } = useSync();
  const client = useApi();
  const [gone, setGone] = useState<readonly string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const studio = `/projects/${project.id}/designs/${design.id}/studio`;

  const discard = async (revisionId: string) => {
    try {
      await client.drafts.discard(design.id, revisionId);
      setGone((g) => [...g, revisionId]);
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    }
  };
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
          <div>
            <p>Not saved. {failure.message} Your edits are still here.</p>
            {failure.refused.length ? (
              <ul className="text-muted">
                {failure.refused.slice(0, MAX_REASONS).map((r, i) => <li key={i}><span className="font-mono">{r.target.label || r.target.id}</span>: {r.reason}</li>)}
                {failure.refused.length > MAX_REASONS ? <li>and {failure.refused.length - MAX_REASONS} more</li> : null}
              </ul>
            ) : null}
          </div>
          {failure.outdated ? <Action onClick={() => openCurrent()}>Open the newest revision</Action> : null}
          <Action onClick={() => sync?.dismissFailure()}>Dismiss</Action>
        </Notice>
      ) : null}
      {others.filter((o) => !gone.includes(o.revision_id)).map((o) => (
        <Notice key={o.revision_id}>
          <p>You have {o.edits} unsaved {o.edits === 1 ? "edit" : "edits"} to r{o.revision_number}.{error ? ` ${error}` : ""}</p>
          <Link href={`${studio}?revision=${o.revision_id}`} className="shrink-0 text-accent hover:underline">Open r{o.revision_number}</Link>
          <Action onClick={() => void discard(o.revision_id)}>Discard them</Action>
        </Notice>
      ))}
    </>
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
