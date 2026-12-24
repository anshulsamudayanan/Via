"use client";

/** Small building blocks shared by Studio's panels. */

import { cn, Tooltip } from "@via/ui";
import { type KeyboardEvent, type PointerEvent, type ReactNode, useCallback, useId, useRef, useState } from "react";

interface ToolButtonProps {
  label: string;
  /** Keyboard shortcut, shown in the tooltip. */
  keys?: string;
  icon: ReactNode;
  onClick?: () => void;
  pressed?: boolean;
  /** One of the canvas tools: the active one is the only accent in the toolbar. */
  tool?: boolean;
  /** Nothing to act on right now. */
  disabled?: boolean;
  /** Why it can't be used, when that isn't plain to see. The button stays focusable so the reason can be read. */
  cant?: string | null;
}

export const toolStyle = (off: boolean, pressed: boolean | undefined, tool = false) =>
  cn(
    "flex h-7 min-w-7 shrink-0 items-center justify-center rounded-[4px] [&>svg]:size-4",
    off ? "cursor-not-allowed text-subtle/50" : pressed ? (tool ? "bg-accent text-accent-foreground" : "bg-surface-hover text-foreground") : "text-muted hover:bg-surface-hover hover:text-foreground",
  );

export function ToolButton({ label, keys, icon, onClick, pressed, tool, disabled, cant }: ToolButtonProps) {
  const off = disabled || Boolean(cant);
  return (
    <Tooltip
      side="bottom"
      content={cant ? `${label}: ${cant}` : <>{label}{keys ? <span className="ml-1.5 font-mono text-subtle">{keys}</span> : null}</>}
    >
      <button
        type="button"
        aria-label={cant ? `${label}. ${cant}` : label}
        aria-pressed={pressed}
        aria-disabled={off || undefined}
        onClick={off ? undefined : onClick}
        className={toolStyle(off, pressed, tool)}
      >
        {icon}
      </button>
    </Tooltip>
  );
}

export const ToolSeparator = () => <span aria-hidden="true" className="mx-1 h-4 w-px shrink-0 bg-border" />;

/** A row of tabs and the open tab's content. */
export function PanelTabs<T extends string>({ label, tabs, value, onChange, children }: {
  label: string;
  tabs: readonly { id: T; label: string; count?: number }[];
  value: T;
  onChange: (id: T) => void;
  children: ReactNode;
}) {
  const id = useId();
  const refs = useRef(new Map<T, HTMLButtonElement>());
  const onKey = (e: KeyboardEvent) => {
    const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    e.stopPropagation();
    const at = tabs.findIndex((t) => t.id === value);
    const next = tabs[(at + step + tabs.length) % tabs.length]!.id;
    onChange(next);
    refs.current.get(next)?.focus();
  };
  return (
    <>
      <div role="tablist" aria-label={label} onKeyDown={onKey} className="flex h-8 shrink-0 overflow-x-auto border-b border-border [scrollbar-width:none]">
        {tabs.map((t) => (
          <button
            key={t.id}
            ref={(el) => {
              if (el) refs.current.set(t.id, el);
            }}
            type="button"
            role="tab"
            id={`${id}-${t.id}`}
            aria-controls={`${id}-panel`}
            aria-selected={value === t.id}
            tabIndex={value === t.id ? 0 : -1}
            onClick={() => onChange(t.id)}
            className={cn(
              "-mb-px shrink-0 border-b-2 px-2.5 text-xs whitespace-nowrap focus-visible:outline-offset-[-2px]",
              value === t.id ? "border-accent text-foreground" : "border-transparent text-muted hover:text-foreground",
            )}
          >
            {t.label}
            {t.count !== undefined ? <span className="ml-1.5 text-subtle tabular-nums">{t.count}</span> : null}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-${value}`} className="flex min-h-0 flex-1 flex-col">
        {children}
      </div>
    </>
  );
}

/** A list, and beside it what is open of it. Below each other on a narrow screen. */
export function Split({ list, children }: { list: ReactNode; children: ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1 max-md:flex-col">
      {list}
      <div className="min-h-0 w-2/5 min-w-64 overflow-y-auto border-l border-border text-xs max-md:w-full max-md:flex-1 max-md:border-t max-md:border-l-0">{children}</div>
    </div>
  );
}

const ROW = 24;
const OVERSCAN = 8;

/** Fixed-height list that only renders the rows in view: boards have thousands of nets and parts. */
export function VirtualList<T>({ items, label, render, empty }: { items: readonly T[]; label: string; render: (item: T, index: number) => ReactNode; empty: string }) {
  const [view, setView] = useState({ top: 0, height: 600 });
  const measure = useCallback((el: HTMLDivElement | null) => {
    if (!el) return;
    const observer = new ResizeObserver(() => el.clientHeight && setView((v) => (v.height === el.clientHeight ? v : { ...v, height: el.clientHeight })));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  /** Up and Down go from row to row. The browser scrolls the row into view, which renders the ones after it. */
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const row = (e.target as Element).closest("li");
    const next = e.key === "ArrowDown" ? row?.nextElementSibling : row?.previousElementSibling;
    next?.querySelector("button")?.focus();
  };
  const first = Math.max(0, Math.floor(view.top / ROW) - OVERSCAN);
  const last = Math.min(items.length, Math.ceil((view.top + view.height) / ROW) + OVERSCAN);
  if (!items.length) return <p className="px-3 py-4 text-xs text-muted">{empty}</p>;
  return (
    <div ref={measure} onKeyDown={onKey} onScroll={(e) => setView({ top: e.currentTarget.scrollTop, height: e.currentTarget.clientHeight })} className="min-h-0 flex-1 overflow-y-auto">
      <ul aria-label={label} style={{ height: items.length * ROW }} className="relative">
        {items.slice(first, last).map((item, k) => (
          <li key={first + k} aria-setsize={items.length} aria-posinset={first + k + 1} style={{ top: (first + k) * ROW, height: ROW }} className="absolute inset-x-0">
            {render(item, first + k)}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** One line of a list. Accent marks the selected row. */
export function Row({ selected, onClick, children, label }: { selected?: boolean; onClick: () => void; children: ReactNode; label?: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      aria-current={selected ? "true" : undefined}
      className={cn("flex h-full w-full items-center gap-2 px-3 text-left text-xs focus-visible:outline-offset-[-2px]", selected ? "bg-accent-soft text-foreground" : "hover:bg-surface-hover")}
    >
      {children}
    </button>
  );
}

/** Draggable edge between a panel and the canvas. Arrow keys work too. */
export function Resizer({ axis, label, value, min, max, invert, onChange }: {
  axis: "x" | "y";
  label: string;
  value: number;
  min: number;
  max: number;
  /** The panel is after the handle (right or bottom), so dragging towards the start makes it larger. */
  invert?: boolean;
  onChange: (size: number) => void;
}) {
  const drag = useRef<{ at: number; size: number } | null>(null);
  const pos = (e: PointerEvent) => (axis === "x" ? e.clientX : e.clientY);
  const sign = invert ? -1 : 1;
  return (
    <div
      role="separator"
      tabIndex={0}
      aria-label={label}
      aria-orientation={axis === "x" ? "vertical" : "horizontal"}
      aria-valuenow={value}
      aria-valuemin={min}
      aria-valuemax={max}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { at: pos(e), size: value };
      }}
      onPointerMove={(e) => {
        if (drag.current) onChange(drag.current.size + sign * (pos(e) - drag.current.at));
      }}
      onPointerUp={() => (drag.current = null)}
      onPointerCancel={() => (drag.current = null)}
      onKeyDown={(e) => {
        const step = { ArrowRight: 16, ArrowDown: 16, ArrowLeft: -16, ArrowUp: -16 }[e.key];
        if (!step) return;
        e.preventDefault();
        e.stopPropagation();
        onChange(value + sign * step);
      }}
      className={cn(
        "relative z-10 shrink-0 touch-none bg-border hover:bg-accent-border focus-visible:bg-accent max-md:hidden",
        // A 1px line with a wider area to grab.
        axis === "x" ? "w-px cursor-col-resize before:absolute before:inset-y-0 before:-left-1 before:w-2.5" : "h-px cursor-row-resize before:absolute before:inset-x-0 before:-top-1 before:h-2.5",
      )}
    />
  );
}

export function SectionTitle({ children }: { children: ReactNode }) {
  return <h3 className="border-b border-border bg-surface-sunken px-3 py-1 text-[11px] text-muted">{children}</h3>;
}

/** What a panel has to say when it has nothing to list, or about its list. */
export const Note = ({ children }: { children: ReactNode }) => <p className="max-w-3xl shrink-0 overflow-y-auto px-3 py-2 text-xs leading-relaxed text-muted">{children}</p>;

/** A titled part of what is said about one thing. */
export const Part = ({ title, children }: { title: string; children: ReactNode }) => (
  <section>
    <h4 className="mb-0.5 text-muted">{title}</h4>
    {children}
  </section>
);

export const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** Sorts names with their numbers counted: R2 before R10. */
export const byName = new Intl.Collator(undefined, { numeric: true }).compare;

/** "through_hole" as people write it. */
export const words = (v: string) => (v === "smd" ? "SMD" : v.replaceAll("_", " ").replace(/^./, (c) => c.toUpperCase()));

/** A read-only property. `mono` for engineering values. */
export function Prop({ label, value, mono = true }: { label: string; value: ReactNode; mono?: boolean }) {
  return (
    <div className="flex min-h-6 items-baseline gap-3 px-3 py-0.5 text-xs">
      <dt className="w-24 shrink-0 text-muted">{label}</dt>
      <dd className={cn("min-w-0 flex-1 break-words", mono && "font-mono tabular-nums")}>{value}</dd>
    </div>
  );
}
