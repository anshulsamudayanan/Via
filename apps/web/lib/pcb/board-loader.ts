/**
 * Load a parsed board for the viewer: in a Web Worker when the browser has one (so parsing a large
 * board never blocks the page), on the main thread otherwise (tests, very old browsers).
 */

import { ApiError, type ViaClient } from "@via/api-client";
import type { DesignStats, ViaDef } from "@via/types";

import { boardInfo } from "@/lib/studio/board-info";
import { type BoardObjects, boardObjects } from "@/lib/studio/board-objects";
import { buildScene, type Scene, studioModel } from "@/lib/studio/scene";

import type { BoardInfo, FromWorker, ToWorker } from "./board-protocol";
import { type NetGeometry, netGeometry } from "./overlay";
import { buildRenderModel, type RenderModel } from "./render-model";

export interface LoadedBoard {
  model: RenderModel;
  stats: DesignStats;
  /** Copper of the named nets, for highlighting. */
  nets(names: string[]): Promise<NetGeometry>;
  dispose(): void;
}

/** A board opened in VIA Studio: also its pickable scene and board facts. */
export interface StudioBoard extends LoadedBoard {
  scene: Scene;
  info: BoardInfo;
  /** Zones, drawings and texts as the revision has them. */
  objects: BoardObjects;
  /** A via exactly as parsed. */
  via(index: number): Promise<ViaDef | null>;
}

function normalizedUrl(designId: string, revisionId?: string): string {
  const q = revisionId ? `?revision_id=${encodeURIComponent(revisionId)}` : "";
  return `/api/v1/pcb/${encodeURIComponent(designId)}/normalized${q}`;
}

export function loadBoard(client: ViaClient, designId: string, revisionId: string | undefined, signal: AbortSignal): Promise<LoadedBoard> {
  return load(client, designId, revisionId, signal, false);
}

export function loadStudioBoard(client: ViaClient, designId: string, revisionId: string | undefined, signal: AbortSignal): Promise<StudioBoard> {
  return load(client, designId, revisionId, signal, true) as Promise<StudioBoard>;
}

function load(client: ViaClient, designId: string, revisionId: string | undefined, signal: AbortSignal, studio: boolean): Promise<LoadedBoard | StudioBoard> {
  if (typeof Worker === "undefined") return loadInline(client, designId, revisionId, signal, studio);
  let worker: Worker;
  try {
    worker = new Worker(new URL("./board.worker.ts", import.meta.url), { type: "module" });
  } catch {
    return loadInline(client, designId, revisionId, signal, studio);
  }
  return new Promise<LoadedBoard | StudioBoard>((resolve, reject) => {
    let nextId = 1;
    const pending = new Map<number, (g: NetGeometry) => void>();
    const pendingVias = new Map<number, (v: ViaDef | null) => void>();
    const dispose = () => {
      worker.terminate();
      for (const done of pending.values()) done({ segments: [], circles: [] });
      pending.clear();
      for (const done of pendingVias.values()) done(null);
      pendingVias.clear();
    };
    signal.addEventListener("abort", () => {
      dispose();
      reject(new DOMException("Aborted", "AbortError"));
    }, { once: true });
    worker.onerror = () => {
      dispose();
      // A worker that fails to start (e.g. blocked by policy) falls back to the main thread.
      loadInline(client, designId, revisionId, signal, studio).then(resolve, reject);
    };
    worker.onmessage = (e: MessageEvent<FromWorker>) => {
      const m = e.data;
      if (m.type === "error") {
        dispose();
        reject(new ApiError(m.status, m.code, m.message));
      } else if (m.type === "loaded") {
        resolve({
          model: m.model,
          stats: m.stats,
          nets: (names) =>
            new Promise((done) => {
              const id = nextId++;
              pending.set(id, done);
              worker.postMessage({ type: "nets", id, names } satisfies ToWorker);
            }),
          dispose,
          ...(m.studio
            ? {
                ...m.studio,
                via: (index: number) =>
                  new Promise<ViaDef | null>((done) => {
                    const id = nextId++;
                    pendingVias.set(id, done);
                    worker.postMessage({ type: "via", id, index } satisfies ToWorker);
                  }),
              }
            : {}),
        });
      } else if (m.type === "nets") {
        pending.get(m.id)?.(m.geometry);
        pending.delete(m.id);
      } else if (m.type === "via") {
        pendingVias.get(m.id)?.(m.via);
        pendingVias.delete(m.id);
      }
    };
    worker.postMessage({ type: "load", url: normalizedUrl(designId, revisionId), studio } satisfies ToWorker);
  });
}

async function loadInline(client: ViaClient, designId: string, revisionId: string | undefined, signal: AbortSignal, studio: boolean): Promise<LoadedBoard | StudioBoard> {
  const design = await client.pcb.normalized(designId, revisionId, signal);
  const model = studio ? studioModel(design) : buildRenderModel(design);
  return {
    model,
    stats: design.stats,
    nets: async (names) => netGeometry(design, names),
    dispose: () => undefined,
    ...(studio
      ? {
          scene: buildScene(design, model),
          info: boardInfo(design),
          objects: boardObjects(design),
          via: async (index: number) => design.vias[index] ?? null,
        }
      : {}),
  };
}
