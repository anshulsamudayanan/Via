import type { ActivityItem } from "@via/types";

type Describer = (item: ActivityItem) => string;

const str = (v: unknown) => (typeof v === "string" ? v : "");
const num = (v: unknown) => (typeof v === "number" ? v : null);
const rev = (i: ActivityItem) => (num(i.details.revision) !== null ? ` (r${num(i.details.revision)})` : "");
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const named = (i: ActivityItem, fallback: string) => {
  const name = str(i.details.design) || str(i.details.filename);
  return name ? `"${name}"` : fallback;
};

const SCOPE: Record<string, string> = {
  external_ai_processing: "AI processing",
  via_learn_contribution: "contributions to VIA Learn",
  supplier_lookup: "supplier price lookups",
};
const scope = (i: ActivityItem) => SCOPE[str(i.details.scope)] ?? "data use";
const forProject = (i: ActivityItem) => (i.project ? ` for ${i.project.name}` : "");

const DESCRIPTIONS: Record<string, Describer> = {
  "consent.granted": (i) => `allowed ${scope(i)}${forProject(i)}`,
  "consent.revoked": (i) => `withdrew permission for ${scope(i)}${forProject(i)}`,
  "learn.consent_granted": (i) => `allowed contributions to VIA Learn${forProject(i)}`,
  "learn.consent_revoked": (i) => `withdrew permission for contributions to VIA Learn${forProject(i)}`,
  "learn.draft_created": () => "started a VIA Learn contribution draft",
  "learn.submitted": () => "submitted a contribution to VIA Learn for review",
  "learn.approved": () => "approved a VIA Learn contribution",
  "learn.rejected": () => "rejected a VIA Learn contribution",
  "learn.withdrawn": () => "withdrew a VIA Learn contribution",
  "learn.permissions_set": () => "changed how a VIA Learn contribution may be used",
  "learn.verification_set": (i) => `set a VIA Learn entry to ${str(i.details.verification) || "a new verification level"}`,
  "feedback.submitted": (i) => `gave feedback on an AI recommendation${str(i.details.type) ? ` (${str(i.details.type).replace(/_/g, " ")})` : ""}`,
  "user.registered": () => "created their VIA account",
  "auth.login_succeeded": () => "signed in",
  "auth.login_failed": () => "had a failed sign-in attempt",
  "auth.logged_out": () => "signed out",
  "auth.session_revoked": () => "signed out a device",
  "auth.password_changed": () => "changed their password",
  "auth.password_reset_requested": () => "requested a password reset",
  "auth.password_reset_completed": () => "reset their password",
  "user.profile_updated": () => "updated their profile",
  "organization.created": (i) => `created the organization "${str(i.details.name)}"`,
  "project.created": () => "created the project",
  "project.updated": (i) => {
    const changes = (i.details.changes ?? {}) as Record<string, { to?: unknown } | boolean>;
    const parts: string[] = [];
    if (changes.name && typeof changes.name === "object") parts.push(`renamed it to "${str(changes.name.to)}"`);
    if (changes.description) parts.push("edited the description");
    if (changes.visibility && typeof changes.visibility === "object") parts.push(`made it ${str(changes.visibility.to)}`);
    return parts.length ? parts.join(", ") : "updated the project";
  },
  "project.archived": () => "archived the project",
  "project.unarchived": () => "restored the project from the archive",
  "project.deleted": (i) => `deleted the project "${str(i.details.name)}"`,
  "project.member_added": (i) => `added ${str(i.details.member) || "a member"} as ${str(i.details.role)}`,
  "project.member_updated": (i) => `changed a member's role to ${str(i.details.to)}`,
  "project.member_removed": (i) => (i.details.self ? "left the project" : "removed a member"),
  "design.uploaded": (i) => `uploaded ${named(i, "a board")}${rev(i)}`,
  "design.upload_rejected": (i) => `had an upload rejected${str(i.details.filename) ? ` ("${str(i.details.filename)}")` : ""}`,
  "design.parsed": (i) => {
    const parts = num(i.details.components);
    return `imported revision${rev(i)}${parts !== null ? `: ${plural(parts, "component")}` : ""}`;
  },
  "design.parse_failed": (i) => `could not import revision${rev(i)}${str(i.details.error_code) ? ` (${str(i.details.error_code)})` : ""}`,
  "design.converted": (i) => `converted ${named(i, "a board")} to KiCad${rev(i)}`,
  "design.updated": (i) => `updated the design ${named(i, "")}`.trim(),
  "design.deleted": (i) => `deleted the design ${named(i, "")}`.trim(),
  "analysis.requested": (i) => `started an analysis of ${named(i, "a design")}${rev(i)}`,
  "analysis.completed": (i) => {
    const n = num(i.details.findings);
    return `completed an analysis${rev(i)}${n !== null ? `: ${plural(n, "finding")}` : ""}`;
  },
  "analysis.failed": (i) => `had an analysis fail${str(i.details.error_code) ? ` (${str(i.details.error_code)})` : ""}`,
  "finding.reviewed": (i) => `marked a finding ${str(i.details.status) || "reviewed"}${str(i.details.rule) ? ` (${str(i.details.rule)})` : ""}`,
  "optimization.requested": () => "started an optimization run",
  "optimization.completed": (i) => {
    const n = num(i.details.candidates);
    return `completed an optimization run${n !== null ? `: ${plural(n, "candidate")}` : ""}`;
  },
  "optimization.candidate_decided": (i) => `${str(i.details.status) || "decided on"} an optimization candidate`,
  "change_set.created": (i) => {
    const n = num(i.details.changes);
    return `created a change set${n !== null ? ` with ${plural(n, "change")}` : ""}${rev(i)}`;
  },
  "change_set.apply_requested": (i) => `requested to apply ${str(i.details.title) ? `"${str(i.details.title)}"` : "a change set"}`,
  "change_set.applied": (i) => `applied a change set, creating revision${rev(i)}`,
  "change_set.failed": (i) => `had a change set fail${str(i.details.code) ? ` (${str(i.details.code)})` : ""}`,
  "change_set.rolled_back": (i) => `rolled back ${str(i.details.title) ? `"${str(i.details.title)}"` : "a change set"}`,
  "revision.named": (i) => (str(i.details.name) ? `named revision${rev(i)} "${str(i.details.name)}"` : `took the name of revision${rev(i)} away`),
  "revision.restored": (i) => `made revision${rev(i)} of ${named(i, "a design")} the current one again`,
  "change_set.discarded": (i) => `discarded ${str(i.details.title) ? `"${str(i.details.title)}"` : "a change set"}`,
  "ai.explained": () => "requested an AI explanation (unverified suggestion)",
  "ai.reviewed": () => "requested an AI design review (unverified suggestion)",
};

export type ActivityKind = "account" | "project" | "design" | "analysis" | "change" | "ai" | "consent" | "learn";

export const KIND_LABEL: Record<ActivityKind, string> = {
  account: "Account",
  project: "Projects",
  design: "Designs and imports",
  analysis: "Analysis",
  change: "Change sets",
  ai: "AI",
  consent: "Consent",
  learn: "VIA Learn",
};

/** Broad category, for icons and for hiding account events from engineering feeds. */
export function activityKind(item: ActivityItem): ActivityKind {
  const prefix = item.action.split(".")[0];
  switch (prefix) {
    case "user":
    case "auth":
    case "organization":
      return "account";
    case "design":
      return "design";
    case "analysis":
    case "finding":
    case "optimization":
      return "analysis";
    case "change_set":
      return "change";
    case "ai":
    case "feedback":
      return "ai";
    case "consent":
      return "consent";
    case "learn":
      return "learn";
    default:
      return "project";
  }
}

/** Failures get a danger tone in the feed. */
export function activityFailed(item: ActivityItem): boolean {
  return /\.(failed|parse_failed|upload_rejected|login_failed)$/.test(item.action);
}

/** "some_event.did_thing" -> "some event did thing": an unknown event still reads as words, never a raw key. */
function humanizeAction(action: string): string {
  return action.replace(/[._]/g, " ");
}

export function describeActivity(item: ActivityItem): string {
  return DESCRIPTIONS[item.action]?.(item) ?? humanizeAction(item.action);
}

/** Whether VIA has wording for this event (tests keep this in step with the events the API records). */
export const isKnownActivity = (action: string) => action in DESCRIPTIONS;

export interface DayGroup {
  /** "Today", "Yesterday" or a date. */
  label: string;
  key: string;
  items: ActivityItem[];
}

const dayKey = (d: Date) => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;

/** Newest-first items grouped by local calendar day. */
export function groupByDay(items: ActivityItem[], now: Date = new Date()): DayGroup[] {
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const groups: DayGroup[] = [];
  for (const item of items) {
    const d = new Date(item.created_at);
    const key = dayKey(d);
    let g = groups[groups.length - 1];
    if (!g || g.key !== key) {
      const label = key === dayKey(now) ? "Today" : key === dayKey(yesterday) ? "Yesterday" : d.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric", year: d.getFullYear() === now.getFullYear() ? undefined : "numeric" });
      g = { label, key, items: [] };
      groups.push(g);
    }
    g.items.push(item);
  }
  return groups;
}

export interface ActivityRun {
  /** The newest entry of the run, shown when collapsed. */
  head: ActivityItem;
  items: ActivityItem[];
}

/** Consecutive entries that say exactly the same thing (same person, event, project and wording) become one run. */
export function collapseRuns(items: ActivityItem[]): ActivityRun[] {
  const runs: ActivityRun[] = [];
  const signature = (i: ActivityItem) => `${i.actor?.id ?? ""}|${i.project?.id ?? ""}|${i.action}|${describeActivity(i)}`;
  for (const item of items) {
    const last = runs[runs.length - 1];
    if (last && signature(last.head) === signature(item)) last.items.push(item);
    else runs.push({ head: item, items: [item] });
  }
  return runs;
}
