"use client";

/** What VIA Learn knows about things like the one that is selected. */

import { Input, Spinner } from "@via/ui";
import Link from "next/link";
import { useState } from "react";

import { useApi } from "@/components/api-context";
import { EntryCard } from "@/components/learn/entry-card";
import { errorMessage } from "@/lib/errors";
import { useAsync } from "@/lib/use-async";

import { Subjects } from "./assistant-panel";
import { useStudio } from "./context";
import { Note } from "./parts";
import { Act } from "./route-options";

const MOST = 10;

export function LearnPanel() {
  const { assistant } = useStudio();
  const words = assistant.words(assistant.subject);
  return (
    <>
      <Subjects />
      <Library key={words} words={words} />
    </>
  );
}

/** Starts with what fits the subject. Only VIA's own library is searched, and only for the words in the field. */
function Library({ words }: { words: string }) {
  const client = useApi();
  const [q, setQ] = useState(words);
  const found = useAsync((s) => client.learn.search({ q: q || undefined, limit: MOST }, s), [client, q]);
  const { data } = found;
  return (
    <div className="min-h-0 flex-1 overflow-y-auto text-xs leading-relaxed">
      <form role="search" className="space-y-1 border-b border-border px-3 py-2" onSubmit={(e) => { e.preventDefault(); setQ(String(new FormData(e.currentTarget).get("q")).trim()); }}>
        <Input type="search" name="q" aria-label="Search VIA Learn" placeholder="Search VIA Learn" defaultValue={words} className="h-7 text-xs" />
        <p role="status" className="text-muted">
          {found.loading ? "Searching" : !data ? null : !data.total ? "Nothing found." : data.total > data.items.length ? `The best ${data.items.length} of ${data.total} entries.` : `${data.total} ${data.total === 1 ? "entry" : "entries"}.`}{" "}
          <Link href={`/learn${q ? `?q=${encodeURIComponent(q)}` : ""}`} target="_blank" className="text-accent hover:underline">Open VIA Learn</Link>
        </p>
      </form>
      {found.error ? (
        <><Note>{errorMessage(found.error)}</Note><div className="px-1.5"><Act label="Try again" onClick={found.reload} /></div></>
      ) : !data ? (
        <div className="p-3"><Spinner label="Searching VIA Learn" /></div>
      ) : data.items.length ? (
        <ul aria-label="Knowledge" className="divide-y divide-border [&>li]:px-3 [&>li]:py-2 [&>li]:text-xs">{data.items.map((e) => <EntryCard key={e.id} entry={e} />)}</ul>
      ) : (
        <Note>{q ? "Try other words, or fewer. " : "The library is empty. "}Only approved contributions are in VIA Learn. Nothing from your boards is added on its own.</Note>
      )}
    </div>
  );
}
