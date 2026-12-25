"use client";

import type { DesignDetail, Project, Revision } from "@via/types";
import { createContext, useContext, useMemo, useSyncExternalStore } from "react";

import type { Assistant } from "@/lib/studio/assistant";
import type { Checks } from "@/lib/studio/checks";
import type { Comparison } from "@/lib/studio/comparison";
import type { StudioController, StudioState } from "@/lib/studio/controller";
import { type DraftSync, NOTHING_TO_STORE, type SyncState } from "@/lib/studio/draft-sync";
import { formatLength } from "@/lib/studio/grid";
import type { Leftovers } from "@/lib/studio/leftovers";
import type { PanelPrefs } from "@/lib/studio/preferences";
import type { Proposals } from "@/lib/studio/proposals";
import { exists, KIND } from "@/lib/studio/scene";
import { Store } from "@/lib/studio/store";

export interface StudioValue {
  controller: StudioController;
  /** Null for people who can't edit the project. */
  sync: DraftSync | null;
  checks: Checks;
  proposals: Proposals;
  assistant: Assistant;
  comparison: Comparison;
  /** Why the board can't be edited here, or null when it can. */
  readOnly: string | null;
  /** The person's unsaved edits that aren't on this board. */
  leftovers: Leftovers;
  /** Opens the current revision, whichever that is by now. `now`: it was just made the current one. */
  openCurrent: (now?: Revision) => void;
  /** A revision of the design has another name. */
  onRevision: (now: Revision) => void;
  /** VIA has made a KiCad board from this one: go on with that. */
  onConverted: (made: Revision) => void;
  /** Opens the list of components, and puts the cursor into its filter. */
  find: () => void;
  /** Opens a tab of the panel under the board. */
  showResults: (tab: PanelPrefs["results"]) => void;
  /** Opens a tab of the panel on the right. */
  showAside: (tab: PanelPrefs["aside"]) => void;
  project: Project;
  design: DesignDetail;
  revision: Revision;
}

export const StudioContext = createContext<StudioValue | null>(null);

export function useStudio(): StudioValue & { state: StudioState } {
  const value = useContext(StudioContext);
  if (!value) throw new Error("useStudio must be used inside <Studio>");
  const { controller } = value;
  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  return { ...value, state };
}

/** Writes lengths in the chosen unit. */
export function useLength() {
  const { units } = useStudio().state;
  // Undefined: this revision was stored before VIA read the field. Null: the file doesn't set it.
  return (mm: number | null | undefined, digits?: number) => (mm === undefined ? "Unknown" : mm === null ? "Not set" : `${formatLength(mm, units, digits)} ${units}`);
}

/** Something that is worked out from the whole board, again after every edit. `work` must not depend on anything else. */
export function useBoard<T>(work: (controller: StudioController) => T, version?: number): T {
  const { controller, state } = useStudio();
  const now = version ?? state.version;
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the board is changed in place; its version says when
  return useMemo(() => work(controller), [controller, now]);
}

/** Copper zones without copper, and whether the copper of the others may be out of date. */
const zones = ({ live, scene }: StudioController) => {
  let count = 0;
  for (let i = 0; i < scene.count; i++) if (scene.kind[i] === KIND.zone && exists(scene, i) && !live.zone(i).keepout && live.zone(i).layers.some((l) => live.kindOf(l) === "copper")) count++;
  return { count, unfilled: live.unfilled(), outdated: live.filling.outdated };
};

/** How the zones are filled, and whether KiCad can fill them now. `why` says why not. */
export function useFilling() {
  const { sync, controller } = useStudio();
  const { filling } = useSync();
  const now = useBoard(zones);
  const why = !sync ? null : !sync.draft.kicad ? "KiCad isn't connected to this VIA, so zones can't be filled here." : !now.count ? "This board has no copper zone." : null;
  return { ...now, by: controller.live.filling.by, filling, why };
}

export const useStore = <S extends object>(store: Store<S>): S => useSyncExternalStore(store.subscribe, store.getState, store.getState);

const NO_SYNC = new Store<SyncState>(NOTHING_TO_STORE);

/** Where the edits are, and how saving goes. */
export const useSync = (): SyncState => useStore<SyncState>(useContext(StudioContext)!.sync ?? NO_SYNC);
