"use client";

import { SegmentedControl } from "@via/ui";
import { LayoutGrid, List } from "lucide-react";

import type { ViewMode } from "@/lib/use-view-mode";

export function ViewToggle({ value, onChange }: { value: ViewMode; onChange: (v: ViewMode) => void }) {
  return (
    <SegmentedControl
      aria-label="View"
      value={value}
      onChange={onChange}
      segments={[
        { value: "grid", label: "Grid", icon: <LayoutGrid className="size-3.5" /> },
        { value: "list", label: "List", icon: <List className="size-3.5" /> },
      ]}
      iconOnly
    />
  );
}
