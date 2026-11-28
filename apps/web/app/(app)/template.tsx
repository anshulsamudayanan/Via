"use client";

import { m, useReducedMotion } from "motion/react";
import type { ReactNode } from "react";

import { SPRING_SOFT } from "@via/ui";

/** Each navigation fades the page in and lifts it 8px while the blur clears. Fades only under reduced motion. */
export default function AppTemplate({ children }: { children: ReactNode }) {
  const reduce = useReducedMotion();
  return (
    <m.div
      initial={reduce ? { opacity: 0 } : { opacity: 0, y: 8, filter: "blur(4px)" }}
      animate={reduce ? { opacity: 1 } : { opacity: 1, y: 0, filter: "blur(0px)" }}
      transition={SPRING_SOFT}
    >
      {children}
    </m.div>
  );
}
