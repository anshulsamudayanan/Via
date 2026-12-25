import type { ViaClient } from "@via/api-client";
import type { DesignDetail, MeResponse, Page, Project, Revision } from "@via/types";
import { ToastProvider, TooltipProvider } from "@via/ui";
import { render } from "@testing-library/react";
import type { ReactNode } from "react";
import { vi } from "vitest";

import { ApiProvider } from "@/components/api-context";
import { SessionContext } from "@/components/session";

export const me: MeResponse = {
  user: { id: "u1", email: "ada@example.com", display_name: "Ada Lovelace", email_verified_at: null, learn_reviewer: false, created_at: "2026-11-01T10:00:00Z" },
  organizations: [{ id: "o1", name: "Ada Lovelace's workspace", slug: "u-1", is_personal: true, role: "owner" }],
};

export function project(overrides: Partial<Project> = {}): Project {
  return {
    id: "p1",
    name: "Motor Controller",
    description: "BLDC driver",
    visibility: "private",
    organization: { id: "o1", name: "Ada Lovelace's workspace", is_personal: true },
    owner: { id: "u1", display_name: "Ada Lovelace" },
    my_role: "owner",
    design_count: 0,
    archived_at: null,
    created_at: "2026-11-01T10:00:00Z",
    updated_at: "2026-11-20T10:00:00Z",
    ...overrides,
  };
}

export function revision(overrides: Partial<Revision> = {}): Revision {
  return {
    id: "r1", design_id: "d1", project_id: "p1", revision_number: 1, name: null, parent_revision_id: null, status: "ready", source_format: "kicad", format_name: "KiCad PCB", writable: true, y_axis: "down", kicad: null, conversion: null,
    source_sha256: "a".repeat(64), parser_version: "0.1.0", schema_version: "1.3.0", outdated: false, imported_at: "2026-11-21T10:00:00Z",
    error_code: null, error_message: null, warnings: [],
    object_counts: { component_count: 4, net_count: 3, layer_count: 18, copper_layer_count: 2 },
    created_by: { id: "u1", display_name: "Ada Lovelace" }, created_at: "2026-11-21T10:00:00Z",
    source_file: { id: "f1", kind: "source", original_filename: "board.kicad_pcb", content_type: "application/octet-stream", size_bytes: 512, sha256: "a".repeat(64), created_at: "2026-11-21T10:00:00Z", revision_id: "r1" },
    ...overrides,
  };
}

export function design(overrides: Partial<DesignDetail> = {}): DesignDetail {
  const rev = revision();
  return {
    id: "d1", project_id: "p1", name: "Motor board", description: "", created_by: { id: "u1", display_name: "Ada Lovelace" },
    created_at: "2026-11-21T10:00:00Z", updated_at: "2026-11-21T10:00:00Z", revision_count: 1,
    current_revision: rev, latest_revision: rev, revisions: [rev], ...overrides,
  };
}

export function page<T>(items: T[], total = items.length): Page<T> {
  return { items, total, limit: 25, offset: 0 };
}

/** A client whose methods are all vi.fn(); override what a test needs. */
export function mockClient(overrides: Record<string, Record<string, unknown>> = {}): ViaClient {
  const base = {
    health: { live: vi.fn(), ready: vi.fn().mockResolvedValue({ status: "ok", version: "test", checks: {} }) },
    auth: { register: vi.fn(), login: vi.fn(), logout: vi.fn(), me: vi.fn(), sessions: vi.fn(), revokeSession: vi.fn(), requestPasswordReset: vi.fn(), confirmPasswordReset: vi.fn() },
    users: { updateMe: vi.fn(), changePassword: vi.fn() },
    organizations: { list: vi.fn(), create: vi.fn() },
    projects: { list: vi.fn().mockResolvedValue(page([])), summary: vi.fn().mockResolvedValue({ active: 0, archived: 0, designs: 0, imports_7d: 0, analyses_7d: 0 }), get: vi.fn(), create: vi.fn(), update: vi.fn(), archive: vi.fn(), unarchive: vi.fn(), delete: vi.fn(), members: vi.fn(), addMember: vi.fn(), updateMember: vi.fn(), removeMember: vi.fn() },
    activity: { list: vi.fn().mockResolvedValue(page([])) },
    components: { parts: vi.fn().mockResolvedValue({ ...page([]), placements: 0, designs: 0 }) },
    designs: { list: vi.fn().mockResolvedValue([]), browse: vi.fn().mockResolvedValue(page([])), get: vi.fn(), update: vi.fn(), delete: vi.fn() },
    revisions: { get: vi.fn(), reimport: vi.fn(), convert: vi.fn(), rename: vi.fn(), restore: vi.fn() },
    files: { list: vi.fn().mockResolvedValue([]), downloadUrl: (id: string) => `/api/v1/files/${id}/download` },
    pcb: {
      limits: vi.fn().mockResolvedValue({ max_upload_bytes: 1024, formats: [{ id: "kicad", name: "KiCad PCB", extensions: [".kicad_pcb"], writable: true }] }),
      summary: vi.fn(), components: vi.fn(), nets: vi.fn(), layers: vi.fn(), upload: vi.fn(), normalized: vi.fn().mockReturnValue(new Promise(() => {})),
    },
    analysis: { checks: vi.fn(), browseRuns: vi.fn().mockResolvedValue(page([])), browseFindings: vi.fn().mockResolvedValue({ ...page([]), by_severity: {}, designs_analysed: 0 }), start: vi.fn(), runs: vi.fn().mockResolvedValue(page([])), run: vi.fn(), findings: vi.fn(), finding: vi.fn(), review: vi.fn(), compare: vi.fn() },
    ai: {
      status: vi.fn().mockResolvedValue({ enabled: false, provider: "disabled", text: false, structured_output: false, embeddings: false, external: false, default_model: null }),
      consent: vi.fn(), grantConsent: vi.fn(), explain: vi.fn(), explainFinding: vi.fn(), review: vi.fn(),
      recommendations: vi.fn().mockResolvedValue([]), decideRecommendation: vi.fn(), componentMatches: vi.fn(),
    },
    learn: {
      meta: vi.fn().mockResolvedValue({ categories: [], verification_levels: [], is_reviewer: false, policy_version: "v", retrieval: { method: "postgres_full_text", semantic: false, note: "Keyword search." } }),
      search: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 25, offset: 0 }), entry: vi.fn(), versions: vi.fn().mockResolvedValue([]),
      contributions: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 25, offset: 0 }), contribute: vi.fn(), contributeRecommendation: vi.fn(),
      submit: vi.fn(), deleteDraft: vi.fn(), withdraw: vi.fn(), setPermissions: vi.fn(),
      reviewQueue: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 25, offset: 0 }), review: vi.fn(), setVerification: vi.fn(),
      feedback: vi.fn(), feedbackHistory: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 25, offset: 0 }),
      consent: vi.fn(), grantConsent: vi.fn(), revokeConsent: vi.fn(), evaluation: vi.fn(), globalEvaluation: vi.fn(),
    },
    optimization: { start: vi.fn(), runs: vi.fn().mockResolvedValue([]), run: vi.fn(), candidates: vi.fn(), compare: vi.fn(), candidate: vi.fn(), decide: vi.fn(), reportUrl: vi.fn(() => "/report.md"), supplierStatus: vi.fn().mockResolvedValue({ provider: "mouser", configured: false }), supplierConsent: vi.fn().mockResolvedValue({ granted: false, granted_at: null, policy_version: "v" }), grantSupplierConsent: vi.fn(), revokeSupplierConsent: vi.fn() },
    changes: {
      create: vi.fn(), list: vi.fn().mockResolvedValue([]), get: vi.fn(), preview: vi.fn(), removeChange: vi.fn(), discard: vi.fn(), apply: vi.fn(),
      rollback: vi.fn(), downloadUrl: (id: string) => `/api/v1/change-sets/${id}/download`, lineage: vi.fn().mockResolvedValue([]), compare: vi.fn(),
      status: vi.fn(),
    },
    drafts: {
      get: vi.fn().mockResolvedValue({ version: null, cursor: 0, transactions: [], save: null, others: [] }), update: vi.fn(), discard: vi.fn(), save: vi.fn(),
      check: vi.fn(), checked: vi.fn().mockResolvedValue({ status: "none", message: null, run_id: null, findings: [], checks: [], zones: null, compared_with: null, resolved: [] }),
      optimize: vi.fn(), proposals: vi.fn(), explain: vi.fn(),
    },
    request: vi.fn(),
  } as Record<string, unknown>;
  for (const [k, v] of Object.entries(overrides)) base[k] = { ...(base[k] as object), ...v };
  return base as unknown as ViaClient;
}

export function renderWith(ui: ReactNode, client: ViaClient, session: boolean | { me: MeResponse } = true) {
  const sessionValue = { me: typeof session === "object" ? session.me : me, setMe: vi.fn(), signOut: vi.fn() };
  return render(
    <ApiProvider client={client}>
      <TooltipProvider>
        <ToastProvider>{session ? <SessionContext.Provider value={sessionValue}>{ui}</SessionContext.Provider> : ui}</ToastProvider>
      </TooltipProvider>
    </ApiProvider>,
  );
}

export const router = { push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), back: vi.fn(), forward: vi.fn(), prefetch: vi.fn() };
export const navigation = { search: new URLSearchParams(), pathname: "/" };
