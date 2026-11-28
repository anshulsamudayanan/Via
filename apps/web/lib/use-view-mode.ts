"use client";

import { useSyncExternalStore } from "react";

export type ViewMode = "grid" | "list";

const listeners = new Set<() => void>();
const cache = new Map<string, ViewMode>();

function read(key: string): ViewMode {
  let v = cache.get(key);
  if (!v) {
    try {
      v = localStorage.getItem(key) === "list" ? "list" : "grid";
    } catch {
      v = "grid";
    }
    cache.set(key, v);
  }
  return v;
}

/** Grid or list for a page, remembered per browser. Cards are the default. */
export function useViewMode(page: string): [ViewMode, (next: ViewMode) => void] {
  const key = `via-view-${page}`;
  const mode = useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    () => read(key),
    () => "grid" as ViewMode,
  );
  const set = (next: ViewMode) => {
    cache.set(key, next);
    try {
      localStorage.setItem(key, next);
    } catch {
      // Storage unavailable: the choice lasts for this page only.
    }
    listeners.forEach((l) => l());
  };
  return [mode, set];
}

/** Forget remembered choices held in memory (tests start each case from the default). */
export function resetViewModes(): void {
  cache.clear();
}
