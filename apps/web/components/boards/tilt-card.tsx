"use client";

import { cn, SPRING } from "@via/ui";
import { m, useMotionValue, useReducedMotion, useSpring, useTransform } from "motion/react";
import { type ReactNode, useState } from "react";

/**
 * A card that lifts and tilts a few degrees toward the pointer. Pointer-only (touch has no hover) and off under
 * reduced motion. `children` receives whether the card is hovered or focused, so a hero can cross-fade.
 */
export function TiltCard({ children, className }: { children: (active: boolean) => ReactNode; className?: string }) {
  const reduce = useReducedMotion();
  const [active, setActive] = useState(false);
  const px = useMotionValue(0);
  const py = useMotionValue(0);
  const rx = useSpring(useTransform(py, [-0.5, 0.5], [3, -3]), SPRING);
  const ry = useSpring(useTransform(px, [-0.5, 0.5], [-3, 3]), SPRING);
  return (
    <m.div
      className={cn("group relative [perspective:900px]", className)}
      onPointerEnter={(e) => e.pointerType === "mouse" && setActive(true)}
      onPointerLeave={() => {
        setActive(false);
        px.set(0);
        py.set(0);
      }}
      onPointerMove={(e) => {
        if (reduce || e.pointerType !== "mouse") return;
        const b = e.currentTarget.getBoundingClientRect();
        px.set((e.clientX - b.left) / b.width - 0.5);
        py.set((e.clientY - b.top) / b.height - 0.5);
      }}
      onFocusCapture={() => setActive(true)}
      onBlurCapture={() => setActive(false)}
      animate={reduce ? undefined : { y: active ? -3 : 0 }}
      transition={SPRING}
      style={reduce ? undefined : { rotateX: rx, rotateY: ry, transformStyle: "preserve-3d" }}
    >
      {children(active)}
    </m.div>
  );
}
