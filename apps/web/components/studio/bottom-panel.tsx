"use client";

import { AlertTriangle, Info } from "lucide-react";
import Link from "next/link";
import { type ReactNode, useDeferredValue, useMemo, useState } from "react";

import { errorMessage } from "@/lib/errors";
import type { StudioController } from "@/lib/studio/controller";
import { boardMessages } from "@/lib/studio/messages";
import type { PanelPrefs } from "@/lib/studio/preferences";

import { useBoard, useStudio } from "./context";
import { PanelTabs, Row, VirtualList } from "./parts";

const connections = (c: StudioController) => c.editor.connections;
/** What the edits did to connections. After the edit is on screen: on a large board this takes a moment. */
export const useConnections = () => useBoard(connections, useDeferredValue(useStudio().state.version));

export function BottomPanel({ designHref, tab, onTab }: { designHref: string; tab: PanelPrefs["results"]; onTab: (tab: PanelPrefs["results"]) => void }) {
  const { controller } = useStudio();
  const messages = useMemo(() => boardMessages(controller.board), [controller]);
  const changes = useConnections();
  const join = designHref.includes("?") ? "&" : "?";
  const link = (to: string, label: string) => <Link href={`${designHref}${join}tab=${to}`} className="text-accent hover:underline">{label}</Link>;
  return (
    <section aria-label="Messages and results" className="flex h-full min-h-0 flex-col">
      <PanelTabs
        label="Results"
        tabs={[
          { id: "messages", label: "Messages", count: messages.length },
          { id: "drc", label: "Design rules" },
          { id: "connectivity", label: "Connectivity", count: changes.length || undefined },
          { id: "history", label: "History", count: controller.editor.history.cursor || undefined },
        ]}
        value={tab}
        onChange={onTab}
      >
        {tab === "messages" ? (
          <ul aria-label="Messages" className="min-h-0 flex-1 overflow-y-auto py-0.5">
            {messages.map((m, i) => (
              <li key={i} className="flex items-start gap-2 px-3 py-1 text-xs">
                {m.tone === "warning" ? <AlertTriangle className="mt-px size-3.5 shrink-0 text-warning" aria-label="Warning" /> : <Info className="mt-px size-3.5 shrink-0 text-subtle" aria-label="Note" />}
                <span className="w-28 shrink-0 truncate text-muted" title={m.about}>{m.about}</span>
                <span className="min-w-0 flex-1">{m.text}</span>
              </li>
            ))}
          </ul>
        ) : tab === "drc" ? (
          <Note>Design-rule results aren&apos;t shown inside Studio yet (Milestone 5.5). VIA&apos;s checks and KiCad DRC run from {link("analysis", "Analysis")}, on saved revisions.</Note>
        ) : tab === "connectivity" ? (
          <Connectivity />
        ) : (
          <EditHistoryList>Earlier revisions are under {link("revisions", "Revisions")}.</EditHistoryList>
        )}
      </PanelTabs>
    </section>
  );
}

const Note = ({ children }: { children: ReactNode }) => <p className="max-w-3xl shrink-0 overflow-y-auto px-3 py-2 text-xs leading-relaxed text-muted">{children}</p>;

function Connectivity() {
  const { controller } = useStudio();
  const { counts } = controller.board.model;
  const changes = useConnections();
  const limits = `Only what your edits changed is compared, pad by pad and track by track. The whole board is checked from Milestone 5.3 on.${counts.zones ? " Copper pours aren't looked at: fill them again in KiCad (B) after saving, then run its design rule check." : ""}`;
  if (!changes.length) return <Note>{controller.editor.history.cursor ? "Your edits took no connection apart and joined no two nets. " : "Nothing has been edited. "}{limits}</Note>;
  return (
    <>
      <VirtualList
        items={changes}
        label="Connection changes"
        empty=""
        render={(c) => (
          <Row onClick={() => controller.reveal(c.objects)}>
            <AlertTriangle className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
            <span className="w-28 shrink-0 text-muted">{c.kind === "apart" ? "Came apart" : "Short circuit"}</span>
            <span className="min-w-0 flex-1 truncate" title={c.text}>{c.text}</span>
          </Row>
        )}
      />
      <Note>{limits}</Note>
    </>
  );
}

/** Newest first. The marked line is the board as it is now. */
function EditHistoryList({ children }: { children: ReactNode }) {
  const { controller, state, sync, readOnly, revision } = useStudio();
  const { editor } = controller;
  const { transactions, cursor } = editor.history;
  if (!transactions.length) return <Note>Nothing has been edited since r{revision.revision_number} was opened. {children}</Note>;
  const steps = [{ label: `r${revision.revision_number} as it was opened`, changes: [] }, ...transactions].map((t, i) => ({ ...t, i })).reverse();
  return (
    <>
      <VirtualList
        items={steps}
        label="Edits"
        empty=""
        render={({ i, ...t }) => (
          <Row selected={i === cursor} onClick={() => editor.goTo(i)}>
            <span className="w-8 shrink-0 text-right font-mono text-subtle tabular-nums">{i || ""}</span>
            <span className={`min-w-0 flex-1 truncate ${i > cursor ? "text-subtle line-through" : ""}`}>{t.label}</span>
            {t.changes.length > 1 ? <span className="text-[11px] text-subtle tabular-nums">{t.changes.length} objects</span> : null}
          </Row>
        )}
      />
      {readOnly === null && sync ? <Discard count={transactions.length} disabled={!state.editable} onDiscard={() => sync.discard()} /> : null}
    </>
  );
}

/** Asks once more, because this can't be undone. */
function Discard({ count, disabled, onDiscard }: { count: number; disabled: boolean; onDiscard: () => Promise<void> }) {
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const discard = async () => {
    try {
      await onDiscard();
    } catch (err) {
      setError(errorMessage(err));
    }
  };
  return (
    <fieldset disabled={disabled} className="flex shrink-0 items-center gap-3 border-t border-border px-3 py-1.5 text-xs">
      {asking ? (
        <>
          <span>Discard {count === 1 ? "this edit" : `all ${count} edits`} for good?</span>
          <button type="button" autoFocus onClick={() => void discard()} className="text-danger hover:underline">Discard</button>
          <button type="button" onClick={() => setAsking(false)} className="text-muted hover:text-foreground">Keep</button>
        </>
      ) : (
        <button type="button" onClick={() => setAsking(true)} className="text-muted hover:text-foreground">Discard all edits</button>
      )}
      {error ? <span role="alert" className="text-danger">{error}</span> : null}
    </fieldset>
  );
}
