import type { ActivityItem } from "@via/types";
import { describe, expect, it } from "vitest";

import { activityKind, collapseRuns, describeActivity, groupByDay, isKnownActivity } from "./activity";

const item = (o: Partial<ActivityItem>): ActivityItem => ({
  id: Math.random().toString(36), action: "analysis.completed", created_at: "2026-11-28T10:00:00Z", actor: { id: "u1", display_name: "Ada" },
  project: { id: "p1", name: "Demo_Board" }, target_type: null, target_id: null, details: {}, ...o,
});

describe("describeActivity", () => {
  it("names the project and what was allowed for a consent event", () => {
    expect(describeActivity(item({ action: "consent.granted", details: { scope: "via_learn_contribution" } }))).toBe("allowed contributions to VIA Learn for Demo_Board");
    expect(describeActivity(item({ action: "consent.granted", details: { scope: "external_ai_processing" } }))).toBe("allowed AI processing for Demo_Board");
    expect(describeActivity(item({ action: "consent.revoked", details: { scope: "supplier_lookup" } }))).toBe("withdrew permission for supplier price lookups for Demo_Board");
  });

  it("has wording for every event the API records, and never shows a raw key for an unknown one", () => {
    const recorded = [
      "ai.explained", "ai.reviewed", "analysis.completed", "analysis.failed", "analysis.requested", "auth.logged_out", "auth.login_failed",
      "auth.login_succeeded", "auth.password_changed", "auth.password_reset_completed", "auth.password_reset_requested", "auth.session_revoked",
      "change_set.applied", "change_set.apply_requested", "change_set.created", "change_set.discarded", "change_set.failed", "change_set.rolled_back",
      "consent.granted", "consent.revoked", "design.converted", "design.deleted", "design.updated", "design.upload_rejected", "design.uploaded", "feedback.submitted",
      "finding.reviewed", "learn.approved", "learn.consent_granted", "learn.consent_revoked", "learn.draft_created", "learn.permissions_set",
      "learn.rejected", "learn.submitted", "learn.verification_set", "learn.withdrawn", "optimization.candidate_decided", "optimization.completed",
      "optimization.requested", "organization.created", "project.archived", "project.created", "project.deleted", "project.member_added",
      "project.member_removed", "project.member_updated", "project.unarchived", "project.updated", "revision.named", "revision.restored", "user.profile_updated", "user.registered",
    ];
    expect(recorded.filter((a) => !isKnownActivity(a))).toEqual([]);
    expect(describeActivity(item({ action: "thing.did_something_new" }))).toBe("thing did something new");
  });

  it("files consent and VIA Learn events under their own kinds", () => {
    expect(activityKind(item({ action: "consent.granted" }))).toBe("consent");
    expect(activityKind(item({ action: "learn.submitted" }))).toBe("learn");
    expect(activityKind(item({ action: "feedback.submitted" }))).toBe("ai");
  });
});

describe("groupByDay", () => {
  it("labels Today and Yesterday and groups by calendar day", () => {
    const now = new Date(2026, 10, 28, 15, 0, 0);
    const at = (d: number, h: number) => new Date(2026, 10, d, h).toISOString();
    const groups = groupByDay([item({ created_at: at(28, 12) }), item({ created_at: at(28, 9) }), item({ created_at: at(27, 20) }), item({ created_at: at(20, 8) })], now);
    expect(groups.map((g) => [g.label, g.items.length])).toEqual([["Today", 2], ["Yesterday", 1], [expect.stringContaining("20"), 1]]);
  });
});

describe("collapseRuns", () => {
  it("merges consecutive identical entries but not different wording, people or projects", () => {
    const a = (details = {}) => item({ details: { findings: 23, revision: 1, ...details } });
    const runs = collapseRuns([a(), a(), a(), a({ findings: 5 }), item({ actor: { id: "u2", display_name: "Bo" }, details: { findings: 5, revision: 1 } }), a({ findings: 5 })]);
    expect(runs.map((r) => r.items.length)).toEqual([3, 1, 1, 1]);
  });
});
