/**
 * What the Assistant and Learn tabs are about, and what an AI model has answered about it.
 *
 * The model gets what VIA has measured of the board with its unsaved edits, never the file, and it answers with text.
 * Nothing of that is a change: when it suggests to have something optimized, VIA's optimizer works that out, and the
 * person sees it on the board and decides.
 */

import { ApiError, type ViaClient } from "@via/api-client";
import type { AIExplanationOutput, AIFocus, AIOutput, AIReference, Objective } from "@via/types";

import { errorMessage, rejectedProblems } from "@/lib/errors";
import { groupFindings, ruleLabel } from "@/lib/finding-groups";
import { OBJECTIVE_LABEL } from "@/lib/optimize-goals";

import type { Checks } from "./checks";
import type { StudioController } from "./controller";
import { type DraftSync, NOTHING_STORED } from "./draft-sync";
import type { Edits } from "./edits";
import type { Proposals } from "./proposals";
import { exists, KIND } from "./scene";
import { Store } from "./store";

export interface Subject {
  kind: "component" | "net" | "finding" | "proposal" | "board";
  /** As the server knows it. */
  id: string;
  label: string;
}

export interface Answer {
  question: string;
  subject: Subject;
  output: AIOutput;
  /** The edits that were on the board. */
  about: Edits;
}

/** What the model would have VIA's optimizer look for. */
export type Suggested = NonNullable<AIExplanationOutput["optimizations"]>[number];

export interface AssistantState {
  /** What to be about instead of what is selected, for as long as the same is selected. */
  picked: { kind: Subject["kind"]; selection: readonly number[]; net: number | null } | null;
  /** What has been typed. */
  text: string;
  asking: Pick<Answer, "question" | "subject"> | null;
  /** Why there is no answer. `consent`: the project's owner can allow it. */
  problem: { message: string; details: string[]; question: string; consent: boolean } | null;
  /** The newest first. They are gone when Studio is closed. */
  answers: readonly Answer[];
}

const BOARD: Subject = { kind: "board", id: "", label: "Board" };

/** What a part is, by the first letters of its reference (as in via_api/ai/board.py): words to look for in VIA Learn. */
const PARTS: Record<string, string> = {
  C: "capacitor decoupling", R: "resistor", L: "inductor", U: "IC decoupling", IC: "IC decoupling", J: "connector", P: "connector", D: "diode", Q: "transistor", Y: "crystal oscillator", F: "fuse",
};
/** What a net probably is for, by its name. */
const NETS: [RegExp, string][] = [
  [/(^|[/_])([ADP]?GND|VSS)/i, "ground return plane"],
  [/(^|\/)[+-]?\d+V|(^|[/_])(V(CC|DD|BUS|BAT|IN)|\+)/i, "power supply decoupling width"],
  [/CLK|CLOCK|XTAL|OSC|SCK|SCL/i, "clock crystal routing"],
  [/[+-]$|_[PN]$/i, "differential pair impedance"],
];
const TOP_RULES = 3;

export class Assistant extends Store<AssistantState> {
  constructor(
    private readonly api: Pick<ViaClient, "ai" | "drafts">,
    private readonly designId: string,
    private readonly revisionId: string,
    private readonly c: StudioController,
    private readonly sync: DraftSync | null,
    private readonly checks: Checks,
    private readonly proposals: Proposals,
  ) {
    super({ picked: null, text: "", asking: null, problem: null, answers: [] });
  }

  /** Everything that the person may mean now. First what is selected. */
  get subjects(): Subject[] {
    const { c: { scene, live, state: { selection, net } }, checks: { state: { open: finding, result } }, proposals: { state: { open: proposal } } } = this;
    const out: Subject[] = [];
    const [first] = selection;
    if (first !== undefined && selection.length === 1) {
      const part = scene.kind[first] === KIND.component ? first : scene.kind[first] === KIND.pad ? scene.parent[first]! : null;
      const name = part === null ? "" : live.part(part).reference;
      if (name) out.push({ kind: "component", id: name, label: name });
    }
    // Pieces of one net are that net.
    const of = first === undefined ? (net ?? -1) : selection.every((i) => scene.net[i] === scene.net[first]) ? scene.net[first]! : -1;
    if (of >= 0) out.push({ kind: "net", id: scene.nets[of]!.name, label: `Net ${scene.nets[of]!.name}` });
    if (finding && !result?.resolved.includes(finding)) out.push({ kind: "finding", id: finding.id, label: finding.title });
    if (proposal) out.push({ kind: "proposal", id: proposal.key, label: proposal.title });
    return [...out, BOARD];
  }

  get subject(): Subject {
    const { subjects, state: { picked }, c: { state: { selection, net } } } = this;
    const same = picked && picked.selection === selection && picked.net === net;
    return (same && subjects.find((s) => s.kind === picked.kind)) || subjects[0]!;
  }

  pick(kind: Subject["kind"]): void {
    const { selection, net } = this.c.state;
    this.set({ picked: { kind, selection, net } });
  }

  type = (text: string): void => this.set({ text });

  /** Asks about the board as it is on the screen. Each question stands for itself: the model isn't told the ones before. */
  async ask(question: string): Promise<void> {
    const { api, sync, checks, proposals, designId, revisionId: revision_id, subject } = this;
    question = question.trim();
    if (!question || this.state.asking) return;
    this.c.finishDrawing();
    this.set({ asking: { question, subject }, problem: null });
    const focus: AIFocus | null = subject.kind === "board" ? null : { kind: subject.kind, id: subject.id };
    try {
      const about = sync ? await sync.settled() : NOTHING_STORED;
      if (!about) return this.fail(question, "Your last edits couldn't be stored, so the assistant can't see them. Try again once they are.");
      const output = sync
        ? await api.drafts.explain(designId, { revision_id, version: about.version, question, focus, checked_version: checks.checked, ...(subject.kind === "proposal" ? { proposals: proposals.request, proposals_version: proposals.about.version } : {}) })
        : await api.ai.explain(designId, { question, ...(focus ? { focus } : {}), ...(checks.state.result?.run_id ? { run_id: checks.state.result.run_id } : {}) });
      this.set({ asking: null, text: this.state.text.trim() === question ? "" : this.state.text, answers: [{ question, subject, output, about }, ...this.state.answers] });
    } catch (err) {
      this.fail(question, errorMessage(err, "The assistant couldn't answer. Please try again."), err);
    }
  }

  private fail(question: string, message: string, err?: unknown): void {
    this.set({ asking: null, problem: { message, question, details: rejectedProblems(err), consent: err instanceof ApiError && err.code === "consent_required" } });
  }

  /** The project's owner allows it, and the question is asked again. */
  async allow(projectId: string): Promise<void> {
    const { problem } = this.state;
    if (!problem) return;
    try {
      await this.api.ai.grantConsent(projectId);
      await this.ask(problem.question);
    } catch (err) {
      this.fail(problem.question, errorMessage(err), err);
    }
  }

  /** What an answer refers to, if that is on the board and can be shown. */
  place({ kind, id }: AIReference): { label: string; show: () => void } | null {
    const { c, checks } = this;
    if (kind === "component") {
      const i = this.part(id);
      return i === null ? null : { label: id, show: () => c.reveal([i]) };
    }
    if (kind === "net") {
      const net = c.scene.nets.findIndex((n) => n.name === id);
      return net < 0 ? null : { label: `Net ${id}`, show: () => c.highlightNet(net, true) };
    }
    if (kind === "layer") return c.live.model.layers.some((l) => l.name === id) ? { label: id, show: () => c.setActiveLayer(id) } : null;
    const finding = kind === "finding" && checks.state.result?.findings.find((f) => f.id === id);
    return finding ? { label: finding.title, show: () => checks.show(finding) } : null;
  }

  private part(reference: string): number | null {
    const { scene: s, live } = this.c;
    for (let i = 0; i < s.count; i++) if (s.kind[i] === KIND.component && exists(s, i) && live.part(i).reference === reference) return i;
    return null;
  }

  /** Has VIA's optimizer look for what the model suggested. What comes of it is a proposal like any other. */
  workOut({ objective, components }: Suggested): void {
    const { proposals, c } = this;
    const parts = objective === "placement" ? components.flatMap((r) => this.part(r) ?? []) : [];
    if (parts.length) c.reveal(parts);
    proposals.wish({ goals: { ...proposals.state.goals, objectives: new Set([objective]) }, onlySelected: parts.length > 0 });
    void proposals.run();
  }

  /** What to look for in VIA Learn: what kind of thing it is, not what it is called on this board. */
  words({ kind, id }: Subject): string {
    if (kind === "component") {
      const i = this.part(id);
      if (i === null) return "";
      const { value, footprint } = this.c.live.part(i);
      const families = footprint.match(/\b[A-Z]{3,}(?=[-_:\d]|$)/g)?.filter((w) => w !== "SMD" && w !== "THT") ?? [];
      return [PARTS[id.replace(/\d.*$/, "")], value, ...families].filter(Boolean).join(" ");
    }
    if (kind === "net") return NETS.find(([name]) => name.test(id))?.[1] ?? "routing track width";
    if (kind === "proposal") return this.proposals.state.open?.objectives.map((o) => OBJECTIVE_LABEL[o as Objective]).join(" ") ?? "";
    const { open, result } = this.checks.state;
    if (kind === "finding") return open ? `${open.title} ${ruleLabel(open.category)}` : "";
    // The board: what the checks find most seriously wrong with it.
    return groupFindings(result?.findings.filter((f) => f.status === "open") ?? []).slice(0, TOP_RULES).map((g) => g.title).join(" ");
  }
}
