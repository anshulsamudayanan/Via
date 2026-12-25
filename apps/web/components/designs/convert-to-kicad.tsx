"use client";

import { ApiError } from "@via/api-client";
import type { ParseWarning, Revision } from "@via/types";
import { Button, Dialog, DialogClose, DialogContent, DialogTrigger, ErrorState, Spinner } from "@via/ui";
import { ArrowRightLeft } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useApi } from "@/components/api-context";
import { errorMessage } from "@/lib/errors";
import { convertToKiCad } from "@/lib/revisions";

interface Props {
  /** The board of another tool. */
  revision: Pick<Revision, "id" | "revision_number" | "format_name">;
  /** The KiCad board is there: it is the design's current revision now. */
  onConverted: (made: Revision) => void;
}

/** A button that asks first, because the design goes on from another file then. */
export function ConvertToKiCad({ revision, onConverted }: Props) {
  const client = useApi();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const waiting = useRef<AbortController | null>(null);
  useEffect(() => () => waiting.current?.abort(), []);
  const was = `r${revision.revision_number}`;

  const convert = async () => {
    const ac = (waiting.current = new AbortController());
    setBusy(true);
    setError(null);
    try {
      const made = await convertToKiCad(client, revision.id, ac.signal);
      setOpen(false);
      onConverted(made);
    } catch (err) {
      if (ac.signal.aborted) return;
      setError(err instanceof ApiError || err instanceof Error ? errorMessage(err) : "The board couldn't be converted.");
    }
    setBusy(false);
  };

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!busy) { setOpen(next); setError(null); } }}>
      <DialogTrigger asChild>
        <Button size="sm"><ArrowRightLeft /> Convert to KiCad</Button>
      </DialogTrigger>
      <DialogContent
        title="Convert to KiCad"
        footer={
          <>
            <DialogClose asChild><Button disabled={busy}>Cancel</Button></DialogClose>
            <Button variant="primary" disabled={busy} onClick={() => void convert()}>{busy ? <Spinner label="" /> : null}{busy ? "Converting" : "Convert"}</Button>
          </>
        }
      >
        <div className="space-y-3 text-sm leading-relaxed text-muted">
          <p>VIA makes a KiCad board from {was} and saves it as the next revision. That one can be edited, optimized and checked with KiCad&apos;s own design rule check.</p>
          <p>Every part and track stays where it is. What KiCad can&apos;t take over, or holds differently, is listed on the new revision.</p>
          <p>{was} stays as it is, and you can go back to it. Changes to the KiCad board don&apos;t come back into the {revision.format_name}.</p>
          {busy ? <p role="status">This takes a few seconds, or up to a minute for a large board.</p> : null}
          {error ? <ErrorState title="The board wasn't converted" description={error} /> : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** What is different from the original, in the order in which the conversion says it. */
export function ConversionNotes({ notes }: { notes: readonly ParseWarning[] }) {
  return (
    <ul aria-label="Different from the original" className="divide-y divide-border text-sm">
      {notes.map((n, i) => <li key={i} className="px-4 py-1.5 text-muted">{n.message}</li>)}
    </ul>
  );
}
