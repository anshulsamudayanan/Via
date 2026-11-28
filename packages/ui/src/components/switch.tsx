"use client";

import { m } from "motion/react";

import { cn } from "../cn";
import { SPRING } from "../motion";

/** An on/off setting that takes effect at once. A button with role="switch": Space or Enter toggles it. */
export function Switch({
  checked,
  onCheckedChange,
  disabled,
  className,
  ...aria
}: {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  className?: string;
  "aria-label"?: string;
  "aria-labelledby"?: string;
  "aria-describedby"?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onCheckedChange(!checked)}
      className={cn(
        "relative inline-flex h-6 w-10 shrink-0 items-center rounded-full ring-1 ring-border-strong ring-inset transition-colors duration-150 disabled:opacity-50",
        checked ? "bg-accent" : "bg-surface-sunken",
        className,
      )}
      {...aria}
    >
      <m.span
        aria-hidden="true"
        className="block size-4.5 rounded-full bg-foreground shadow-sm"
        animate={{ x: checked ? 18 : 3 }}
        transition={SPRING}
      />
    </button>
  );
}
