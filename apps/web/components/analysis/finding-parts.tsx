"use client";

/** What the design's page and Studio both show of a finding. */

import type { AIOutput, FindingDetail, FindingStatus } from "@via/types";
import { Badge, Button, cn, Textarea } from "@via/ui";
import { Bot, ShieldCheck } from "lucide-react";
import { useState } from "react";

import { useApi } from "@/components/api-context";
import { errorMessage } from "@/lib/errors";

/** Decides about a finding of a stored analysis, for the whole project. */
export function Review({ finding, onDone }: { finding: Pick<FindingDetail, "id" | "status">; onDone: (d: FindingDetail) => void }) {
  const client = useApi();
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function set(status: FindingStatus) {
    setBusy(true);
    setError(null);
    try {
      onDone(await client.analysis.review(finding.id, status, reason.trim() || undefined));
      setReason("");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="space-y-2 rounded-md border border-border p-2">
      <Textarea aria-label="Review note" rows={2} placeholder="Note (required to dismiss)" value={reason} onChange={(e) => setReason(e.target.value)} />
      {error ? <p className="text-xs text-danger">{error}</p> : null}
      <div className="flex flex-wrap gap-1.5">
        {finding.status !== "reviewed" ? <Button size="sm" disabled={busy} onClick={() => void set("reviewed")}><ShieldCheck /> Mark reviewed</Button> : null}
        {finding.status !== "dismissed" ? <Button size="sm" variant="ghost" disabled={busy || !reason.trim()} onClick={() => void set("dismissed")}>Dismiss</Button> : null}
        {finding.status !== "open" ? <Button size="sm" variant="ghost" disabled={busy} onClick={() => void set("open")}>Reopen</Button> : null}
      </div>
    </div>
  );
}

/** AI output, always labelled as an unverified suggestion with VIA's grounding check next to it. */
export function AIAnswer({ output, className }: { output: AIOutput; className?: string }) {
  const o = output.output;
  return (
    <div className={cn("space-y-2 rounded-md border border-border bg-surface-raised p-3 text-sm", className)} aria-label="AI suggestion">
      <div className="flex flex-wrap items-center gap-1.5 text-xs">
        <Badge tone="warning"><Bot className="size-3" /> AI suggestion · unverified</Badge>
        <Badge tone={output.grounding.ok ? "success" : "danger"}>{output.grounding.ok ? "Grounded in the design data" : "Grounding problems"}</Badge>
        <span className="text-muted">{output.model} · prompt {output.prompt_version}</span>
      </div>
      <p className="whitespace-pre-wrap">{o.answer}</p>
      {o.key_points?.length ? <ul className="list-disc pl-5 text-muted">{o.key_points.map((k, i) => <li key={i}>{k}</li>)}</ul> : null}
      {o.uncertainties?.length ? <p className="text-xs text-muted">Uncertain: {o.uncertainties.join(" ")}</p> : null}
    </div>
  );
}

/** What VIA found wrong with an answer that it therefore doesn't show. */
export function Problems({ list }: { list: string[] }) {
  if (!list.length) return null;
  return (
    <div className="space-y-1 text-xs text-muted">
      <p>What VIA&apos;s check found wrong with the answer:</p>
      <ul className="list-disc pl-5">{list.map((p, i) => <li key={i}>{p}</li>)}</ul>
    </div>
  );
}
