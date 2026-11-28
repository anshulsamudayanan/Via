"use client";

import { SegmentedControl } from "@via/ui";
import { Rows2, Rows3 } from "lucide-react";

import { setDensity, useDensity } from "@/lib/use-density";

/** Comfortable / Compact table rows. Stored in this browser only. */
export function DensityToggle() {
  const density = useDensity();
  return (
    <SegmentedControl
      aria-label="Table density"
      value={density}
      onChange={setDensity}
      segments={[
        { value: "comfortable", label: "Comfortable", icon: <Rows2 className="size-3.5" /> },
        { value: "compact", label: "Compact", icon: <Rows3 className="size-3.5" /> },
      ]}
      iconOnly
    />
  );
}
