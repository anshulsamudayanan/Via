"use client";

import type { DesignDetail, DesignDraft, Project, Revision } from "@via/types";
import { createContext, useContext, useMemo, useSyncExternalStore } from "react";

import type { StudioController, StudioState } from "@/lib/studio/controller";
import type { DraftSync, SyncState } from "@/lib/studio/draft-sync";
import { formatLength } from "@/lib/studio/grid";

export interface StudioValue {
  controller: StudioController;
  /** Null when the board can only be looked at. */
  sync: DraftSync | null;
  /** Why the board can't be edited here, or null when it can. */
  readOnly: string | null;
  /** The person's unsaved edits to other revisions of this design. */
  others: DesignDraft["others"];
  /** Opens the current revision, whichever that is by now. */
  openCurrent: () => void;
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

const NOTHING_TO_STORE: SyncState = { store: "stored", problem: null, saving: false, filling: false, failure: null };
const never = () => () => undefined;
const nothing = () => NOTHING_TO_STORE;

/** Where the edits are, and how saving goes. */
export function useSync(): SyncState {
  const sync = useContext(StudioContext)!.sync;
  const get = sync?.getState ?? nothing;
  return useSyncExternalStore(sync?.subscribe ?? never, get, get);
}
