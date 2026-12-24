/**
 * Thumbnails are drawn once per revision and kept in this browser (IndexedDB), so listing pages never re-fetch
 * or re-parse a board they have already drawn. Falls back to memory when storage is unavailable.
 */

import { type BoardThumbnail, THUMBNAIL_VERSION } from "./thumbnail";

const DB = "via-thumbnails";
const STORE = "thumbs";
/** A thumbnail this large is drawn live each time rather than stored. */
export const MAX_CACHED_CHARS = 1_500_000;

const memory = new Map<string, BoardThumbnail>();

function open(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function request<T>(db: IDBDatabase, mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>): Promise<T | undefined> {
  return new Promise((resolve) => {
    try {
      const req = run(db.transaction(STORE, mode).objectStore(STORE));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  });
}

export async function getThumbnail(revisionId: string): Promise<BoardThumbnail | null> {
  const hit = memory.get(revisionId);
  if (hit) return hit;
  const db = await open();
  if (!db) return null;
  const stored = await request<BoardThumbnail>(db, "readonly", (s) => s.get(revisionId));
  db.close();
  if (!stored || stored.version !== THUMBNAIL_VERSION) return null;
  memory.set(revisionId, stored);
  return stored;
}

export async function putThumbnail(revisionId: string, thumb: BoardThumbnail): Promise<void> {
  memory.set(revisionId, thumb);
  if (thumb.top.length + thumb.bottom.length > MAX_CACHED_CHARS) return;
  const db = await open();
  if (!db) return;
  await request(db, "readwrite", (s) => s.put(thumb, revisionId));
  db.close();
}

/** Removes all of them: they are drawings of boards that only signed-in people may see. */
export function forgetThumbnails(): void {
  memory.clear();
  try {
    indexedDB.deleteDatabase(DB);
  } catch {
    // Storage unavailable: then there is nothing in it either.
  }
}
