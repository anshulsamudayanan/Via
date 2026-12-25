import type {
  AIFocus,
  AIOutput,
  AIStatus,
  CandidateDetail,
  Candidate,
  ChangeInput,
  ChangePreview,
  ChangeSet,
  ComponentMatch,
  ConsentStatus,
  LineageEntry,
  SupplierConsent,
  ContributionInput,
  Evaluation,
  FeedbackItem,
  FeedbackType,
  LearnCategory,
  LearnConsent,
  LearnEntry,
  LearnMeta,
  LearnStatus,
  LearnVerification,
  LearnVersion,
  OptimizationComparison,
  OptimizationGoals,
  OptimizationRun,
  Recommendation,
  RevisionComparison,
  ActivityItem,
  AnalysisComparison,
  AnalysisRun,
  AnalysisStatus,
  BoardCheck,
  BoardSummary,
  CheckInfo,
  FindingDetail,
  FindingFilters,
  FindingPage,
  FindingStatus,
  Design,
  DesignDetail,
  DesignDraft,
  DesignEdit,
  DesignListItem,
  DraftFill,
  DraftProposals,
  DraftUpdate,
  EditsHere,
  FindingListPage,
  PartListPage,
  PartSort,
  RunListItem,
  Severity,
  DesignSort,
  DesignStatusFilter,
  ImportResponse,
  PCBDesign,
  PcbComponent,
  PcbLayer,
  PcbNet,
  ProjectFile,
  Revision,
  UploadLimits,
  ErrorResponse,
  LivenessResponse,
  MeResponse,
  Message,
  Organization,
  Page,
  Project,
  ProjectMember,
  ProjectRole,
  ProjectSort,
  ProjectStatusFilter,
  ProjectSummary,
  ProjectVisibility,
  ReadinessResponse,
  SessionInfo,
} from "@via/types";

/**
 * Typed client for the VIA API.
 *
 * The browser talks to the API through the web app's same-origin `/api/*`
 * rewrite, so the default `baseUrl` is "". Cookies are sent automatically
 * (same-origin). No credentials or storage secrets ever live in the client.
 */

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId: string | null;
  readonly details: unknown;

  constructor(status: number, code: string, message: string, requestId: string | null = null, details?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.requestId = requestId;
    this.details = details;
  }

  /** True when the API could not be reached at all (network error, proxy down). */
  get isNetworkError(): boolean {
    return this.status === 0;
  }
}

export interface UploadOptions {
  projectId: string;
  file: File;
  designId?: string;
  name?: string;
  /** Called with bytes sent and total while the file uploads. */
  onProgress?: (loaded: number, total: number) => void;
  signal?: AbortSignal;
}

export interface ClientOptions {
  baseUrl?: string;
  fetch?: typeof fetch;
  /** XMLHttpRequest implementation (tests). */
  xhr?: typeof XMLHttpRequest;
}

interface RequestOptions {
  method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  body?: unknown;
  signal?: AbortSignal;
  /** HTTP statuses (besides 2xx) whose body is a valid typed response, e.g. readiness 503. */
  acceptStatuses?: number[];
  /** Finish the request even when the page is left meanwhile, if it is small enough for that. */
  keepalive?: boolean;
}

/** Browsers refuse more than 64 KiB with `keepalive`. A character takes up to three bytes. */
const MAX_KEEPALIVE_CHARS = 20_000;

const UNSAFE_METHODS = new Set(["POST", "PATCH", "PUT", "DELETE"]);

function isErrorResponse(value: unknown): value is ErrorResponse {
  if (typeof value !== "object" || value === null || !("error" in value)) return false;
  const err = (value as { error: unknown }).error;
  return typeof err === "object" && err !== null && "code" in err && "message" in err;
}

function parseErrorBody(status: number, text: string, requestId: string | null): ApiError {
  try {
    const data: unknown = JSON.parse(text);
    if (isErrorResponse(data)) {
      const { code, message, request_id, details } = data.error;
      return new ApiError(status, code, message, request_id, details);
    }
  } catch {
    // fall through
  }
  return new ApiError(status, "http_error", `The API returned HTTP ${status}.`, requestId);
}

export function createViaClient(options: ClientOptions = {}) {
  const baseUrl = (options.baseUrl ?? "").replace(/\/$/, "");
  const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis);

  async function request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
    const method = opts.method ?? "GET";
    const headers: Record<string, string> = { Accept: "application/json" };
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    // CSRF defence: the API requires this header on cookie-authenticated unsafe requests.
    if (UNSAFE_METHODS.has(method)) headers["X-VIA-Request"] = "1";
    const body = opts.body === undefined ? undefined : JSON.stringify(opts.body);

    let response: Response;
    try {
      response = await doFetch(`${baseUrl}${path}`, {
        method,
        headers,
        body,
        keepalive: opts.keepalive && (body?.length ?? 0) <= MAX_KEEPALIVE_CHARS,
        credentials: "same-origin",
        signal: opts.signal,
      });
    } catch (cause) {
      if (cause instanceof DOMException && cause.name === "AbortError") throw cause;
      throw new ApiError(0, "network_error", "Could not reach the VIA API. Check your connection and try again.");
    }

    const text = await response.text();
    let data: unknown = undefined;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = undefined;
      }
    }

    if (response.ok || opts.acceptStatuses?.includes(response.status)) {
      if (data === undefined && text) {
        throw new ApiError(response.status, "invalid_response", "The API returned an unexpected response.");
      }
      return data as T;
    }
    if (isErrorResponse(data)) {
      const { code, message, request_id, details } = data.error;
      throw new ApiError(response.status, code, message, request_id, details);
    }
    throw new ApiError(
      response.status,
      "http_error",
      `The API returned HTTP ${response.status}.`,
      response.headers.get("x-request-id"),
    );
  }

  const q = (params: Record<string, string | number | boolean | undefined | null>) => {
    const search = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") search.set(k, String(v));
    const s = search.toString();
    return s ? `?${s}` : "";
  };
  const enc = encodeURIComponent;

  return {
    request,
    health: {
      live: (signal?: AbortSignal) => request<LivenessResponse>("/api/v1/health", { signal }),
      ready: (signal?: AbortSignal) =>
        request<ReadinessResponse>("/api/v1/health/ready", { signal, acceptStatuses: [503] }),
    },
    auth: {
      register: (body: { email: string; password: string; display_name: string }) =>
        request<MeResponse>("/api/v1/auth/register", { method: "POST", body }),
      login: (body: { email: string; password: string }) =>
        request<MeResponse>("/api/v1/auth/login", { method: "POST", body }),
      logout: () => request<Message>("/api/v1/auth/logout", { method: "POST" }),
      me: (signal?: AbortSignal) => request<MeResponse>("/api/v1/auth/me", { signal }),
      sessions: () => request<SessionInfo[]>("/api/v1/auth/sessions"),
      revokeSession: (id: string) => request<void>(`/api/v1/auth/sessions/${enc(id)}`, { method: "DELETE" }),
      requestPasswordReset: (email: string) =>
        request<Message>("/api/v1/auth/password-reset/request", { method: "POST", body: { email } }),
      confirmPasswordReset: (token: string, new_password: string) =>
        request<Message>("/api/v1/auth/password-reset/confirm", { method: "POST", body: { token, new_password } }),
    },
    users: {
      updateMe: (body: { display_name: string }) => request<MeResponse>("/api/v1/users/me", { method: "PATCH", body }),
      changePassword: (current_password: string, new_password: string) =>
        request<Message>("/api/v1/users/me/password", { method: "POST", body: { current_password, new_password } }),
    },
    organizations: {
      list: () => request<Organization[]>("/api/v1/organizations"),
      create: (name: string) => request<Organization>("/api/v1/organizations", { method: "POST", body: { name } }),
    },
    projects: {
      list: (
        params: {
          q?: string;
          status?: ProjectStatusFilter;
          organization_id?: string;
          sort?: ProjectSort;
          limit?: number;
          offset?: number;
        } = {},
        signal?: AbortSignal,
      ) => request<Page<Project>>(`/api/v1/projects${q(params)}`, { signal }),
      summary: (signal?: AbortSignal) => request<ProjectSummary>("/api/v1/projects/summary", { signal }),
      get: (id: string, signal?: AbortSignal) => request<Project>(`/api/v1/projects/${enc(id)}`, { signal }),
      create: (body: { name: string; description?: string; organization_id?: string; visibility?: ProjectVisibility }) =>
        request<Project>("/api/v1/projects", { method: "POST", body }),
      update: (id: string, body: { name?: string; description?: string; visibility?: ProjectVisibility }) =>
        request<Project>(`/api/v1/projects/${enc(id)}`, { method: "PATCH", body }),
      archive: (id: string) => request<Project>(`/api/v1/projects/${enc(id)}/archive`, { method: "POST" }),
      unarchive: (id: string) => request<Project>(`/api/v1/projects/${enc(id)}/unarchive`, { method: "POST" }),
      delete: (id: string) => request<void>(`/api/v1/projects/${enc(id)}`, { method: "DELETE" }),
      members: (id: string) => request<ProjectMember[]>(`/api/v1/projects/${enc(id)}/members`),
      addMember: (id: string, email: string, role: Exclude<ProjectRole, "owner">) =>
        request<ProjectMember>(`/api/v1/projects/${enc(id)}/members`, { method: "POST", body: { email, role } }),
      updateMember: (id: string, userId: string, role: Exclude<ProjectRole, "owner">) =>
        request<ProjectMember>(`/api/v1/projects/${enc(id)}/members/${enc(userId)}`, { method: "PATCH", body: { role } }),
      removeMember: (id: string, userId: string) =>
        request<void>(`/api/v1/projects/${enc(id)}/members/${enc(userId)}`, { method: "DELETE" }),
    },
    activity: {
      list: (params: { project_id?: string; limit?: number; offset?: number } = {}) =>
        request<Page<ActivityItem>>(`/api/v1/activity${q(params)}`),
    },
    designs: {
      list: (projectId: string, signal?: AbortSignal) =>
        request<Design[]>(`/api/v1/designs${q({ project_id: projectId })}`, { signal }),
      browse: (
        params: {
          q?: string;
          status?: DesignStatusFilter;
          project_id?: string;
          include_archived?: boolean;
          sort?: DesignSort;
          limit?: number;
          offset?: number;
        } = {},
        signal?: AbortSignal,
      ) => request<Page<DesignListItem>>(`/api/v1/designs/browse${q({ ...params, include_archived: params.include_archived || undefined })}`, { signal }),
      get: (id: string, signal?: AbortSignal) => request<DesignDetail>(`/api/v1/designs/${enc(id)}`, { signal }),
      update: (id: string, body: { name?: string; description?: string }) =>
        request<DesignDetail>(`/api/v1/designs/${enc(id)}`, { method: "PATCH", body }),
      delete: (id: string) => request<void>(`/api/v1/designs/${enc(id)}`, { method: "DELETE" }),
    },
    components: {
      /** Parts in the current revision of every accessible design, grouped by value and footprint. */
      parts: (
        params: { q?: string; project_id?: string; include_archived?: boolean; sort?: PartSort; limit?: number; offset?: number } = {},
        signal?: AbortSignal,
      ) => request<PartListPage>(`/api/v1/components/parts${q({ ...params, include_archived: params.include_archived || undefined })}`, { signal }),
    },
    learn: {
      meta: (signal?: AbortSignal) => request<LearnMeta>("/api/v1/learn/meta", { signal }),
      search: (
        params: { q?: string; category?: LearnCategory; verification?: LearnVerification; limit?: number; offset?: number } = {},
        signal?: AbortSignal,
      ) => request<Page<LearnEntry>>(`/api/v1/learn/entries${q(params)}`, { signal }),
      entry: (id: string, signal?: AbortSignal) => request<LearnEntry>(`/api/v1/learn/entries/${enc(id)}`, { signal }),
      versions: (id: string, signal?: AbortSignal) => request<LearnVersion[]>(`/api/v1/learn/entries/${enc(id)}/versions`, { signal }),
      contributions: (params: { status?: LearnStatus; limit?: number; offset?: number } = {}, signal?: AbortSignal) =>
        request<Page<LearnEntry>>(`/api/v1/learn/contributions${q(params)}`, { signal }),
      contribute: (body: ContributionInput) => request<LearnEntry>("/api/v1/learn/contributions", { method: "POST", body }),
      /** A scrubbed draft from one of the project's recommendations (project owner, with Learn consent). */
      contributeRecommendation: (recommendationId: string, category?: LearnCategory) =>
        request<LearnEntry>(`/api/v1/recommendations/${enc(recommendationId)}/contribute`, { method: "POST", body: category ? { category } : {} }),
      submit: (id: string) => request<LearnEntry>(`/api/v1/learn/contributions/${enc(id)}/submit`, { method: "POST" }),
      deleteDraft: (id: string) => request<void>(`/api/v1/learn/contributions/${enc(id)}`, { method: "DELETE" }),
      withdraw: (id: string) => request<LearnEntry>(`/api/v1/learn/contributions/${enc(id)}/withdraw`, { method: "POST" }),
      setPermissions: (id: string, body: { library_visible?: boolean; ai_retrieval?: boolean }) =>
        request<LearnEntry>(`/api/v1/learn/contributions/${enc(id)}/permissions`, { method: "PUT", body }),
      reviewQueue: (params: { limit?: number; offset?: number } = {}, signal?: AbortSignal) =>
        request<Page<LearnEntry>>(`/api/v1/learn/review${q(params)}`, { signal }),
      review: (id: string, body: { decision: "approve" | "reject"; note?: string; verification_status?: LearnVerification; verification_basis?: string }) =>
        request<LearnEntry>(`/api/v1/learn/contributions/${enc(id)}/review`, { method: "POST", body }),
      setVerification: (id: string, body: { verification_status: LearnVerification; verification_basis?: string }) =>
        request<LearnEntry>(`/api/v1/learn/entries/${enc(id)}/verification`, { method: "PUT", body }),
      feedback: (recommendationId: string, body: { feedback_type: FeedbackType; explanation?: string }) =>
        request<FeedbackItem>(`/api/v1/recommendations/${enc(recommendationId)}/feedback`, { method: "POST", body }),
      feedbackHistory: (
        params: { project_id?: string; recommendation_id?: string; mine?: boolean; limit?: number; offset?: number } = {},
        signal?: AbortSignal,
      ) => request<Page<FeedbackItem>>(`/api/v1/learn/feedback${q({ ...params, mine: params.mine || undefined })}`, { signal }),
      consent: (projectId: string, signal?: AbortSignal) => request<LearnConsent>(`/api/v1/projects/${enc(projectId)}/learn-consent`, { signal }),
      grantConsent: (projectId: string) => request<LearnConsent>(`/api/v1/projects/${enc(projectId)}/learn-consent`, { method: "PUT" }),
      revokeConsent: (projectId: string, withdrawExisting = true) =>
        request<LearnConsent>(`/api/v1/projects/${enc(projectId)}/learn-consent${q({ withdraw_existing: withdrawExisting })}`, { method: "DELETE" }),
      evaluation: (projectId?: string, signal?: AbortSignal) =>
        request<Evaluation>(`/api/v1/learn/evaluation${q({ project_id: projectId })}`, { signal }),
      globalEvaluation: (signal?: AbortSignal) => request<Evaluation>("/api/v1/learn/evaluation/global", { signal }),
    },
    revisions: {
      get: (id: string, signal?: AbortSignal) => request<Revision>(`/api/v1/revisions/${enc(id)}`, { signal }),
      /** Reads the file of an `outdated` revision again; follow it with `get` until it is ready. */
      reimport: (id: string) => request<Revision>(`/api/v1/revisions/${enc(id)}/reimport`, { method: "POST" }),
      /** Makes a KiCad board from a board of another tool, as the design's next revision; follow that with `get` until it is ready. */
      convert: (id: string) => request<Revision>(`/api/v1/revisions/${enc(id)}/convert`, { method: "POST" }),
      /** Null takes the name away. */
      rename: (id: string, name: string | null) => request<Revision>(`/api/v1/revisions/${enc(id)}`, { method: "PATCH", body: { name } }),
      /** Makes it the design's current revision again. */
      restore: (id: string) => request<Revision>(`/api/v1/revisions/${enc(id)}/restore`, { method: "POST" }),
    },
    files: {
      list: (projectId: string) => request<ProjectFile[]>(`/api/v1/files${q({ project_id: projectId })}`),
      /** Same-origin URL; the browser sends the session cookie. */
      downloadUrl: (id: string) => `${baseUrl}/api/v1/files/${enc(id)}/download`,
    },
    analysis: {
      checks: () => request<CheckInfo[]>("/api/v1/analysis/checks"),
      /** Analysis runs across every accessible project, newest first. */
      browseRuns: (
        params: { status?: AnalysisStatus; project_id?: string; include_archived?: boolean; limit?: number; offset?: number } = {},
        signal?: AbortSignal,
      ) => request<Page<RunListItem>>(`/api/v1/analysis/runs${q({ ...params, include_archived: params.include_archived || undefined })}`, { signal }),
      /** Findings of each design's latest succeeded analysis, most severe first. */
      browseFindings: (
        params: {
          severity?: Severity;
          category?: string;
          status?: FindingStatus | "all";
          q?: string;
          project_id?: string;
          include_archived?: boolean;
          limit?: number;
          offset?: number;
        } = {},
        signal?: AbortSignal,
      ) => request<FindingListPage>(`/api/v1/analysis/findings${q({ ...params, include_archived: params.include_archived || undefined })}`, { signal }),
      start: (designId: string, body: { revision_id?: string; checks?: string[] } = {}) =>
        request<AnalysisRun>(`/api/v1/designs/${enc(designId)}/analysis-runs`, { method: "POST", body }),
      runs: (designId: string, params: { limit?: number; offset?: number } = {}, signal?: AbortSignal) =>
        request<Page<AnalysisRun>>(`/api/v1/designs/${enc(designId)}/analysis-runs${q(params)}`, { signal }),
      run: (runId: string, signal?: AbortSignal) => request<AnalysisRun>(`/api/v1/analysis-runs/${enc(runId)}`, { signal }),
      findings: (runId: string, filters: FindingFilters = {}, signal?: AbortSignal) =>
        request<FindingPage>(`/api/v1/analysis-runs/${enc(runId)}/findings${q({ ...filters })}`, { signal }),
      finding: (findingId: string, signal?: AbortSignal) =>
        request<FindingDetail>(`/api/v1/findings/${enc(findingId)}`, { signal }),
      review: (findingId: string, status: FindingStatus, reason?: string) =>
        request<FindingDetail>(`/api/v1/findings/${enc(findingId)}/review`, { method: "POST", body: { status, reason } }),
      compare: (designId: string, baseRunId: string, targetRunId: string) =>
        request<AnalysisComparison>(
          `/api/v1/designs/${enc(designId)}/analysis-compare${q({ base_run_id: baseRunId, target_run_id: targetRunId })}`,
        ),
    },
    ai: {
      status: (signal?: AbortSignal) => request<AIStatus>("/api/v1/ai/status", { signal }),
      consent: (projectId: string) => request<ConsentStatus>(`/api/v1/ai/consent/${enc(projectId)}`),
      grantConsent: (projectId: string) => request<ConsentStatus>(`/api/v1/ai/consent/${enc(projectId)}`, { method: "PUT" }),
      explain: (designId: string, body: { question: string; focus?: AIFocus; run_id?: string }) =>
        request<AIOutput>(`/api/v1/designs/${enc(designId)}/ai/explain`, { method: "POST", body }),
      explainFinding: (findingId: string, question?: string) =>
        request<AIOutput>(`/api/v1/findings/${enc(findingId)}/explain`, { method: "POST", body: question ? { question } : {} }),
      review: (designId: string, runId?: string) =>
        request<{ review: AIOutput; recommendations: Recommendation[] }>(`/api/v1/designs/${enc(designId)}/ai/review`, {
          method: "POST",
          body: runId ? { run_id: runId } : {},
        }),
      recommendations: (designId: string, status?: string, signal?: AbortSignal) =>
        request<Recommendation[]>(`/api/v1/designs/${enc(designId)}/recommendations${q({ status })}`, { signal }),
      decideRecommendation: (id: string, status: "open" | "accepted" | "rejected", reason?: string) =>
        request<Recommendation>(`/api/v1/recommendations/${enc(id)}`, { method: "PATCH", body: { status, reason } }),
      componentMatches: (designId: string, signal?: AbortSignal) =>
        request<ComponentMatch[]>(`/api/v1/designs/${enc(designId)}/component-matches`, { signal }),
    },
    optimization: {
      start: (
        designId: string,
        body: OptimizationGoals & { build_quantity?: number },
      ) =>
        request<OptimizationRun>(`/api/v1/designs/${enc(designId)}/optimization-runs`, { method: "POST", body }),
      runs: (designId: string, signal?: AbortSignal) =>
        request<OptimizationRun[]>(`/api/v1/designs/${enc(designId)}/optimization-runs`, { signal }),
      run: (runId: string, signal?: AbortSignal) => request<OptimizationRun>(`/api/v1/optimization-runs/${enc(runId)}`, { signal }),
      candidates: (runId: string, signal?: AbortSignal) =>
        request<Candidate[]>(`/api/v1/optimization-runs/${enc(runId)}/candidates`, { signal }),
      compare: (runId: string, signal?: AbortSignal) =>
        request<OptimizationComparison>(`/api/v1/optimization-runs/${enc(runId)}/compare`, { signal }),
      candidate: (id: string, signal?: AbortSignal) => request<CandidateDetail>(`/api/v1/optimization-candidates/${enc(id)}`, { signal }),
      decide: (id: string, status: "accepted" | "rejected", reason?: string) =>
        request<CandidateDetail>(`/api/v1/optimization-candidates/${enc(id)}/decision`, { method: "POST", body: { status, reason } }),
      /** Same-origin URL of the run's report as a markdown document. */
      reportUrl: (runId: string) => `${baseUrl}/api/v1/optimization-runs/${enc(runId)}/report?format=markdown`,
      supplierStatus: (signal?: AbortSignal) => request<{ provider: string; configured: boolean }>("/api/v1/suppliers/status", { signal }),
      supplierConsent: (projectId: string, signal?: AbortSignal) =>
        request<SupplierConsent>(`/api/v1/projects/${enc(projectId)}/supplier-consent`, { signal }),
      grantSupplierConsent: (projectId: string) =>
        request<SupplierConsent>(`/api/v1/projects/${enc(projectId)}/supplier-consent`, { method: "PUT" }),
      revokeSupplierConsent: (projectId: string) =>
        request<void>(`/api/v1/projects/${enc(projectId)}/supplier-consent`, { method: "DELETE" }),
    },
    changes: {
      create: (designId: string, body: { title?: string; candidate_ids?: string[]; changes?: ChangeInput[] }) =>
        request<ChangeSet>(`/api/v1/designs/${enc(designId)}/change-sets`, { method: "POST", body }),
      list: (designId: string, signal?: AbortSignal) => request<ChangeSet[]>(`/api/v1/designs/${enc(designId)}/change-sets`, { signal }),
      get: (id: string, signal?: AbortSignal) => request<ChangeSet>(`/api/v1/change-sets/${enc(id)}`, { signal }),
      /** Without the changes themselves, for polling. */
      status: (id: string, signal?: AbortSignal) => request<ChangeSet>(`/api/v1/change-sets/${enc(id)}?include_changes=false`, { signal }),
      preview: (id: string, signal?: AbortSignal) => request<ChangePreview>(`/api/v1/change-sets/${enc(id)}/preview`, { signal }),
      removeChange: (id: string, changeId: string) =>
        request<void>(`/api/v1/change-sets/${enc(id)}/changes/${enc(changeId)}`, { method: "DELETE" }),
      discard: (id: string) => request<void>(`/api/v1/change-sets/${enc(id)}`, { method: "DELETE" }),
      apply: (id: string) => request<ChangeSet>(`/api/v1/change-sets/${enc(id)}/apply`, { method: "POST" }),
      rollback: (id: string) => request<ChangeSet>(`/api/v1/change-sets/${enc(id)}/rollback`, { method: "POST" }),
      /** Same-origin URL of the exported (patched) file. */
      downloadUrl: (id: string) => `${baseUrl}/api/v1/change-sets/${enc(id)}/download`,
      lineage: (designId: string, signal?: AbortSignal) => request<LineageEntry[]>(`/api/v1/designs/${enc(designId)}/lineage`, { signal }),
      compare: (designId: string, base: string, head: string, signal?: AbortSignal) =>
        request<RevisionComparison>(`/api/v1/designs/${enc(designId)}/compare${q({ base, head })}`, { signal }),
    },
    /** Studio's unsaved edits to one revision: the caller's own, nobody else's. */
    drafts: {
      get: (designId: string, revisionId: string, signal?: AbortSignal) =>
        request<DesignDraft>(`/api/v1/designs/${enc(designId)}/draft${q({ revision_id: revisionId })}`, { signal }),
      update: (designId: string, body: DraftUpdate) => request<{ version: string }>(`/api/v1/designs/${enc(designId)}/draft`, { method: "PATCH", body, keepalive: true }),
      discard: (designId: string, revisionId: string) =>
        request<void>(`/api/v1/designs/${enc(designId)}/draft${q({ revision_id: revisionId })}`, { method: "DELETE" }),
      /** What becomes of edits to another revision (`made_on`) on this one with its draft in this version. Changes nothing. */
      bringOver: (designId: string, body: { revision_id: string; version: string | null; made_on: string; changes: DesignEdit[] }) =>
        request<EditsHere>(`/api/v1/designs/${enc(designId)}/draft/bring-over`, { method: "POST", body }),
      /** Starts making the next revision; follow it with `changes.status`. */
      save: (designId: string, body: { revision_id: string; version: string | null }) =>
        request<ChangeSet>(`/api/v1/designs/${enc(designId)}/draft/save`, { method: "POST", body }),
      /** Asks KiCad to fill the zones of the draft in this version; follow it with `filled`. */
      fill: (designId: string, body: { revision_id: string; version: string | null }) =>
        request<void>(`/api/v1/designs/${enc(designId)}/draft/fill`, { method: "POST", body }),
      filled: (designId: string, revisionId: string, version: string | null) =>
        request<DraftFill>(`/api/v1/designs/${enc(designId)}/draft/fill${q({ revision_id: revisionId, version: version ?? undefined })}`),
      /** Checks the draft in this version; follow it with `checked`. */
      check: (designId: string, body: { revision_id: string; version: string | null }) =>
        request<void>(`/api/v1/designs/${enc(designId)}/draft/check`, { method: "POST", body }),
      /** What the check of a version found. Without one: the last analysis of the revision itself. */
      checked: (designId: string, revisionId: string, version?: string | null) =>
        request<BoardCheck>(`/api/v1/designs/${enc(designId)}/draft/check${q({ revision_id: revisionId, version: version ?? undefined })}`),
      /** Has improvements proposed for the draft in this version; follow it with `proposals`, passing on the `request`. */
      optimize: (designId: string, body: OptimizationGoals & { revision_id: string; version: string | null }) =>
        request<{ request: string }>(`/api/v1/designs/${enc(designId)}/draft/optimize`, { method: "POST", body }),
      /**
       * Asks the AI about the board as it is with the draft's edits. `checked_version`: which check the person sees
       * (`revision`: the stored analysis). `proposals`: the `request` that the proposal in `focus` is from.
       */
      explain: (
        designId: string,
        body: { revision_id: string; version: string | null; question: string; focus: AIFocus | null; checked_version: string | null; proposals?: string; proposals_version?: string | null },
      ) => request<AIOutput>(`/api/v1/designs/${enc(designId)}/draft/explain`, { method: "POST", body }),
      proposals: (designId: string, revisionId: string, version: string | null, asked: string) =>
        request<DraftProposals>(`/api/v1/designs/${enc(designId)}/draft/optimize${q({ revision_id: revisionId, version: version ?? undefined, request: asked })}`),
    },
    pcb: {
      limits: () => request<UploadLimits>("/api/v1/pcb/limits"),
      summary: (designId: string, revisionId?: string, signal?: AbortSignal) =>
        request<BoardSummary>(`/api/v1/pcb/${enc(designId)}${q({ revision_id: revisionId })}`, { signal }),
      components: (
        designId: string,
        params: { q?: string; side?: "top" | "bottom"; revision_id?: string; limit?: number; offset?: number } = {},
        signal?: AbortSignal,
      ) => request<Page<PcbComponent>>(`/api/v1/pcb/${enc(designId)}/components${q(params)}`, { signal }),
      nets: (
        designId: string,
        params: { q?: string; revision_id?: string; limit?: number; offset?: number } = {},
        signal?: AbortSignal,
      ) => request<Page<PcbNet>>(`/api/v1/pcb/${enc(designId)}/nets${q(params)}`, { signal }),
      /** The full normalized design for rendering (gzip on the wire; the browser decodes it). */
      normalized: (designId: string, revisionId?: string, signal?: AbortSignal) =>
        request<PCBDesign>(`/api/v1/pcb/${enc(designId)}/normalized${q({ revision_id: revisionId })}`, { signal }),
      layers: (designId: string, revisionId?: string) =>
        request<PcbLayer[]>(`/api/v1/pcb/${enc(designId)}/layers${q({ revision_id: revisionId })}`),
      /**
       * Upload a PCB file with progress and cancellation (XMLHttpRequest: fetch
       * can't report upload progress). Resolves when the API has accepted and
       * stored the file; parsing continues in the background.
       */
      upload: (opts: UploadOptions) =>
        new Promise<ImportResponse>((resolve, reject) => {
          const XHR = options.xhr ?? globalThis.XMLHttpRequest;
          const xhr = new XHR();
          const form = new FormData();
          form.append("project_id", opts.projectId);
          if (opts.designId) form.append("design_id", opts.designId);
          if (opts.name) form.append("name", opts.name);
          form.append("file", opts.file, opts.file.name);
          xhr.open("POST", `${baseUrl}/api/v1/pcb/import`);
          xhr.withCredentials = true;
          xhr.setRequestHeader("X-VIA-Request", "1");
          xhr.setRequestHeader("Accept", "application/json");
          xhr.upload.onprogress = (e) => {
            if (e.lengthComputable) opts.onProgress?.(e.loaded, e.total);
          };
          xhr.onload = () => {
            if (xhr.status === 202 || xhr.status === 200) {
              try {
                resolve(JSON.parse(xhr.responseText) as ImportResponse);
              } catch {
                reject(new ApiError(xhr.status, "invalid_response", "The API returned an unexpected response."));
              }
            } else {
              reject(parseErrorBody(xhr.status, xhr.responseText, xhr.getResponseHeader("x-request-id")));
            }
          };
          xhr.onerror = () =>
            reject(new ApiError(0, "network_error", "The upload was interrupted. Check your connection and try again."));
          xhr.onabort = () => reject(new DOMException("Upload cancelled", "AbortError"));
          if (opts.signal) {
            if (opts.signal.aborted) {
              reject(new DOMException("Upload cancelled", "AbortError"));
              return;
            }
            opts.signal.addEventListener("abort", () => xhr.abort(), { once: true });
          }
          xhr.send(form);
        }),
    },
  };
}

export type ViaClient = ReturnType<typeof createViaClient>;
