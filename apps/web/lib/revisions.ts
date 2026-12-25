/** What is said about a revision of a design: the same on the design's page and in Studio. */

import type { ViaClient } from "@via/api-client";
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

/** The same for a revision, whether or not KiCad has opened it. Null: it isn't a KiCad board, so there is nothing to ask KiCad. */
export function kicadOn({ source_format, kicad }: Pick<Revision, "source_format" | "kicad">): { ok: boolean; text: string } | null {
  if (source_format !== "kicad") return null;
  return kicad ? kicadSays(kicad) : { ok: true, text: "KiCad hasn't opened this file." };
}

/** Why a revision's board can't be changed, or null when VIA can write its format. */
export const cantWrite = ({ writable, format_name }: Pick<Revision, "writable" | "format_name">): string | null =>
  writable ? null : `VIA can show and check ${format_name}s, but can't write the format yet. Convert the board to KiCad to change it.`;

/** The KiCad board that VIA has made from a revision, if there is one. */
export const kicadBoardOf = ({ id }: Pick<Revision, "id">, revisions: readonly Revision[]): Revision | undefined =>
  revisions.find((r) => r.parent_revision_id === id && r.conversion && r.status !== "failed");

/** Where a revision comes from, if it wasn't uploaded. `made`: the design's history. */
export function madeFrom(revision: Pick<Revision, "id" | "parent_revision_id">, revisions: readonly Pick<Revision, "id" | "revision_number">[], made: readonly LineageEntry[] | undefined): { from: number; title: string } | null {
  const from = revisions.find((r) => r.id === revision.parent_revision_id);
  if (!from) return null;
  return { from: from.revision_number, title: made?.find((l) => l.revision_id === revision.id)?.title ?? "Changes" };
}

export const POLL_MS = 1000;

/** Waits until VIA has read a revision's file, or couldn't. */
async function settled(client: Pick<ViaClient, "revisions">, revision: Revision, signal: AbortSignal): Promise<Revision> {
  let now = revision;
  while (now.status === "pending" || now.status === "processing") {
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    signal.throwIfAborted();
    now = await client.revisions.get(now.id, signal);
  }
  return now;
}

/** Makes a KiCad board from a revision with a board of another tool. Resolves with the new revision when it can be opened. */
export async function convertToKiCad(client: Pick<ViaClient, "revisions">, id: string, signal: AbortSignal): Promise<Revision> {
  const made = await settled(client, await client.revisions.convert(id), signal);
  signal.throwIfAborted();
  if (made.status === "failed") throw new Error(made.error_message ?? "The board couldn't be converted.");
  return made;
}

/** Has VIA read a revision's file again. If that doesn't work, the board stays as the older version of VIA has read it. */
export async function readAgain(client: Pick<ViaClient, "revisions">, id: string, signal: AbortSignal): Promise<void> {
  try {
    await settled(client, await client.revisions.reimport(id), signal);
  } catch (err) {
    if (signal.aborted) throw err;
  }
}
