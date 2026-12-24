"use client";

import type { PanelPrefs } from "@/lib/studio/preferences";

import { AssistantPanel } from "./assistant-panel";
import { Inspector } from "./inspector";
import { LearnPanel } from "./learn-panel";
import { PanelTabs } from "./parts";

const TABS: readonly { id: PanelPrefs["aside"]; label: string }[] = [
  { id: "properties", label: "Properties" },
  { id: "assistant", label: "Assistant" },
  { id: "learn", label: "Learn" },
];

/** Beside the board: what is selected, what the assistant says about it, and what VIA Learn knows about such things. */
export function SidePanel({ tab, onTab }: { tab: PanelPrefs["aside"]; onTab: (tab: PanelPrefs["aside"]) => void }) {
  return (
    <div className="flex h-full min-h-0 flex-col">
      <PanelTabs label="About the selection" tabs={TABS} value={tab} onChange={onTab}>
        {tab === "assistant" ? <AssistantPanel /> : tab === "learn" ? <LearnPanel /> : <Inspector />}
      </PanelTabs>
    </div>
  );
}
