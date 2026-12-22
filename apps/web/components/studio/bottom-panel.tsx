"use client";

import { AlertTriangle, Info } from "lucide-react";
import Link from "next/link";
import { type ReactNode, useMemo, useState } from "react";

import { boardMessages } from "@/lib/studio/messages";

import { useStudio } from "./context";
import { PanelTabs } from "./parts";

export function BottomPanel({ designHref }: { designHref: string }) {
  const { controller } = useStudio();
  const [tab, setTab] = useState<"messages" | "drc" | "connectivity" | "history">("messages");
  const messages = useMemo(() => boardMessages(controller.board), [controller]);
  const join = designHref.includes("?") ? "&" : "?";
  const link = (to: string, label: string) => <Link href={`${designHref}${join}tab=${to}`} className="text-accent hover:underline">{label}</Link>;
  return (
    <section aria-label="Messages and results" className="flex h-full min-h-0 flex-col">
      <PanelTabs
        label="Results"
        tabs={[{ id: "messages", label: "Messages", count: messages.length }, { id: "drc", label: "Design rules" }, { id: "connectivity", label: "Connectivity" }, { id: "history", label: "History" }]}
        value={tab}
        onChange={setTab}
      >
        <div className="min-h-0 flex-1 overflow-y-auto">
          {tab === "messages" ? (
            <ul aria-label="Messages" className="py-0.5">
              {messages.map((m, i) => (
                <li key={i} className="flex items-start gap-2 px-3 py-1 text-xs">
                  {m.tone === "warning" ? <AlertTriangle className="mt-px size-3.5 shrink-0 text-warning" aria-label="Warning" /> : <Info className="mt-px size-3.5 shrink-0 text-subtle" aria-label="Note" />}
                  <span className="w-28 shrink-0 truncate text-muted" title={m.about}>{m.about}</span>
                  <span className="min-w-0 flex-1">{m.text}</span>
                </li>
              ))}
            </ul>
          ) : tab === "drc" ? (
            <NotYet>Design-rule results aren&apos;t shown inside Studio yet (Milestone 5.5). VIA&apos;s checks and KiCad DRC run from {link("analysis", "Analysis")}.</NotYet>
          ) : tab === "connectivity" ? (
            <NotYet>Studio doesn&apos;t check connections yet. That comes with routing (Milestone 5.3). Select a net to see its pads, tracks and vias.</NotYet>
          ) : (
            <NotYet>There is no editing history because this version of Studio only views boards. Earlier revisions and applied changes are under {link("revisions", "Revisions")} and {link("changes", "Changes")}.</NotYet>
          )}
        </div>
      </PanelTabs>
    </section>
  );
}

const NotYet = ({ children }: { children: ReactNode }) => <p className="max-w-2xl px-3 py-3 text-xs leading-relaxed text-muted">{children}</p>;
