"use client";

import { Skeleton, enter, enterReduced, stagger } from "@via/ui";
import { m, useReducedMotion } from "motion/react";
import { Children, type ReactNode } from "react";

const GRID = "grid gap-6 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4";
/** Only the first screenful animates in; the rest appear with the page. */
const STAGGERED = 12;

export function CardGrid({ children, label }: { children: ReactNode; label: string }) {
  const reduce = useReducedMotion();
  const item = reduce ? enterReduced : enter;
  return (
    <m.ul aria-label={label} className={GRID} variants={stagger(0.04)} initial="hidden" animate="show">
      {Children.toArray(children).map((child, i) => (
        <m.li key={i} variants={i < STAGGERED ? item : undefined} className="min-w-0">
          {child}
        </m.li>
      ))}
    </m.ul>
  );
}

export function CardGridSkeleton({ count = 8 }: { count?: number }) {
  return (
    <div className={GRID} aria-hidden="true">
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="glass-regular flex flex-col gap-4 rounded-2xl p-5">
          <Skeleton className="aspect-[16/10] w-full rounded-xl" />
          <Skeleton className="h-4 w-2/3" />
          <Skeleton className="h-3 w-1/2" />
          <Skeleton className="h-3 w-full" />
        </div>
      ))}
    </div>
  );
}
