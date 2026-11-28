"use client";

import { cn, SPRING } from "@via/ui";
import { LayoutGroup, m } from "motion/react";
import { useId } from "react";

/** Page-level tabs. The underline glides between them (shared layoutId). Each tab is a button that sets a URL param. */
export function TabNav<T extends string>({
  label,
  tabs,
  value,
  onChange,
}: {
  label: string;
  tabs: { value: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
}) {
  const id = useId();
  return (
    <LayoutGroup id={id}>
      <nav aria-label={label} className="mb-6 flex flex-wrap gap-1 border-b border-border">
        {tabs.map((t) => {
          const active = t.value === value;
          return (
            <button
              key={t.value}
              type="button"
              aria-current={active ? "page" : undefined}
              onClick={() => (active ? null : onChange(t.value))}
              className={cn("relative px-3.5 py-2.5 text-[14px] transition-colors duration-100", active ? "font-medium text-foreground" : "text-muted hover:text-foreground")}
            >
              {t.label}
              {active ? <m.span layoutId="tab-underline" transition={SPRING} className="absolute inset-x-0 -bottom-px h-0.5 rounded-full bg-accent" aria-hidden="true" /> : null}
            </button>
          );
        })}
      </nav>
    </LayoutGroup>
  );
}
