"use client";

/** Questions about what is selected, a finding, a proposal or the board, and what an AI model answers. */

import type { AIReference } from "@via/types";
import { Button, cn, Spinner, Textarea } from "@via/ui";
import { AlertTriangle, Lightbulb } from "lucide-react";
import { type KeyboardEvent, useEffect, useId } from "react";

import { AIAnswer, Problems } from "@/components/analysis/finding-parts";
import { useApi } from "@/components/api-context";
import { Knowledge } from "@/components/learn/recommendation-feedback";
import { errorMessage } from "@/lib/errors";
import { OBJECTIVE_LABEL } from "@/lib/optimize-goals";
import type { Answer as Answered, Subject, Suggested } from "@/lib/studio/assistant";
import { sameBoard } from "@/lib/studio/edits";
import { useAsync } from "@/lib/use-async";

import { useStore, useStudio } from "./context";
import { Note, Part, words } from "./parts";
import { Act } from "./route-options";

const QUESTIONS: Record<Subject["kind"], readonly string[]> = {
  component: ["What does this part do on this board?", "Is it placed well, and what are the trade-offs?", "What matters most when I route it?"],
  net: ["What is this net for?", "Is it routed well, and what are the trade-offs?", "What should its width and clearance depend on?"],
  finding: ["Why is this a problem?", "How can I fix it, and what does each way cost?", "When can I leave it as it is?"],
  proposal: ["What do I gain, and what does it cost me?", "What do I have to check after taking it?"],
  board: ["What should I look at first?", "What could be improved?", "Where are the risks in its placement and routing?"],
};

/** What the tab is about: what is selected, or something else that is open. */
export function Subjects() {
  const { assistant, checks, proposals } = useStudio(); // which also says when the selection changes
  useStore(assistant);
  useStore(checks);
  useStore(proposals);
  useEffect(() => void checks.load(), [checks]); // what is known of the board is part of what is asked and looked for
  const { subject } = assistant;
  return (
    <div role="group" aria-label="About" className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border px-1.5 py-1 text-xs">
      {assistant.subjects.map((s) => (
        <button
          key={s.kind} type="button" aria-pressed={s.kind === subject.kind} title={s.label} onClick={() => assistant.pick(s.kind)}
          className={cn("h-6 max-w-full truncate rounded-[4px] px-1.5", s.kind === subject.kind ? "bg-surface-hover text-foreground" : "text-muted hover:bg-surface-hover hover:text-foreground")}
        >
          {s.label}
        </button>
      ))}
    </div>
  );
}

export function AssistantPanel() {
  const { design, revision } = useStudio();
  const client = useApi();
  const ai = useAsync((s) => client.ai.status(s), [client]);
  if (ai.error) return <><Note>{errorMessage(ai.error)}</Note><div className="px-1.5"><Act label="Try again" onClick={ai.reload} /></div></>;
  if (!ai.data) return <div className="p-3"><Spinner label="Loading the assistant" /></div>;
  if (!ai.data.enabled) return <Note>The assistant is off, because no AI provider is configured on this VIA server. VIA&apos;s checks, its optimizer and VIA Learn work without one.</Note>;
  if (revision.id !== design.current_revision?.id) return <Note>The assistant answers questions about the current revision. This is r{revision.revision_number}.</Note>;
  return <Conversation external={ai.data.external ? words(ai.data.provider) : null} />;
}

function Conversation({ external }: { external: string | null }) {
  const { assistant, project } = useStudio();
  const { text, asking, problem, answers } = useStore(assistant);
  const hint = useId();
  const { subject } = assistant;
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
    e.preventDefault();
    void assistant.ask(text);
  };
  return (
    <>
      <Subjects />
      <div className="min-h-0 flex-1 overflow-y-auto text-xs leading-relaxed">
        <form className="space-y-1.5 border-b border-border px-3 py-2" onSubmit={(e) => { e.preventDefault(); void assistant.ask(text); }}>
          <Textarea aria-label="Question" aria-describedby={hint} rows={2} maxLength={2000} placeholder={subject.kind === "board" ? "Ask about the board" : `Ask about ${subject.label}`} value={text} onChange={(e) => assistant.type(e.target.value)} onKeyDown={onKey} className="min-h-0 text-xs" />
          <div className="flex items-center gap-2">
            <Button type="submit" size="sm" disabled={asking !== null || !text.trim()}>Ask</Button>
            {asking ? <span role="status" className="flex min-w-0 items-center gap-1.5 text-muted"><Spinner label="" /> <span className="truncate">Asking about {asking.subject.kind === "board" ? "the board" : asking.subject.label}</span></span> : null}
          </div>
          <ul aria-label="Questions to start with" className="-mx-1.5">
            {QUESTIONS[subject.kind].map((q) => (
              <li key={q}><button type="button" disabled={asking !== null} onClick={() => void assistant.ask(q)} className="w-full rounded-[4px] px-1.5 py-0.5 text-left text-muted hover:bg-surface-hover hover:text-foreground disabled:pointer-events-none disabled:text-subtle">{q}</button></li>
            ))}
          </ul>
          <p id={hint} className="text-muted">
            {external ? `What VIA measures of the board is sent to ${external}, never the file. ` : null}
            Answers can be wrong. The assistant changes nothing on the board, and each question stands for itself.
          </p>
        </form>
        {problem ? (
          <div role="alert" className="space-y-1.5 border-b border-border px-3 py-2">
            <p className="flex items-start gap-1.5"><AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden="true" />{problem.message}</p>
            <Problems list={problem.details} />
            {problem.consent && project.my_role === "owner" ? <Button size="sm" onClick={() => void assistant.allow(project.id)}>Allow AI processing for this project</Button> : null}
          </div>
        ) : null}
        <ol aria-label="Answers" className="divide-y divide-border">{answers.map((a) => <li key={a.output.id}><Answer a={a} /></li>)}</ol>
      </div>
    </>
  );
}

const once = (refs: readonly AIReference[]) => refs.filter((r, k) => refs.findIndex((o) => o.kind === r.kind && o.id === r.id) === k);

function Answer({ a: { question, subject, output, about } }: { a: Answered }) {
  const { assistant, controller } = useStudio();
  const { references = [], optimizations = [] } = output.output;
  const places = once(references).flatMap((r) => assistant.place(r) ?? []);
  return (
    <article aria-label={question} className="space-y-2 px-3 py-2">
      <div>
        <h3 className="font-medium">{question}</h3>
        <p className="text-muted">{subject.label}{sameBoard(about, controller.editor.history) ? null : ", before your last edits"}</p>
      </div>
      <AIAnswer output={output} className="rounded-none border-0 bg-transparent p-0 text-xs" />
      {places.length ? (
        <Part title="On the board">
          <ul className="flex flex-wrap gap-x-2.5 gap-y-0.5">{places.map((p, k) => <li key={k}><button type="button" onClick={p.show} className="text-left break-all text-accent hover:underline">{p.label}</button></li>)}</ul>
        </Part>
      ) : null}
      {optimizations.map((o, k) => <Suggestion key={k} o={o} />)}
      <Knowledge items={output.knowledge ?? []} newTab />
    </article>
  );
}

/** Something the model would have worked out. VIA does that, and shows it on the board before anything is changed. */
function Suggestion({ o }: { o: Suggested }) {
  const { assistant, proposals, readOnly, showResults } = useStudio();
  const { running } = useStore(proposals);
  const parts = o.objective === "placement" && o.components.length ? `, only moving ${o.components.join(", ")}` : "";
  return (
    <Part title="VIA can work this out">
      <p>{OBJECTIVE_LABEL[o.objective]}{parts}: {o.why}</p>
      {readOnly ? null : (
        <div className="-mx-1.5 flex">
          <Act
            label="Work it out" icon={<Lightbulb />} disabled={running}
            onClick={() => {
              showResults("optimize");
              assistant.workOut(o);
            }}
          />
        </div>
      )}
    </Part>
  );
}
