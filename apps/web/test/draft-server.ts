import { ApiError } from "@via/api-client";
import type { BoardCheck, DesignDraft, DraftFill, DraftProposals, DraftUpdate } from "@via/types";
import { vi } from "vitest";

import { boardCheck } from "./board-check";

const down = new ApiError(0, "network_error", "Could not reach the VIA API.");
const outdated = new ApiError(409, "base_not_current", "The design has a newer revision than the one you edited.");
const conflict = new ApiError(409, "draft_conflict", "This board has been edited in another tab or window.");

/** Follows the rules of via_api/services/drafts.py, so a request that VIA would refuse fails here too. */
export class DraftServer {
  version: string | null = null;
  transactions: DraftUpdate["append"] = [];
  cursor = 0;
  requests: DraftUpdate[] = [];
  /** What happens to the next requests: fails before or after it took effect, or with an answer of its own. */
  next: ("before" | "after" | ApiError)[] = [];
  statuses: object[] = [];
  lastSave: DesignDraft["save"] = null;
  /** Whether nobody has made a newer revision. */
  current = true;
  saved = vi.fn();
  /** What KiCad says to the next requests for the copper of the zones. */
  fills: DraftFill[] = [];
  filledVersions: (string | null)[] = [];
  discarded = 0;
  /** What the revision's own analysis found, and what the next requests for the check of a draft are told. */
  analysis: BoardCheck = boardCheck([], { status: "none" });
  checks: BoardCheck[] = [];
  checkedVersions: (string | null)[] = [];
  /** What the optimizer was asked for, and what the next requests for its proposals are told. */
  asked: { version: string | null; [key: string]: unknown }[] = [];
  proposed: DraftProposals[] = [];

  readonly drafts = {
    get: async (): Promise<DesignDraft> => ({
      version: this.version, cursor: this.cursor, save: this.lastSave, others: [], kicad: true,
      transactions: structuredClone(this.transactions).map((t) => ({ ...t, created_at: "2026-12-22T10:00:00Z" })),
    }),
    update: async (_design: string, body: DraftUpdate) => {
      this.requests.push(structuredClone(body));
      const trouble = this.next.shift();
      if (trouble === "before") throw down;
      if (trouble instanceof ApiError) throw trouble;
      if (body.next_version !== this.version) {
        if (this.version === null && !this.current) throw outdated;
        if (body.version !== this.version) throw conflict;
        if (body.keep > this.transactions.length || body.cursor > body.keep + body.append.length || body.append.length > 500) throw new ApiError(422, "invalid_draft", "The edit history doesn't add up.");
        this.transactions = [...this.transactions.slice(0, body.keep), ...body.append];
        this.cursor = body.cursor;
        this.version = body.next_version;
      }
      if (trouble === "after") throw down;
      return { version: this.version };
    },
    discard: async () => {
      Object.assign(this, { version: null, transactions: [], cursor: 0, discarded: this.discarded + 1 });
    },
    save: async (_design: string, body: { version: string | null }) => {
      this.saved(body);
      if (!this.current) throw outdated;
      if (this.version === null || body.version !== this.version) throw conflict;
      return { id: "cs1" };
    },
    fill: async (_design: string, body: { version: string | null }) => {
      if (body.version !== this.version) throw conflict;
      this.filledVersions.push(body.version);
    },
    filled: async (_design: string, _revision: string, version: string | null): Promise<DraftFill> =>
      this.filledVersions.includes(version) ? (this.fills.shift() ?? { status: "running" }) : { status: "failed", message: "Filling stopped unexpectedly. Please try again." },
    check: async (_design: string, body: { version: string | null }) => {
      if (body.version !== this.version) throw conflict;
      this.checkedVersions.push(body.version);
    },
    checked: async (_design: string, _revision: string, version?: string | null): Promise<BoardCheck> =>
      !version ? this.analysis : this.checkedVersions.includes(version) ? (this.checks.shift() ?? boardCheck([], { status: "running" })) : boardCheck([], { status: "none" }),
    optimize: async (_design: string, body: { version: string | null }) => {
      if (body.version !== this.version) throw conflict;
      return { request: String(this.asked.push(structuredClone(body))) };
    },
    proposals: async (_design: string, _revision: string, version: string | null, request: string): Promise<DraftProposals> =>
      this.asked[Number(request) - 1]?.version === version ? (this.proposed.shift() ?? { status: "running" }) : { status: "none" },
  };
  readonly changes = { status: async () => this.statuses.shift() ?? { status: "applying" } };
}
