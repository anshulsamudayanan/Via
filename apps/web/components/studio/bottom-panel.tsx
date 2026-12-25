"use client";

import { AlertTriangle, Info, Unplug } from "lucide-react";
import { type ReactNode, useState } from "react";

import { errorMessage } from "@/lib/errors";
import { type Missing, missingText, type Short, shortText } from "@/lib/studio/connectivity";
import type { StudioController } from "@/lib/studio/controller";
import { formatLength } from "@/lib/studio/grid";
import { boardMessages } from "@/lib/studio/messages";
import type { PanelPrefs } from "@/lib/studio/preferences";
import { outerCopperOnly } from "@/lib/studio/scene";

import { ChecksPanel } from "./checks-panel";
import { useBoard, useStore, useStudio } from "./context";
import { byName, Note, PanelTabs, Row, VirtualList } from "./parts";
import { ProposalsPanel } from "./proposals-panel";
import { VersionsPanel } from "./versions-panel";

/** What is wrong with the board's connections: what the edits did first, then what was there before. */
function connections({ scene: { nets }, editor: { connectivity: { missing, shorts } } }: StudioController): { apart: Missing[]; shorts: Short[]; open: Missing[] } {
  const name = (m: Missing) => nets[m.net]!.name;
  return {
    apart: missing.filter((m) => m.apart),
    shorts: [...shorts].sort((a, b) => Number(b.made) - Number(a.made)),
    open: missing.filter((m) => !m.apart).sort((a, b) => byName(name(a), name(b))),
  };
}
export const useConnections = () => useBoard(connections);

export function BottomPanel({ tab, onTab }: { tab: PanelPrefs["results"]; onTab: (tab: PanelPrefs["results"]) => void }) {
  const { controller, checks, proposals, design } = useStudio();
  const { result } = useStore(checks);
  const proposed = useStore(proposals).result;
  const messages = useBoard(boardMessages);
  const { apart, shorts, open } = useConnections();
  return (
    <section aria-label="Messages and results" className="flex h-full min-h-0 flex-col">
      <PanelTabs
        label="Results"
        tabs={[
          { id: "messages", label: "Messages", count: messages.length },
          { id: "checks", label: "Checks", count: result?.findings.length },
          { id: "optimize", label: "Optimize", count: proposed?.candidates.length },
          { id: "connectivity", label: "Connectivity", count: apart.length + shorts.length + open.length || undefined },
          { id: "history", label: "History", count: controller.editor.history.cursor || undefined },
          { id: "versions", label: "Versions", count: design.revisions.length },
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
        ) : tab === "checks" ? (
          <ChecksPanel />
        ) : tab === "optimize" ? (
          <ProposalsPanel />
        ) : tab === "connectivity" ? (
          <Connectivity />
        ) : tab === "history" ? (
          <EditHistoryList>What was saved is under <button type="button" onClick={() => onTab("versions")} className="text-accent hover:underline">Versions</button>.</EditHistoryList>
        ) : (
          <VersionsPanel />
        )}
      </PanelTabs>
    </section>
  );
}

function Connectivity() {
  const { controller, state: { units } } = useStudio();
  const { board: { info }, live, scene, editor: { connectivity, history } } = controller;
  const { apart, shorts, open } = useConnections();
  const items = [...apart, ...shorts, ...open];
  const unknown = scene.unknownPours.length;
  const why = live.isKicad ? "this revision was stored without the copper of its zones. Analyse it once, and VIA reads it again."
    : outerCopperOnly(info) ? "the file doesn't have the inner copper layers."
    : "the file doesn't have the copper of every zone.";
  const limits = [
    unknown ? `${unknown} net${unknown === 1 ? " is" : "s are"} left out: ${why}` : null,
    live.filling.outdated ? "The zones count with the copper they had before your last edits. Fill them again (B)." : null,
  ].filter(Boolean).join(" ");
  if (!items.length) return <Note>{unknown === scene.nets.length ? "No two nets touch." : unknown ? "All other nets are connected, and no two nets touch." : "Everything is connected, and no two nets touch."} {limits}</Note>;
  return (
    <>
      <VirtualList
        items={items}
        label="Connections"
        empty=""
        render={(c) => {
          const short = "a" in c;
          const [icon, what] = short ? ["warning", c.made || !history.cursor ? "Short circuit" : "Short, as before"] : c.apart ? ["warning", "Came apart"] : ["open", "Not routed"];
          const text = short ? shortText(scene, c) : missingText(scene, c, connectivity.groups(c.net));
          return (
            <Row onClick={() => (short ? controller.reveal([c.a, c.b]) : controller.showMissing(c))}>
              {icon === "warning" ? <AlertTriangle className="size-3.5 shrink-0 text-warning" aria-hidden="true" /> : <Unplug className="size-3.5 shrink-0 text-subtle" aria-hidden="true" />}
              <span className="w-28 shrink-0 text-muted">{what}</span>
              {short ? null : <span className="w-28 shrink-0 truncate font-mono" title={scene.nets[c.net]!.name}>{scene.nets[c.net]!.name}</span>}
              <span className="min-w-0 flex-1 truncate" title={text}>{text}</span>
              {short ? null : <span className="shrink-0 font-mono text-subtle tabular-nums">{formatLength(c.length, units)} {units}</span>}
            </Row>
          );
        }}
      />
      {limits ? <Note>{limits}</Note> : null}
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
