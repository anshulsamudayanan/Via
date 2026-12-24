/**
 * Edits that VIA doesn't have yet, kept in this browser until it does: the connection was gone, the person was signed
 * out, or a newer revision came first. They are somebody's work on a private board, so signing out removes them.
 */

import { type Edits, storedEdit, type Transaction } from "./edits";

const PREFIX = "via-unsent:";

/** What one tab has that the server doesn't. */
export interface Unsent {
  readonly revisionId: string;
  /** The server's version that they go on from, and how many of its transactions still hold. */
  readonly version: string | null;
  readonly keep: number;
  /** The same for a request that nobody answered, because it may have arrived. */
  readonly sent: { readonly version: string; readonly keep: number } | null;
  /** All transactions after those that the server has in either case. */
  readonly append: readonly Transaction[];
  readonly cursor: number;
}

/** How many transactions come before `append`. */
export const before = (keep: number, sent: Unsent["sent"]): number => Math.min(keep, sent?.keep ?? keep);

/** The edits as they were in that tab. Null: the server has others by now than the ones they go on from. */
export function resumed(stored: Edits & { readonly version: string | null }, kept: Unsent): Edits | null {
  const { append, cursor, sent } = kept;
  const known = kept.version === stored.version ? kept : sent?.version === stored.version ? sent : null;
  return known && { transactions: [...stored.transactions.slice(0, known.keep), ...append.slice(known.keep - before(kept.keep, sent))], cursor };
}

/** Of what follows the server's transactions, all that is in effect. */
export const inEffect = ({ keep, sent, append, cursor }: Unsent): readonly Transaction[] => append.slice(0, Math.max(0, cursor - before(keep, sent)));

function keys(prefix: string): string[] {
  try {
    return Object.keys(localStorage).filter((k) => k.startsWith(prefix));
  } catch {
    return []; // storage unavailable
  }
}

function remove(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    // Storage unavailable: then there is nothing in it either.
  }
}

/** One person's unsent edits to one design. */
export class UnsentEdits {
  private readonly prefix: string;

  constructor(userId: string, designId: string) {
    this.prefix = `${PREFIX}${userId}:${designId}:`;
  }

  /** Keeps what a tab has, in the place of what it had before. False: the browser has no room for it. */
  keep(tab: string, edits: Unsent): boolean {
    try {
      localStorage.setItem(this.prefix + tab, JSON.stringify(edits));
      return true;
    } catch {
      return false;
    }
  }

  forget(tab: string): void {
    remove(this.prefix + tab);
  }

  all(): { tab: string; edits: Unsent }[] {
    return keys(this.prefix).flatMap((key) => {
      try {
        const kept = JSON.parse(localStorage.getItem(key)!) as Unsent;
        const append = kept.append.map((t) => ({ label: t.label, changes: t.changes.map(storedEdit) }));
        return [{ tab: key.slice(this.prefix.length), edits: { ...kept, append } }];
      } catch {
        return []; // not something that was written here
      }
    });
  }
}

/** To how many designs this browser has edits of somebody's that VIA doesn't have. */
export const unsentDesigns = (userId: string): number => new Set(keys(`${PREFIX}${userId}:`).map((k) => k.split(":")[2])).size;

/** Removes them all, whoever they belong to. */
export const forgetUnsent = (): void => keys(PREFIX).forEach(remove);
