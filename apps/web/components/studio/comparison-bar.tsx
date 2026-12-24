"use client";

import { Spinner } from "@via/ui";
import { AlertTriangle, X } from "lucide-react";

import { VIEWER_COLORS } from "@/lib/pcb/palette";
import { useTheme } from "@/lib/use-theme";

import { useStore, useStudio } from "./context";
import { Act, Acts, Choice, Options } from "./route-options";

/** Under the toolbar while the board is compared with another version: which of the two is shown, and in which colours. */
export function ComparisonBar() {
  const { comparison } = useStudio();
  const { with: other, loading, problem, rows, shown } = useStore(comparison);
  if (!other) return null;
  const { older, newer } = comparison.names;
  const counts = (["added", "removed", "changed"] as const).flatMap((how) => {
    const n = rows?.filter((d) => d.how === how).length;
    return n ? `${n} ${how}` : [];
  });
  return (
    <Options label="Comparison">
      <span className="shrink-0 font-medium">Compare</span>
      <Choice
        label="Board shown"
        options={[
          ["older", <Name key="older" which="older" text={older} />, `Only ${older} (O)`],
          ["both", "Both", `What is different: as it is in ${newer}, and with a broken line as it was in ${older}`],
          ["newer", <Name key="newer" which="newer" text={newer} />, `Only ${newer} (O)`],
        ]}
        value={shown} onChange={comparison.show}
      />
      <span role="status" className="flex min-w-0 shrink-0 items-center gap-1.5 text-muted">
        {loading ? (
          <><Spinner label="" /> Loading r{other.revision_number}</>
        ) : problem ? (
          <><AlertTriangle className="size-3.5 text-warning" aria-hidden="true" />{problem}</>
        ) : (
          counts.join(", ") || "No difference"
        )}
      </span>
      <Acts><Act label="Close" keys="Esc" icon={<X />} onClick={comparison.close} /></Acts>
    </Options>
  );
}

/** A board's name, with the line that its differences are drawn with. */
function Name({ which, text }: { which: "older" | "newer"; text: string }) {
  const color = VIEWER_COLORS[useTheme()][which];
  return (
    <span className="flex items-center gap-1.5">
      <svg viewBox="0 0 16 4" className="h-1 w-4" aria-hidden="true"><path d="M1 2h14" stroke={color} strokeWidth="2.5" strokeDasharray={which === "older" ? "3.5 1.75" : undefined} /></svg>
      {text}
    </span>
  );
}
