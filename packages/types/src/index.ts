/**
 * TypeScript mirror of the VIA API's response schemas.
 *
 * Hand-written for Stage 1 and kept in sync with apps/api (Pydantic models).
 * The API's OpenAPI document at /api/openapi.json is the source of truth.
 */

/** Every non-2xx API response. */
export interface ErrorResponse {
  error: {
    code: string;
    message: string;
    details: unknown;
    request_id: string | null;
  };
}

export type CheckStatus = "ok" | "error";

/** GET /api/v1/health */
export interface LivenessResponse {
  status: CheckStatus;
  version: string;
}

export interface CheckResult {
  status: CheckStatus;
  latency_ms: number;
  detail: string | null;
}

/** GET /api/v1/health/ready (200 when healthy, 503 with the same shape otherwise) */
export interface ReadinessResponse {
  status: CheckStatus;
  version: string;
  checks: Record<string, CheckResult>;
}

// ---------------------------------------------------------------- pagination

export interface Page<T> {
  items: T[];
  total: number;
  limit: number;
  offset: number;
}

// ---------------------------------------------------------------- auth & users

export type OrganizationRole = "owner" | "admin" | "member";
export type ProjectRole = "owner" | "editor" | "viewer";
export type ProjectVisibility = "private" | "organization";

export interface User {
  id: string;
  email: string;
  display_name: string;
  email_verified_at: string | null;
  /** May review VIA Learn contributions (set only through the server CLI). */
  learn_reviewer: boolean;
  created_at: string;
}

export interface OrganizationSummary {
  id: string;
  name: string;
  slug: string;
  is_personal: boolean;
  role: OrganizationRole;
}

/** GET /api/v1/auth/me */
export interface MeResponse {
  user: User;
  organizations: OrganizationSummary[];
}

export interface SessionInfo {
  id: string;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
  ip_address: string | null;
  user_agent: string | null;
  current: boolean;
}

export interface Message {
  message: string;
}

// ---------------------------------------------------------------- organizations & projects

export interface UserRef {
  id: string;
  display_name: string;
}

export interface Organization extends OrganizationSummary {
  created_at: string;
}

export interface Project {
  id: string;
  name: string;
  description: string;
  visibility: ProjectVisibility;
  organization: { id: string; name: string; is_personal: boolean };
  owner: UserRef;
  my_role: ProjectRole;
  design_count: number;
  /** Most recent upload in the project (any design), whatever its status. */
  latest_import?: LatestImport | null;
  /** Most recent analysis run in the project (any design). */
  latest_analysis?: LatestAnalysis | null;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface LatestImport {
  design_id: string;
  design_name: string;
  revision_number: number;
  status: RevisionStatus;
  at: string;
}

export interface LatestAnalysis {
  design_id: string;
  design_name: string;
  status: AnalysisStatus;
  at: string;
  /** Only for succeeded runs. */
  finding_count: number | null;
  /** Findings per severity; only for succeeded runs. */
  by_severity?: Partial<Record<Severity, number>> | null;
}

export interface ProjectSummary {
  active: number;
  archived: number;
  /** Designs in active projects. */
  designs: number;
  /** Uploads and completed analysis runs in active projects, last 7 days. */
  imports_7d: number;
  analyses_7d: number;
}

export interface ProjectMember {
  user: UserRef;
  role: ProjectRole;
  added_at: string;
}

export type ProjectStatusFilter = "active" | "archived" | "all";
export type ProjectSort = "updated" | "created" | "name";

export interface ActivityItem {
  id: string;
  action: string;
  created_at: string;
  actor: UserRef | null;
  project: { id: string; name: string } | null;
  target_type: string | null;
  target_id: string | null;
  details: Record<string, unknown>;
}

// ---------------------------------------------------------------- designs & parsed PCB data

export type RevisionStatus = "pending" | "processing" | "ready" | "failed";

export interface DesignFile {
  id: string;
  kind: "source" | "normalized";
  original_filename: string | null;
  content_type: string;
  size_bytes: number;
  sha256: string;
  created_at: string;
  revision_id: string;
}

export interface ProjectFile extends DesignFile {
  design_id: string;
  design_name: string;
  revision_number: number;
}

export interface ParseWarning {
  code: string;
  message: string;
}

/** Stats computed by the PCB engine (see services/pcb-engine models.DesignStats). */
export interface DesignStats {
  layer_count: number;
  copper_layer_count: number;
  net_count: number;
  component_count: number;
  pad_count: number;
  smd_pad_count: number;
  through_hole_pad_count: number;
  track_count: number;
  via_count: number;
  zone_count: number;
  total_track_length: number;
  board_width: number | null;
  board_height: number | null;
  board_area: number | null;
  board_thickness: number | null;
  min_track_width: number | null;
  min_via_drill: number | null;
  min_via_diameter: number | null;
  components_top: number;
  components_bottom: number;
  unconnected_pad_count: number;
}

/** What KiCad found when it opened a revision's file. */
export interface KiCadReading {
  version: string | null;
  opens: boolean;
  /** Where it counts something else than VIA read. */
  differences: { what: "components" | "pads" | "tracks" | "vias" | "zones" | "nets" | "copper_layers"; kicad: number; via: number | null }[];
}

/** What a KiCad board was that VIA made from a board of another tool. */
export interface Conversion {
  /** What people call the format it came from, e.g. "EAGLE board". */
  from_format: string;
  /** What is different from the original, or missing. */
  notes: ParseWarning[];
}

/** Which way Y counts in a board's own tool. VIA's coordinates always count it down. */
export type YAxis = "down" | "up";

export interface Revision {
  id: string;
  design_id: string;
  project_id: string;
  revision_number: number;
  /** What somebody calls this version. */
  name: string | null;
  /** The revision it was made from, by a change set or a conversion. Null for an upload. */
  parent_revision_id: string | null;
  status: RevisionStatus;
  source_format: string;
  /** What people call that format, e.g. "EAGLE board". */
  format_name: string;
  /** Whether VIA can change boards of this format. The others can be looked at, compared and analysed. */
  writable: boolean;
  y_axis: YAxis;
  source_sha256: string;
  parser_version: string | null;
  schema_version: string | null;
  /** An older version of VIA read this file, so what is read by now is missing (`revisions.reimport`). */
  outdated: boolean;
  imported_at: string | null;
  error_code: string | null;
  error_message: string | null;
  warnings: ParseWarning[];
  /** Empty until parsed. */
  object_counts: Partial<DesignStats>;
  /** Null when KiCad hasn't opened the file. */
  kicad: KiCadReading | null;
  /** Null unless VIA made this KiCad board from a file of another tool (`revisions.convert`). */
  conversion: Conversion | null;
  created_by: UserRef | null;
  created_at: string;
  source_file: DesignFile | null;
}

export interface Design {
  id: string;
  project_id: string;
  name: string;
  description: string;
  created_by: UserRef | null;
  created_at: string;
  updated_at: string;
  revision_count: number;
  current_revision: Revision | null;
  latest_revision: Revision | null;
}

export interface RevisionBrief {
  id: string;
  revision_number: number;
  status: RevisionStatus;
  object_counts: Partial<Record<"component_count" | "net_count" | "layer_count" | "copper_layer_count", number>> & Record<string, unknown>;
  created_at: string;
}

/** A design in the cross-project list (GET /designs/browse). */
export interface DesignListItem {
  id: string;
  name: string;
  description: string;
  project: { id: string; name: string };
  my_role: ProjectRole;
  project_archived: boolean;
  revision_count: number;
  created_at: string;
  updated_at: string;
  current_revision: RevisionBrief | null;
  /** Most recent upload, whatever its status. */
  latest_revision: RevisionBrief | null;
  latest_analysis: { status: AnalysisStatus; at: string; revision_number: number; finding_count: number | null } | null;
}

export type DesignSort = "updated" | "created" | "name";
export type DesignStatusFilter = "all" | "ready" | "processing" | "failed";

export interface DesignDetail extends Design {
  revisions: Revision[];
}

export interface ImportResponse {
  design: Design;
  revision: Revision;
}

export interface UploadLimits {
  max_upload_bytes: number;
  formats: { id: string; name: string; extensions: string[]; writable: boolean }[];
}

export interface BoardGeometry {
  outline_closed: boolean;
  min_x: number | null;
  min_y: number | null;
  max_x: number | null;
  max_y: number | null;
  width: number | null;
  height: number | null;
  area: number | null;
  thickness: number | null;
  copper_layer_count: number;
}

export interface BoardSummary {
  design: { id: string; name: string; project_id: string };
  revision: Revision;
  title: string | null;
  source: {
    format?: string;
    format_version?: string | null;
    generator?: string | null;
    generator_version?: string | null;
    filename?: string | null;
    size_bytes?: number;
    /** Schema 1.1+: the board inside a project archive, and the other project files used. */
    board_file?: string | null;
    project_files?: string[];
  };
  constraints: DesignConstraintsSummary;
  geometry: BoardGeometry | null;
  stats: DesignStats;
  warnings: ParseWarning[];
}

export interface NetClassInfo {
  name: string;
  clearance: number | null;
  track_width: number | null;
  via_diameter: number | null;
  via_drill: number | null;
  nets: string[];
  patterns?: string[];
}

export interface DesignConstraintsSummary {
  board_thickness?: number | null;
  net_classes?: NetClassInfo[];
  /** Schema 1.1+: "project_file" when the .kicad_pro was imported, else "board_file". */
  rules_source?: "board_file" | "project_file";
  rules?: Record<string, number | boolean | null> | null;
  custom_rules?: { name: string; condition: string | null; constraints?: { raw: string }[] }[];
  [k: string]: unknown;
}

export interface PcbComponent {
  id: string;
  reference: string;
  value: string | null;
  footprint: string;
  layer: string;
  side: string;
  x: number;
  y: number;
  rotation: number;
  pad_count: number;
  attributes: string[];
  properties: Record<string, string>;
}

export interface PcbNet {
  id: string;
  code: number;
  name: string;
  pad_count: number;
  track_count: number;
  via_count: number;
  track_length: number;
}

export interface PcbLayer {
  ordinal: number;
  name: string;
  kind: string;
  side: string;
  source_type: string | null;
  user_name: string | null;
}

// ---------------------------------------------------------------- normalized PCB model
// Mirror of services/pcb-engine/src/via_pcb/models (schema 1.x). Millimetres,
// degrees (CCW on screen, normalized to [0, 360)), absolute board coordinates,
// KiCad's +Y-down axis.

export interface Point {
  x: number;
  y: number;
}

export interface BoundingBox {
  min_x: number;
  min_y: number;
  max_x: number;
  max_y: number;
}

export type LayerKind =
  | "copper" | "silkscreen" | "solder_mask" | "solder_paste" | "adhesive" | "fabrication"
  | "courtyard" | "edge" | "margin" | "documentation" | "user";
export type Side = "top" | "bottom" | "inner" | "none";

export interface PcbLayerDef {
  index: number;
  name: string;
  kind: LayerKind;
  side: Side;
  source_type: string | null;
  user_name: string | null;
}

export interface Graphic {
  kind: "line" | "arc" | "circle" | "rect" | "polygon";
  layer: string;
  width: number;
  points: Point[];
  filled: boolean;
  /** Schema 1.2+: of a drawing on copper. */
  net?: string | null;
  /** Schema 1.3+, for drawings of the board itself. */
  id?: string | null;
  uuid?: string | null;
  locked?: boolean;
  /** A polygon with rounded edges, given here as short lines (1.3+). */
  arcs?: boolean;
}

/** A text of the board itself (schema 1.3+). Texts of footprints aren't recorded. */
export interface BoardText {
  /** As written in the source: variables such as ${TITLE} aren't filled in. */
  text: string;
  layer: string;
  position: Point;
  rotation: number;
  /** Of one character. */
  width: number;
  height: number;
  /** Of the pen. Null when the source leaves it to the tool. */
  thickness: number | null;
  bold: boolean;
  italic: boolean;
  /** Which part of the text is at its position. */
  align: "left" | "center" | "right";
  valign: "top" | "center" | "bottom";
  mirrored: boolean;
  /** Name of an outline font. Null for the tool's own stroke font. */
  font: string | null;
  id: string | null;
  uuid: string | null;
  locked: boolean;
}

export interface Pad {
  number: string;
  type: "smd" | "through_hole" | "npth" | "connect";
  shape: string;
  position: Point;
  rotation: number;
  size: Point;
  layers: string[];
  net: string | null;
  drill: { diameter: number; slot_length: number | null; offset: Point | null } | null;
  /** Schema 1.1+ (absent on designs stored with 1.0). */
  id?: string | null;
  uuid?: string | null;
  roundrect_ratio?: number | null;
  clearance?: number | null;
  solder_mask_margin?: number | null;
  solder_paste_margin?: number | null;
  solder_paste_ratio?: number | null;
  zone_connection?: string | null;
}

export interface Footprint {
  reference: string;
  value: string | null;
  footprint: string;
  layer: string;
  side: Side;
  position: Point;
  rotation: number;
  attributes: string[];
  properties: Record<string, string>;
  pads: Pad[];
  graphics: Graphic[];
  uuid: string | null;
  /** Schema 1.1+. */
  id?: string | null;
  locked?: boolean;
}

export interface Track {
  kind: "segment" | "arc";
  start: Point;
  end: Point;
  mid: Point | null;
  width: number;
  layer: string;
  net: string | null;
  length: number;
  /** Schema 1.1+. */
  id?: string | null;
  uuid?: string | null;
  locked?: boolean;
}

export interface ViaDef {
  position: Point;
  diameter: number;
  drill: number;
  layers: string[];
  net: string | null;
  via_type: string;
  /** Schema 1.1+. */
  id?: string | null;
  uuid?: string | null;
  locked?: boolean;
}

/** One island of a filled zone: copper that is really there. */
export interface ZoneFill {
  layer: string;
  /** Its edge in units of 0.1 µm: x and y of the first corner, then the step to each next one. */
  path: number[];
  /** Width in mm of a line drawn along the edge that is copper too (KiCad 5). */
  stroke: number;
}

export interface Zone {
  net: string | null;
  layers: string[];
  outline: Point[];
  area: number;
  filled: boolean;
  keepout: boolean;
  name: string | null;
  /** Schema 1.1+. */
  id?: string | null;
  uuid?: string | null;
  keepout_rules?: { tracks: boolean | null; vias: boolean | null; pads: boolean | null; copper_pour: boolean | null; footprints: boolean | null } | null;
  priority?: number | null;
  clearance?: number | null;
  min_thickness?: number | null;
  /** Schema 1.2+. Empty: the zone isn't filled. */
  fills?: ZoneFill[] | null;
  /** Schema 1.3+: cut-outs of the outline, and how its copper is made. */
  holes?: Point[][];
  /** Its outline has rounded edges, given here as short lines. */
  arcs?: boolean;
  locked?: boolean;
  pad_connection?: "thermal" | "solid" | "none" | "thru_hole_only" | null;
  thermal_gap?: number | null;
  thermal_bridge?: number | null;
  islands?: "always" | "never" | "below_area" | null;
  island_area?: number | null;
  smoothing?: "none" | "chamfer" | "fillet" | null;
  smoothing_radius?: number | null;
  hatched?: boolean;
}

export interface StackupLayer {
  name: string;
  type: string;
  thickness: number | null;
  material: string | null;
  epsilon_r: number | null;
  loss_tangent: number | null;
}

/** GET /api/v1/pcb/{design_id}/normalized */
export interface PCBDesign {
  schema_version: string;
  engine_version: string;
  source: { format: string; filename: string | null; sha256: string; size_bytes: number; y_axis: YAxis; [k: string]: unknown };
  title: string | null;
  layers: PcbLayerDef[];
  nets: { code: number; name: string }[];
  components: Footprint[];
  tracks: Track[];
  vias: ViaDef[];
  zones: Zone[];
  graphics: Graphic[];
  /** Schema 1.3+. */
  texts?: BoardText[];
  outline: { graphics: Graphic[]; closed: boolean; bbox: BoundingBox | null; area: number | null };
  constraints: DesignConstraintsSummary;
  bbox: BoundingBox | null;
  stats: DesignStats;
  warnings: ParseWarning[];
  /** Schema 1.1+: null when the source declares no stackup. */
  stackup?: { layers: StackupLayer[]; copper_finish: string | null; dielectric_constraints: boolean | null } | null;
}

// --- Stage 2: analysis and findings -------------------------------------------------------

export type Severity = "critical" | "high" | "medium" | "low" | "info";
export type FindingSource = "via_deterministic" | "kicad_drc" | "external_simulation" | "ai_suggestion";
export type FindingVerification = "verified" | "heuristic" | "unverified";
export type FindingStatus = "open" | "reviewed" | "dismissed";
export type AnalysisStatus = "queued" | "running" | "succeeded" | "failed";

export interface CheckInfo {
  id: string;
  version: string;
  category: string;
  title: string;
  description: string;
  source: FindingSource;
}

export interface CheckRun {
  check_id: string;
  version: string;
  status: "ok" | "skipped" | "error";
  finding_count: number;
  duration_ms: number;
  message: string | null;
}

export interface AnalysisRun {
  id: string;
  design_id: string;
  revision_id: string;
  revision_number: number;
  status: AnalysisStatus;
  attempt: number;
  config: { checks?: string[] };
  checks: CheckRun[];
  summary: {
    finding_count?: number;
    by_severity?: Record<Severity, number>;
    checks?: Record<"ok" | "skipped" | "error", number>;
    duration_seconds?: number | null;
  };
  analysis_version: string | null;
  engine_version: string | null;
  design_parser_version: string | null;
  design_schema_version: string | null;
  error_code: string | null;
  error_message: string | null;
  triggered_by: { id: string; display_name: string } | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export interface FindingObjectRef {
  kind: "component" | "pad" | "track" | "via" | "zone" | "graphic" | "text" | "net" | "outline" | "layer";
  id: string;
  label: string | null;
}

export interface Finding {
  id: string;
  run_id: string;
  project_id: string;
  design_id: string;
  revision_id: string;
  check_id: string;
  check_version: string;
  rule: string;
  category: string;
  severity: Severity;
  source: FindingSource;
  verification: FindingVerification;
  confidence: number;
  title: string;
  description: string;
  explanation: string;
  suggested_resolution: string | null;
  objects: FindingObjectRef[];
  components: string[];
  nets: string[];
  region: { bbox: BoundingBox; points: Point[]; layers: string[] } | null;
  fingerprint: string;
  status: FindingStatus;
  status_reason: string | null;
  status_changed_at: string | null;
  inherited: boolean;
  created_at: string;
}

export interface FindingDetail extends Finding {
  /** For showing `region`, which counts Y down like all of VIA's coordinates. */
  y_axis: YAxis;
  evidence: {
    kind: string;
    label: string;
    value: string;
    numeric_value: number | null;
    unit: string | null;
    expected: string | null;
  }[];
  history: {
    from_status: FindingStatus;
    to_status: FindingStatus;
    reason: string | null;
    carried_over: boolean;
    actor: { id: string; display_name: string } | null;
    created_at: string;
  }[];
}

/** A finding about the board as it is on someone's screen. */
export interface BoardFinding extends Omit<FindingDetail, "y_axis" | "run_id" | "project_id" | "design_id" | "revision_id" | "check_version" | "status_changed_at" | "inherited" | "created_at" | "history"> {
  /** The same finding in the revision's own analysis, where it can be reviewed. */
  stored_id: string | null;
  /** Whether the unsaved edits brought it. Null: nobody knows. */
  new: boolean | null;
}

/** The analysis of a board with the caller's unsaved edits, or without any, the last one of the revision itself. */
export interface BoardCheck {
  /** `none`: there is no such analysis. */
  status: "none" | "running" | "failed" | "done";
  message: string | null;
  /** The stored analysis that this is, if it is one. */
  run_id: string | null;
  findings: BoardFinding[];
  checks: CheckRun[];
  /** What became of the zones' copper before the check. Null: the zones count as they are in the file. */
  zones: { filled: boolean; message?: string; kicad_version?: string; rules?: "defaults" | "project_file" } | null;
  compared_with: { run_id: string; revision_number: number; finished_at: string | null } | null;
  /** What that analysis found and the edits have solved. */
  resolved: BoardFinding[];
}

export interface FindingPage {
  items: Finding[];
  total: number;
  limit: number;
  offset: number;
  facets: Record<"severity" | "status" | "category" | "source", Record<string, number>>;
}

export interface FindingFilters {
  severity?: string;
  category?: string;
  source?: string;
  verification?: string;
  status?: string;
  check_id?: string;
  component?: string;
  net?: string;
  q?: string;
  sort?: "severity" | "category" | "title" | "check" | "status" | "confidence";
  order?: "asc" | "desc";
  limit?: number;
  offset?: number;
}

export interface AnalysisComparison {
  base_run: AnalysisRun;
  target_run: AnalysisRun;
  new: Finding[];
  resolved: Finding[];
  persisting: Finding[];
}

// --- Stage 2: VIA Intelligence (AI, always labelled as unverified suggestions) -------------

export interface AIStatus {
  enabled: boolean;
  provider: string;
  text: boolean;
  structured_output: boolean;
  embeddings: boolean;
  external: boolean;
  default_model: string | null;
}

export interface ConsentStatus {
  scope: string;
  granted: boolean;
  policy_version: string;
  granted_at: string | null;
}

export interface AIFocus {
  kind: "finding" | "component" | "net" | "region" | "proposal";
  id: string;
}

export interface AIReference {
  kind: string;
  id: string;
}

export interface AIExplanationOutput {
  answer: string;
  key_points?: string[];
  references?: AIReference[];
  numbers_used?: { value: number; unit?: string | null; source: string }[];
  uncertainties?: string[];
  /** What VIA could compute, for a board in Studio. The model names it; it doesn't make up changes. */
  optimizations?: { objective: Objective; components: string[]; why: string }[];
}

/** A VIA Learn entry the model was shown. Only `cited` ones influenced the answer. */
export interface KnowledgeUsed {
  entry_id: string;
  version: number;
  title: string;
  category: string;
  verification_status: LearnVerification;
  source: string;
  status: LearnStatus;
  cited: boolean;
}

export interface AIOutput {
  id: string;
  kind: string;
  source: "ai_suggestion";
  verification: "unverified";
  question: string | null;
  focus: AIFocus | null;
  output: AIExplanationOutput & Record<string, unknown>;
  grounding: { ok: boolean; problems?: string[] } & Record<string, unknown>;
  provider: string;
  model: string;
  prompt_version: string;
  analysis_run_id: string | null;
  revision_id: string;
  created_at: string;
  knowledge?: KnowledgeUsed[];
}

export interface Recommendation {
  id: string;
  ai_output_id: string;
  design_id: string;
  revision_id: string;
  source: "ai_suggestion";
  verification: "unverified";
  problem: string;
  proposed_change: string;
  rationale: string;
  expected_benefits: string[];
  trade_offs: string[];
  required_validation: string[];
  uncertainty: string;
  references: AIReference[];
  numbers_used: { value: number; unit?: string | null; source: string }[];
  evidence_finding_ids: string[];
  confidence: string;
  status: "open" | "accepted" | "rejected";
  status_reason: string | null;
  created_at: string;
  knowledge?: KnowledgeUsed[];
}

export interface ComponentMatch {
  reference: string;
  value: string | null;
  footprint: string;
  manufacturer: string | null;
  part_number: string | null;
  record_id: string | null;
}

// --- Stage 2: VIA Optimize -----------------------------------------------------------------

export type Objective = "area" | "cost" | "manufacturability" | "routing" | "placement" | "thermal" | "layers";

export interface OptimizationRun {
  id: string;
  design_id: string;
  revision_id: string;
  revision_number: number;
  status: AnalysisStatus;
  attempt: number;
  config: {
    objectives?: Objective[];
    constraints?: Record<string, unknown>;
    options?: Record<string, unknown>;
    weights?: Partial<Record<Objective, number>>;
    bom?: { build_quantity: number };
  };
  summary: {
    baseline?: Record<string, number | null>;
    pareto?: string[];
    notes?: string[];
    candidate_count?: number;
    duration_seconds?: number | null;
    /** What a running optimization is working on (never a percentage). */
    phase?: string;
    analysis?: OptimizationAnalysis;
  };
  optimizer_version: string | null;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  finished_at: string | null;
}

export interface AreaAnalysis {
  available: boolean;
  observations: string[];
  board_width_mm?: number;
  board_height_mm?: number;
  outline_area_mm2?: number;
  rectangular?: boolean;
  occupied_area_mm2?: number;
  utilisation?: number | null;
  resolution_mm?: number;
  unused_margin_mm?: { left: number; top: number; right: number; bottom: number };
  largest_empty_rectangle?: { area_mm2: number; width_mm: number; height_mm: number; x_mm: number; y_mm: number } | null;
  density_grid?: number[][];
}

export interface MarginRule {
  check: string;
  title: string;
  ran: boolean;
  reason?: string;
  limits?: Record<string, number>;
  violations?: number;
  violating_features?: number;
  potential_risk_features?: number;
  risk_threshold?: Record<string, number>;
  examples?: string[];
}

export interface MarginAnalysis {
  profile: { key: string; name: string; source: string };
  risk_fraction: number;
  rules: MarginRule[];
  violating_features: number;
  potential_risk_features: number;
  notes: string[];
}

export type SourcingStrategy = "cheapest" | "fastest" | "balanced";

export interface BomPlanLine {
  key: string;
  references: string[];
  mpn: string | null;
  needed: number;
  order_qty: number;
  overbuy: number;
  unit_price: number;
  total: number;
  in_stock: boolean | null;
  lead_time_days: number | null;
  supplier_part_number: string;
  url: string | null;
}

export interface BomAnalysis {
  status: "priced" | "partial" | "none" | "unavailable" | "consent_revoked";
  reason?: string;
  supplier?: string | null;
  currency?: string | null;
  build_quantity?: number;
  lines: number;
  lines_priced?: number;
  unpriced?: { key: string; references: string[]; reason: string }[];
  strategies?: Partial<Record<SourcingStrategy, { total: number; lines: BomPlanLine[] }>>;
  generated_at?: string;
  notes?: string[];
}

export interface OptimizationAnalysis {
  area?: AreaAnalysis;
  margins?: MarginAnalysis;
  bom?: BomAnalysis;
}

export interface ConstraintResult {
  id: string;
  kind: "hard" | "soft";
  status: "satisfied" | "violated" | "unverified" | "not_applicable";
  detail: string;
  violations: string[];
}

export type CandidateLifecycle = "validated" | "validation_failed" | "needs_review" | "accepted" | "applied" | "rejected";

export interface SupplierConsent {
  granted: boolean;
  granted_at: string | null;
  policy_version: string;
}

export interface DesignChangeDef {
  id: string;
  ordinal: number;
  kind: string;
  target: { kind: string; id: string; uuid?: string | null; label?: string | null };
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  reason: string;
  source: string;
  exportable: boolean;
}

export type CandidateStatus = "proposed" | "awaiting_validation" | "validated" | "rejected" | "accepted";

export interface CandidateValidation {
  status: "passed" | "failed" | "requires_rerouting" | "manual" | "unverified";
  checks_run: string[];
  new_problems: string[];
  resolved_problems: number;
  constraint_violations: string[];
  notes: string[];
  /** Left out of what older runs have stored. */
  constraints?: ConstraintResult[];
}

export interface Candidate {
  id: string;
  run_id: string;
  key: string;
  algorithm: string;
  algorithm_version: string;
  objectives: string[];
  title: string;
  summary: string;
  metrics_before: Record<string, number | null>;
  metrics_after: Record<string, number | null>;
  expected_benefits: string[];
  trade_offs: string[];
  validation: CandidateValidation;
  pareto: boolean;
  status: CandidateStatus;
  status_reason: string | null;
  change_count: number;
  exportable_changes: number;
  lifecycle: CandidateLifecycle;
  constraints_evaluated: ConstraintResult[];
  warnings: string[];
  limitations: string[];
  execution: Record<string, unknown>;
  score: { value: number | null; rank: number | null; partial: boolean; excluded: string[]; weights: Record<string, number> } | null;
  candidate_hash: string;
  applied_revision: { change_set_id: string; revision_id: string | null; revision_number: number | null } | null;
}

export interface CandidateDetail extends Candidate {
  changes: DesignChangeDef[];
  details: Record<string, unknown>;
}

export interface OptimizationComparison {
  objectives: string[];
  metrics: string[];
  baseline: Record<string, number | null>;
  rows: { id: string; key: string; title: string; status: string; metrics: Record<string, number | null>; deltas: Record<string, number | null> }[];
  pareto: string[];
  dominance: Record<string, string[]>;
}

/** What the optimizer is asked for. */
export interface OptimizationGoals {
  objectives: Objective[];
  constraints?: Record<string, unknown>;
  options?: Record<string, unknown>;
  weights?: Partial<Record<Objective, number>>;
}

/** One change of a proposal for a board in Studio, with the edits that make it, or the reason why Studio can't. */
export interface ProposedChange extends DesignEdit {
  before: Record<string, unknown>;
  reason: string;
  edits: DesignEdit[];
  blocked: string | null;
}

/** An optimization candidate for a board with its unsaved edits. It isn't stored: it lasts an hour. */
export interface Proposal
  extends Omit<Candidate, "id" | "run_id" | "status" | "status_reason" | "change_count" | "exportable_changes" | "lifecycle" | "constraints_evaluated" | "applied_revision"> {
  changes: ProposedChange[];
  details: Record<string, unknown>;
}

export type DraftProposals =
  | { status: "none" | "running" }
  | { status: "failed"; message: string }
  | { status: "done"; candidates: Proposal[]; baseline: Record<string, number | null>; pareto: string[]; notes: string[]; analysis: OptimizationAnalysis };

// --- Stage 2: change management ------------------------------------------------------------

export type ChangeSetStatus = "draft" | "applying" | "applied" | "failed" | "rolled_back";

/** One object's new values; `after` depends on the kind (docs/CHANGE_MANAGEMENT.md). */
export interface DesignEdit {
  kind: string;
  target: { kind: string; id: string; label?: string | null };
  after: Record<string, unknown>;
}

/** Your unsaved Studio edits to one revision. The first `cursor` transactions are in effect. */
export interface DesignDraft {
  /** Null while there is no draft. */
  version: string | null;
  cursor: number;
  transactions: { label: string; changes: DesignEdit[]; created_at: string }[];
  /** The last attempt to save, while it runs or after it failed. */
  save: {
    change_set_id: string;
    status: ChangeSetStatus;
    error_code: string | null;
    error_message: string | null;
    refused: EditRemark[];
  } | null;
  /** Your drafts on other revisions of the design. */
  others: { revision_id: string; revision_number: number; edits: number; updated_at: string }[];
  /** Whether KiCad is there to fill zones. */
  kicad: boolean;
}

/** What becomes of edits to one revision on another one: those that can be made there, what can't, and what to look at again. */
export interface EditsHere {
  changes: DesignEdit[];
  refused: EditRemark[];
  notes: EditRemark[];
}
export interface EditRemark {
  target: { kind: string; id: string; label?: string | null };
  reason: string;
}

/** What KiCad makes of the zones of a draft: `copper` has the islands of each zone in `ids`. */
export type DraftFill =
  | { status: "running" }
  | { status: "failed"; message: string }
  /** `rules`: whose clearances it went by. "defaults" are KiCad's own, for a board that came without its project. */
  | { status: "done"; kicad_version: string; rules: "project" | "board" | "defaults"; ids: string[]; copper: ZoneFill[][] };

export interface DraftUpdate {
  revision_id: string;
  /** The version this update starts from. */
  version: string | null;
  /** Name of the new version, so that repeating a request is harmless. */
  next_version: string;
  keep: number;
  append: { label: string; changes: DesignEdit[] }[];
  cursor: number;
}

export interface ChangeInput {
  kind: string;
  target: { kind: string; id: string; label?: string };
  after: Record<string, number>;
  reason?: string;
}

export interface SetChange {
  id: string;
  ordinal: number;
  kind: string;
  target: { kind: string; id: string; label?: string | null };
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  reason: string;
  source: string;
  origin_candidate_id: string | null;
  status: "proposed" | "applied" | "refused";
  status_reason: string | null;
}

export interface ChangeSet {
  id: string;
  design_id: string;
  base_revision_id: string;
  result_revision_id: string | null;
  export_run_id: string | null;
  title: string;
  status: ChangeSetStatus;
  result: {
    applied?: number;
    sha256?: string;
    size_bytes?: number;
    verification?: string;
    follow_up_analysis_run_id?: string;
    /** Whether KiCad filled the zones again. Null when that wasn't needed. */
    zones?: { filled: true; kicad_version: string; rules: string } | { filled: false; message: string } | null;
    /** What KiCad found in the new file. Missing when it couldn't be asked. */
    kicad?: KiCadReading;
  } & Record<string, unknown>;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  applied_at: string | null;
  rolled_back_at: string | null;
  change_count: number;
  /** At most the first 200 in a list of change sets. */
  changes: SetChange[];
}

export interface ChangePreview {
  source: "simulated";
  before: Record<string, number | null>;
  after: Record<string, number | null>;
  deltas: Record<string, number | null>;
}

export interface LineageEntry {
  revision_id: string;
  revision_number: number;
  status: RevisionStatus;
  parent_revision_id: string | null;
  /** What made it, if it wasn't uploaded. */
  change_set_id: string | null;
  title: string | null;
  /** Of its last analysis. Null when there is none. */
  finding_count: number | null;
  created_at: string;
}

export interface FindingBrief {
  id: string;
  rule: string;
  severity: Severity;
  title: string;
  source: FindingSource;
}

export interface RevisionComparison {
  base: { revision_id: string; revision_number: number; analysis_run_id: string | null };
  head: { revision_id: string; revision_number: number; analysis_run_id: string | null };
  object_counts: Record<string, { base: number | null; head: number | null }>;
  findings: { introduced: FindingBrief[]; resolved: FindingBrief[]; persisting: number; base_total: number; head_total: number } | null;
  findings_note?: string;
}

// --- Cross-project views (sidebar Analysis and Components pages) ---------------------------

export interface NamedRef {
  id: string;
  name: string;
}

export interface RunListItem {
  id: string;
  status: AnalysisStatus;
  design: NamedRef;
  project: NamedRef;
  project_archived: boolean;
  revision_id: string;
  revision_number: number;
  /** Only for succeeded runs. */
  finding_count: number | null;
  by_severity: Partial<Record<Severity, number>>;
  error_code: string | null;
  triggered_by: UserRef | null;
  created_at: string;
  finished_at: string | null;
}

export interface FindingListItem {
  id: string;
  run_id: string;
  design: NamedRef;
  project: NamedRef;
  revision_id: string;
  revision_number: number;
  check_id: string;
  rule: string;
  category: string;
  severity: Severity;
  source: FindingSource;
  verification: FindingVerification;
  title: string;
  status: FindingStatus;
  components: string[];
  nets: string[];
  created_at: string;
}

export interface FindingListPage extends Page<FindingListItem> {
  /** Counts per severity over the same filters, ignoring the severity filter. */
  by_severity: Partial<Record<Severity, number>>;
  /** Designs with a succeeded analysis in scope. */
  designs_analysed: number;
}

export type PartSort = "placements" | "value" | "footprint";

export interface PartListItem {
  value: string | null;
  footprint: string;
  placements: number;
  design_count: number;
  /** Up to 12, natural order. */
  references: string[];
  references_truncated: boolean;
  /** Up to 5. */
  designs: { id: string; name: string; project_id: string }[];
}

export interface PartListPage extends Page<PartListItem> {
  placements: number;
  designs: number;
}


// ----------------------------------------------------------------------------- VIA Learn

export type FeedbackType = "helpful" | "unhelpful" | "accepted" | "rejected" | "correction" | "incorrect_assumption" | "comment";

export interface FeedbackItem {
  id: string;
  recommendation_id: string;
  project_id: string;
  design_id: string;
  analysis_run_id: string | null;
  category: string;
  feedback_type: FeedbackType;
  explanation: string | null;
  model: string;
  prompt_version: string;
  engine_version: string | null;
  by: string;
  mine: boolean;
  created_at: string;
}

export type LearnCategory =
  | "pcb_design_pattern"
  | "component_selection"
  | "routing_practice"
  | "thermal_design"
  | "signal_integrity"
  | "manufacturing_constraint"
  | "bom_cost_insight"
  | "optimization_example"
  | "verified_recommendation";
export type LearnStatus = "draft" | "pending_review" | "approved" | "rejected" | "withdrawn";
export type LearnVerification = "unverified" | "reviewed" | "verified";

export interface LearnEntry {
  id: string;
  category: LearnCategory;
  title: string;
  description: string;
  technical_metadata: Record<string, unknown>;
  source: string;
  provenance: Record<string, unknown>;
  origin: "project_derived" | "free_text";
  status: LearnStatus;
  verification_status: LearnVerification;
  verification_basis: string | null;
  version: number;
  mine: boolean;
  score: number | null;
  /** Only for the contributor and reviewers. */
  permissions: { library_visible?: boolean; ai_retrieval?: boolean } | null;
  review_note: string | null;
  submitted_at: string | null;
  reviewed_at: string | null;
  withdrawn_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface LearnVersion {
  version: number;
  change: string;
  title: string;
  description: string;
  verification_status: LearnVerification;
  created_at: string;
}

export interface LearnMeta {
  categories: LearnCategory[];
  verification_levels: { id: LearnVerification; label: string; meaning: string }[];
  is_reviewer: boolean;
  policy_version: string;
  retrieval: { method: string; semantic: boolean; note: string };
}

export interface ContributionInput {
  category: LearnCategory;
  title: string;
  description: string;
  source: string;
  confirm_rights: boolean;
}

export interface LearnConsent {
  project_id: string;
  granted: boolean;
  policy_version: string;
  granted_at: string | null;
  withdrawn_entries: number;
}

export interface EvaluationTally {
  recommendations: number;
  accepted: number;
  rejected: number;
  acceptance_rate: number | null;
  rejection_rate: number | null;
  helpful: number;
  unhelpful: number;
  helpful_rate: number | null;
  corrections: number;
  incorrect_assumptions: number;
  evidence_resolved: number;
  evidence_persisting: number;
  evidence_not_checkable: number;
  evidence_resolution_rate: number | null;
}

export interface Evaluation {
  scope: "projects" | "global";
  projects: number | null;
  capped: boolean;
  summary: EvaluationTally;
  grounding: { reviews: number; rejected: number; rejection_rate: number | null };
  by_category: (EvaluationTally & { category: string })[];
  by_version: (EvaluationTally & {
    model: string;
    prompt_version: string;
    engine_version: string | null;
    reviews: number;
    grounding_rejected: number;
    grounding_rejection_rate: number | null;
  })[];
  by_board_bucket: (EvaluationTally & { bucket: string })[];
  not_measurable: { metric: string; reason: string }[];
  notes: string[];
}
