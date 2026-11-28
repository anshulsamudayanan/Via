"use client";

import { useEffect, useState } from "react";

import { useApi } from "@/components/api-context";
import { loadBoard } from "@/lib/pcb/board-loader";
import { type BoardThumbnail, renderThumbnail } from "@/lib/pcb/thumbnail";
import { getThumbnail, putThumbnail } from "@/lib/pcb/thumbnail-cache";

export type ThumbnailState = { status: "idle" | "loading" | "failed" | "empty" } | { status: "ready"; thumb: BoardThumbnail };

/** What the effect last settled on, tagged with the revision it is for so a changed revision never shows the old board. */
type Settled = { revisionId: string; result: Exclude<ThumbnailState, { status: "idle" | "loading" }> };

/** Draw at most this many boards at once: each one fetches and parses a normalized board in a worker. */
const MAX_CONCURRENT = 2;
let running = 0;
const waiting: (() => void)[] = [];

function acquire(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const go = () => {
      running += 1;
      resolve();
    };
    if (running < MAX_CONCURRENT) return go();
    waiting.push(go);
    signal.addEventListener(
      "abort",
      () => {
        const i = waiting.indexOf(go);
        if (i >= 0) waiting.splice(i, 1);
        reject(new DOMException("Aborted", "AbortError"));
      },
      { once: true },
    );
  });
}

function release() {
  running -= 1;
  waiting.shift()?.();
}

/**
 * The thumbnail of one revision: from this browser's cache, or drawn from the parsed board and cached.
 * Does nothing until `enabled` (cards turn it on when scrolled into view) and while there is no revision.
 */
export function useThumbnail(designId: string | null, revisionId: string | null, enabled: boolean): ThumbnailState {
  const client = useApi();
  const [settled, setSettled] = useState<Settled | null>(null);
  useEffect(() => {
    if (!enabled || !designId || !revisionId) return;
    const ctl = new AbortController();
    (async () => {
      const cached = await getThumbnail(revisionId);
      if (cached) return setSettled({ revisionId, result: { status: "ready", thumb: cached } });
      await acquire(ctl.signal);
      try {
        const board = await loadBoard(client, designId, revisionId, ctl.signal);
        const thumb = renderThumbnail(board.model);
        board.dispose();
        if (!thumb) return setSettled({ revisionId, result: { status: "empty" } });
        void putThumbnail(revisionId, thumb);
        setSettled({ revisionId, result: { status: "ready", thumb } });
      } finally {
        release();
      }
    })().catch((err: unknown) => {
      if (!(err instanceof DOMException && err.name === "AbortError")) setSettled({ revisionId, result: { status: "failed" } });
    });
    return () => ctl.abort();
  }, [client, designId, revisionId, enabled]);
  if (!enabled || !designId || !revisionId) return { status: "idle" };
  return settled?.revisionId === revisionId ? settled.result : { status: "loading" };
}
