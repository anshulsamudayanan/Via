"use client";

import type { DesignDetail, Project, Revision } from "@via/types";
import { createContext, useContext, useSyncExternalStore } from "react";

import type { StudioController, StudioState } from "@/lib/studio/controller";

export interface StudioValue {
  controller: StudioController;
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
