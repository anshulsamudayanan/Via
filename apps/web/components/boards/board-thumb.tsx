"use client";

import { Skeleton, SPRING_SOFT } from "@via/ui";
import { CircuitBoard, TriangleAlert } from "lucide-react";
import { m } from "motion/react";
import { useEffect, useRef, useState } from "react";

import { useThumbnail } from "@/lib/use-thumbnail";

export type ThumbSource =
  | { kind: "board"; designId: string; revisionId: string }
  | { kind: "none"; reason: "no-upload" | "failed" | "importing" }
  /** Still working out which board to draw. */
  | { kind: "loading" };

/** True once the element has been on screen: cards below the fold draw their board only when scrolled to. */
export function useSeen<T extends Element>() {
  const ref = useRef<T | null>(null);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || seen) return;
    if (typeof IntersectionObserver === "undefined") {
      const id = window.setTimeout(() => setSeen(true), 0);
      return () => window.clearTimeout(id);
    }
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) {
        setSeen(true);
        io.disconnect();
      }
    }, { rootMargin: "200px" });
    io.observe(el);
    return () => io.disconnect();
  }, [seen]);
  return [ref, seen] as const;
}

function Fallback({ source }: { source: Extract<ThumbSource, { kind: "none" }> | { kind: "none"; reason: "unavailable" } }) {
  const text = { "no-upload": "No board uploaded", failed: "Import failed", importing: "Importing…", unavailable: "Preview unavailable" }[source.reason];
  const Icon = source.reason === "failed" || source.reason === "unavailable" ? TriangleAlert : CircuitBoard;
  return (
    <div className="absolute inset-0 grid place-items-center">
      <div className="flex flex-col items-center gap-2 text-subtle">
        <svg viewBox="0 0 120 80" className="w-28 opacity-60" aria-hidden="true">
          <rect x="4" y="4" width="112" height="72" rx="6" fill="none" stroke="currentColor" strokeWidth="1.5" strokeDasharray="4 4" />
          <path d="M20 56h22l8-12h30M20 36h14l8 10" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          <circle cx="20" cy="56" r="3" fill="currentColor" />
          <circle cx="80" cy="44" r="3" fill="currentColor" />
          <circle cx="20" cy="36" r="3" fill="currentColor" />
        </svg>
        <span className="flex items-center gap-1.5 text-xs">
          <Icon className="size-3.5" aria-hidden="true" /> {text}
        </span>
      </div>
    </div>
  );
}

/**
 * The hero of a card: the board's own stylised render. Drawn once per revision from the parsed model and kept in
 * this browser. `flipped` cross-fades from the top side to the bottom side.
 */
export function BoardThumb({ source, flipped, label }: { source: ThumbSource; flipped: boolean; label: string }) {
  const [ref, seen] = useSeen<HTMLDivElement>();
  const board = source.kind === "board" ? source : null;
  const state = useThumbnail(board?.designId ?? null, board?.revisionId ?? null, seen);
  return (
    <div ref={ref} className="relative aspect-[16/10] w-full overflow-hidden rounded-xl bg-surface-sunken ring-1 ring-border ring-inset">
      {source.kind === "loading" ? (
        <Skeleton className="absolute inset-0 rounded-none" />
      ) : source.kind === "none" ? (
        <Fallback source={source} />
      ) : state.status === "ready" ? (
        <>
          {(["top", "bottom"] as const).map((side) => (
            <m.svg
              key={side}
              viewBox={state.thumb.viewBox}
              preserveAspectRatio="xMidYMid meet"
              role={side === "top" ? "img" : undefined}
              aria-label={side === "top" ? label : undefined}
              aria-hidden={side === "top" ? undefined : true}
              className="absolute inset-0 size-full p-3"
              initial={false}
              animate={{ opacity: (side === "bottom") === flipped ? 1 : 0 }}
              transition={SPRING_SOFT}
              dangerouslySetInnerHTML={{ __html: state.thumb[side] }}
            />
          ))}
        </>
      ) : state.status === "failed" || state.status === "empty" ? (
        <Fallback source={{ kind: "none", reason: "unavailable" }} />
      ) : (
        <Skeleton className="absolute inset-0 rounded-none" />
      )}
    </div>
  );
}
