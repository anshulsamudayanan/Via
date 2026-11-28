"use client";

import type { FindingListItem } from "@via/types";
import { Badge, cn, Mono, SPRING } from "@via/ui";
import { ChevronRight } from "lucide-react";
import { m } from "motion/react";
import { useEffect, useMemo, useRef, useState } from "react";

import { SOURCE_LABEL, severityTone, VERIFICATION_LABEL } from "@/lib/findings";
import { type FindingGroup, groupDesigns, groupFindings, groupReferences } from "@/lib/finding-groups";

const MAX_CHIPS = 4;

function Chips({ refs }: { refs: string[] }) {
  if (!refs.length) return null;
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      {refs.slice(0, MAX_CHIPS).map((r) => (
        <Badge key={r} className="px-1.5"><Mono>{r}</Mono></Badge>
      ))}
      {refs.length > MAX_CHIPS ? <Badge className="px-1.5" title={refs.slice(MAX_CHIPS).join(", ")}>+{refs.length - MAX_CHIPS}</Badge> : null}
    </span>
  );
}

const distinct = <T,>(list: T[]) => [...new Set(list)];

function sourceText(items: FindingListItem[]) {
  const s = distinct(items.map((i) => i.source));
  return s.length === 1 ? SOURCE_LABEL[s[0]!] : "Several sources";
}
function verificationText(items: FindingListItem[]) {
  const v = distinct(items.map((i) => i.verification));
  return v.length === 1 ? VERIFICATION_LABEL[v[0]!] : "Mixed verification";
}

function Row({ f, active, nested, onOpen }: { f: FindingListItem; active: boolean; nested?: boolean; onOpen: () => void }) {
  return (
    <button
      type="button"
      data-row={`f:${f.id}`}
      onClick={onOpen}
      className={cn(
        "flex w-full items-start gap-4 px-5 py-3.5 text-left transition-colors duration-100 hover:bg-surface-hover focus-visible:bg-surface-hover",
        nested && "pl-14",
        active && "bg-accent-soft hover:bg-accent-soft",
      )}
    >
      <Badge tone={severityTone(f.severity)} className="mt-0.5 h-5 w-16 shrink-0 justify-center capitalize">{f.severity}</Badge>
      <span className="min-w-0 flex-1 space-y-1">
        <span className="block truncate text-[14px] font-medium text-foreground">{f.title}</span>
        <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-muted">
          {nested ? null : <Mono>{f.rule}</Mono>}
          <span>{SOURCE_LABEL[f.source]}</span>
          <span>{VERIFICATION_LABEL[f.verification]}</span>
          <Chips refs={f.components} />
          {f.nets.length ? <Mono className="text-subtle">{f.nets.slice(0, 2).join(", ")}{f.nets.length > 2 ? "…" : ""}</Mono> : null}
          {f.status !== "open" ? <Badge>{f.status}</Badge> : null}
        </span>
      </span>
      <span className="hidden w-44 shrink-0 text-right sm:block">
        <span className="block truncate text-[13px] text-foreground">{f.design.name}</span>
        <span className="block truncate text-xs text-muted">{f.project.name} · <Mono>r{f.revision_number}</Mono></span>
      </span>
    </button>
  );
}

function GroupHeader({ g, open, active, onToggle }: { g: FindingGroup; open: boolean; active: boolean; onToggle: () => void }) {
  const designs = groupDesigns(g);
  return (
    <button
      type="button"
      data-row={`g:${g.rule}`}
      aria-expanded={open}
      onClick={onToggle}
      className={cn(
        "flex w-full items-start gap-4 px-5 py-3.5 text-left transition-colors duration-100 hover:bg-surface-hover focus-visible:bg-surface-hover",
        active && "bg-accent-soft hover:bg-accent-soft",
      )}
    >
      <Badge tone={severityTone(g.severity)} className="mt-0.5 h-5 w-16 shrink-0 justify-center capitalize">{g.severity}</Badge>
      <span className="min-w-0 flex-1 space-y-1">
        <span className="flex items-center gap-2">
          <span className="truncate text-[14px] font-medium text-foreground">{g.title}</span>
          <Badge className="shrink-0 tabular-nums">×{g.items.length}</Badge>
        </span>
        <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-muted">
          <Mono>{g.rule}</Mono>
          <span>{sourceText(g.items)}</span>
          <span>{verificationText(g.items)}</span>
          <Chips refs={groupReferences(g)} />
        </span>
      </span>
      <span className="hidden w-44 shrink-0 text-right sm:block">
        <span className="block truncate text-[13px] text-foreground">{designs.length === 1 ? designs[0]!.name : `${designs.length} designs`}</span>
        <span className="block truncate text-xs text-muted">{designs.length === 1 ? <>{designs[0]!.project} · <Mono>r{designs[0]!.revision}</Mono></> : designs.map((d) => d.name).join(", ")}</span>
      </span>
      <m.span animate={{ rotate: open ? 90 : 0 }} transition={SPRING} className="mt-0.5 shrink-0 text-subtle" aria-hidden="true">
        <ChevronRight className="size-4" />
      </m.span>
    </button>
  );
}

const typing = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName));

/**
 * Findings grouped by rule. A group with several findings collapses to one row with a count; one finding is
 * a plain row. j / k move, Enter opens a finding (or expands a group), Escape (in the sheet) closes.
 */
export function FindingGroupsList({ items, disabled, onOpen }: { items: FindingListItem[]; disabled: boolean; onOpen: (f: FindingListItem) => void }) {
  const groups = useMemo(() => groupFindings(items), [items]);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const root = useRef<HTMLUListElement>(null);

  const rows = useMemo(() => {
    const out: { key: string; open: () => void }[] = [];
    for (const g of groups) {
      if (g.items.length === 1) {
        const f = g.items[0]!;
        out.push({ key: `f:${f.id}`, open: () => onOpen(f) });
        continue;
      }
      out.push({ key: `g:${g.rule}`, open: () => setExpanded((s) => { const n = new Set(s); if (n.has(g.rule)) n.delete(g.rule); else n.add(g.rule); return n; }) });
      if (expanded.has(g.rule)) for (const f of g.items) out.push({ key: `f:${f.id}`, open: () => onOpen(f) });
    }
    return out;
  }, [groups, expanded, onOpen]);

  useEffect(() => {
    if (disabled) return;
    function onKey(e: KeyboardEvent) {
      if (e.metaKey || e.ctrlKey || e.altKey || typing(e.target) || !rows.length) return;
      const at = rows.findIndex((r) => r.key === activeKey);
      if (e.key === "j" || e.key === "k") {
        e.preventDefault();
        const next = e.key === "j" ? Math.min(rows.length - 1, at + 1) : Math.max(0, at < 0 ? 0 : at - 1);
        const key = rows[next]!.key;
        setActiveKey(key);
        root.current?.querySelector<HTMLElement>(`[data-row="${CSS.escape(key)}"]`)?.scrollIntoView?.({ block: "nearest" });
      } else if (e.key === "Enter" && at >= 0 && !(e.target instanceof HTMLButtonElement)) {
        e.preventDefault();
        rows[at]!.open();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [rows, activeKey, disabled]);

  return (
    <ul ref={root} aria-label="Findings, grouped by rule" className="divide-y divide-border">
      {groups.map((g) => {
        if (g.items.length === 1) {
          const f = g.items[0]!;
          return <li key={f.id}><Row f={f} active={activeKey === `f:${f.id}`} onOpen={() => { setActiveKey(`f:${f.id}`); onOpen(f); }} /></li>;
        }
        const open = expanded.has(g.rule);
        return (
          <li key={g.rule}>
            <GroupHeader
              g={g}
              open={open}
              active={activeKey === `g:${g.rule}`}
              onToggle={() => {
                setActiveKey(`g:${g.rule}`);
                setExpanded((s) => { const n = new Set(s); if (n.has(g.rule)) n.delete(g.rule); else n.add(g.rule); return n; });
              }}
            />
            {open ? (
              <ul className="divide-y divide-border border-t border-border bg-surface-sunken/40">
                {g.items.map((f) => (
                  <li key={f.id}><Row f={f} nested active={activeKey === `f:${f.id}`} onOpen={() => { setActiveKey(`f:${f.id}`); onOpen(f); }} /></li>
                ))}
              </ul>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
