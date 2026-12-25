"use client";

import type { FindingListItem } from "@via/types";
import { Badge, Button, ErrorState, Mono, Sheet, SheetContent, SheetClose, Skeleton } from "@via/ui";
import { ExternalLink, X } from "lucide-react";
import Link from "next/link";
import { useMemo } from "react";

import { useApi } from "@/components/api-context";
import { BoardViewer } from "@/components/viewer/board-viewer";
import { errorMessage } from "@/lib/errors";
import { findingHighlight, SOURCE_LABEL, severityTone, VERIFICATION_LABEL } from "@/lib/findings";
import { yShown } from "@/lib/pcb/coordinates";
import { useAsync } from "@/lib/use-async";

const mm = (n: number) => `${Number(n.toFixed(3))}`;

function Body({ item }: { item: FindingListItem }) {
  const client = useApi();
  const detail = useAsync((s) => client.analysis.finding(item.id, s), [client, item.id]);
  const f = detail.data;
  const highlight = useMemo(() => (f ? findingHighlight(f) : undefined), [f]);
  const rows = f?.region ? [f.region.bbox.min_y, f.region.bbox.max_y].map((y) => yShown(y, f.y_axis)) : [];
  const base = `/projects/${item.project.id}/designs/${item.design.id}`;
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto p-6">
      <header className="space-y-3 pr-8">
        <h2 className="text-lg leading-6 font-medium break-words">{item.title}</h2>
        <div className="flex flex-wrap gap-1.5">
          <Badge tone={severityTone(item.severity)} className="capitalize">{item.severity}</Badge>
          <Badge>{SOURCE_LABEL[item.source]}</Badge>
          <Badge tone={item.verification === "verified" ? "success" : "neutral"}>{VERIFICATION_LABEL[item.verification]}</Badge>
          {f ? <Badge>confidence {Math.round(f.confidence * 100)}%</Badge> : null}
          {item.status !== "open" ? <Badge>{item.status}</Badge> : null}
        </div>
        <p className="text-[13px] text-muted">
          {item.design.name} · {item.project.name} · <Mono>r{item.revision_number}</Mono> · rule <Mono>{item.rule}</Mono>
        </p>
      </header>

      {detail.error ? <ErrorState title="Couldn't load the finding" description={errorMessage(detail.error)} /> : !f ? <Skeleton className="h-48 w-full" /> : (
        <>
          <p className="text-sm">{f.description}</p>
          {f.explanation ? <p className="text-sm text-muted">{f.explanation}</p> : null}

          {f.evidence.length ? (
            <section aria-labelledby="ev">
              <h3 id="ev" className="mb-2 text-[13px] font-medium">Measured evidence</h3>
              <dl className="divide-y divide-border rounded-xl border border-border text-[13px]">
                {f.evidence.map((e, i) => (
                  <div key={i} className="flex justify-between gap-4 px-3 py-2">
                    <dt className="text-muted">{e.label}</dt>
                    <dd className="text-right font-mono">
                      {e.value}
                      {e.expected ? <span className="block text-xs text-muted">required {e.expected}</span> : null}
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
          ) : null}

          <section aria-labelledby="loc" className="space-y-2">
            <h3 id="loc" className="text-[13px] font-medium">Location</h3>
            {f.region ? (
              <p className="text-[13px] text-muted">
                <Mono>x {mm(f.region.bbox.min_x)} to {mm(f.region.bbox.max_x)} mm, y {mm(Math.min(...rows))} to {mm(Math.max(...rows))} mm</Mono>
                {f.region.layers.length ? <> on <Mono>{f.region.layers.join(", ")}</Mono></> : null}
              </p>
            ) : <p className="text-[13px] text-muted">This finding has no single location on the board.</p>}
            {f.components.length || f.nets.length ? (
              <div className="flex flex-wrap gap-1.5 text-xs">
                {f.components.map((c) => <Badge key={`c-${c}`}><Mono>{c}</Mono></Badge>)}
                {f.nets.map((n) => <Badge key={`n-${n}`}><Mono>{n}</Mono></Badge>)}
              </div>
            ) : null}
            <div className="h-72 overflow-hidden rounded-xl border border-border">
              <BoardViewer designId={item.design.id} revisionId={item.revision_id} designName={item.design.name} highlight={highlight} className="h-full" compact />
            </div>
          </section>

          {f.suggested_resolution ? (
            <section>
              <h3 className="mb-1 text-[13px] font-medium">Suggested resolution</h3>
              <p className="text-sm text-muted">{f.suggested_resolution}</p>
            </section>
          ) : null}
        </>
      )}

      <footer className="mt-auto flex flex-wrap gap-2 border-t border-border pt-4">
        <Button asChild size="sm">
          <Link href={`${base}?tab=analysis&revision=${item.revision_id}&finding=${item.id}`}>Open in design</Link>
        </Button>
        <Button asChild size="sm" variant="ghost">
          <Link href={`${base}/viewer`}><ExternalLink /> Open full viewer</Link>
        </Button>
      </footer>
    </div>
  );
}

/** Right-hand sheet with a finding's evidence and a mini board view cropped to where it is. Escape closes it. */
export function FindingSheet({ item, onClose }: { item: FindingListItem | null; onClose: () => void }) {
  return (
    <Sheet open={item !== null} onOpenChange={(open) => !open && onClose()}>
      <SheetContent side="right" title={item ? `Finding: ${item.title}` : "Finding"} className="w-[min(36rem,96vw)] rounded-3xl">
        {item ? <Body item={item} /> : null}
        <SheetClose asChild>
          <Button size="icon" variant="ghost" aria-label="Close finding" className="absolute top-4 right-4">
            <X />
          </Button>
        </SheetClose>
      </SheetContent>
    </Sheet>
  );
}
