/** What is said about a revision of a design: the same on the design's page and in Studio. */

import type { KiCadReading, LineageEntry, Revision } from "@via/types";

const COUNTED: Record<KiCadReading["differences"][number]["what"], string> = {
  components: "parts", pads: "pads", tracks: "tracks", vias: "vias", zones: "zones", nets: "nets", copper_layers: "copper layers",
};

/** What KiCad found in the file. `ok`: nothing that somebody has to look at. */
export function kicadSays({ version, opens, differences }: KiCadReading): { ok: boolean; text: string } {
  const kicad = version ? `KiCad ${version}` : "KiCad";
  if (!opens) return { ok: false, text: `${kicad} can't open this file.` };
  if (!differences.length) return { ok: true, text: `${kicad} opens this file and counts the same parts, pads, tracks, vias, zones, nets and copper layers as VIA.` };
  const other = differences.map((d) => `${d.kicad} ${COUNTED[d.what]} where VIA reads ${d.via ?? "none"}`);
  return { ok: false, text: `${kicad} opens this file, but counts ${other.join(", ")}.` };
}

/** Where a revision comes from, if it wasn't uploaded. `made`: the design's history. */
export function madeFrom(revision: Pick<Revision, "id" | "parent_revision_id">, revisions: readonly Pick<Revision, "id" | "revision_number">[], made: readonly LineageEntry[] | undefined): { from: number; title: string } | null {
  const from = revisions.find((r) => r.id === revision.parent_revision_id);
  if (!from) return null;
  return { from: from.revision_number, title: made?.find((l) => l.revision_id === revision.id)?.title ?? "Changes" };
}
