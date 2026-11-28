import { Boxes, Cpu, Plug } from "lucide-react";

import { FAMILY_LABEL, type PartFamily } from "@/lib/part-family";

const svg = (children: import("react").ReactNode) => (
  <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {children}
  </svg>
);

const ICONS: Record<PartFamily, import("react").ReactNode> = {
  resistor: svg(<path d="M2 12h4l2-5 3 10 3-10 2 5h6" />),
  capacitor: svg(<path d="M2 12h8M14 12h8M10 5v14M14 5v14" />),
  diode: svg(<path d="M2 12h5M17 12h5M7 6l10 6-10 6zM17 6v12" />),
  led: svg(<path d="M2 12h5M17 12h5M7 6l10 6-10 6zM17 6v12M13 3l3-1M16 5l3-1" />),
  inductor: svg(<path d="M2 14h3a3 3 0 0 1 6 0 3 3 0 0 1 6 0 3 3 0 0 1 5 0" />),
  connector: <Plug className="size-4" aria-hidden="true" />,
  ic: <Cpu className="size-4" aria-hidden="true" />,
  other: <Boxes className="size-4" aria-hidden="true" />,
};

/** A small glyph for a part family. The family is a hint read from the footprint name. */
export function PartIcon({ family }: { family: PartFamily }) {
  return (
    <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-surface-sunken text-muted ring-1 ring-border" title={FAMILY_LABEL[family]}>
      {ICONS[family]}
      <span className="sr-only">{FAMILY_LABEL[family]}</span>
    </span>
  );
}
