"use client";

import { useSyncExternalStore } from "react";

export type Density = "comfortable" | "compact";

const KEY = "via-density";
const listeners = new Set<() => void>();
let state: Density | null = null;

function read(): Density {
  if (state === null) {
    try {
      state = localStorage.getItem(KEY) === "compact" ? "compact" : "comfortable";
    } catch {
      state = "comfortable";
    }
  }
  return state;
}

function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function setDensity(next: Density) {
  state = next;
  try {
    localStorage.setItem(KEY, next);
  } catch {
    // Storage unavailable: the choice lasts for this page only.
  }
  listeners.forEach((l) => l());
}

/** Table density, remembered per browser. The server render assumes comfortable. */
export function useDensity(): Density {
  return useSyncExternalStore(subscribe, read, () => "comfortable");
}
