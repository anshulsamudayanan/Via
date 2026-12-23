"use client";

import { AlertTriangle, Check, X } from "lucide-react";
import { cn } from "@via/ui";

import { useStore, useStudio } from "./context";
import { plural } from "./parts";
import { Act, Acts, Choice, Options } from "./route-options";

/** Under the toolbar while a proposal is on the board: which board is shown, how they compare, and the choice. */
export function PreviewBar() {
  const { controller, state, proposals } = useStudio();
  const { open } = useStore(proposals);
  const { editor } = controller;
  const { preview } = editor;
  if (!preview) return null;
  const { before, after, moves } = preview;
  const follow = (on: boolean) => {
    controller.setPrefs({ follow: on });
    proposals.look();
  };
  return (
    <Options label="Proposal on the board">
      <span className="max-w-72 shrink-0 truncate font-medium" title={open?.title}>{open?.title}</span>
      <Choice label="Board shown" options={[["now", "Now", "The board as it is (O)"], ["proposed", "Proposed", "The board as it would be (O)"]]} value={state.preview!} onChange={(v) => editor.compare(v === "proposed")} />
      <Count label="Missing connections" was={before.missing} now={after.missing} />
      <Count label="Short circuits" was={before.shorts} now={after.shorts} />
      {before.close === null || after.close === null ? null : <Count label="Too close" was={before.close} now={after.close} title="Tracks and vias that are too close to other copper, a hole or the board's edge" />}
      {moves.length ? (
        <label className="flex shrink-0 items-center gap-1.5" title="On: tracks go along with the parts that move, as when you drag them. Off: only the parts move.">
          <input type="checkbox" checked={preview.follow} onChange={(e) => follow(e.target.checked)} className="accent-[var(--color-accent)]" />
          Connected tracks follow
        </label>
      ) : null}
      <Acts>
        <TakeButton />
        <Act label="Close" keys="Esc" icon={<X />} onClick={editor.leave} />
      </Acts>
    </Options>
  );
}

function Count({ label, was, now, title }: { label: string; was: number; now: number; title?: string }) {
  const worse = now > was;
  return (
    <span title={title} className="flex shrink-0 items-center gap-1.5">
      <span className="text-muted">{label}</span>
      <span className={cn("flex items-center gap-1 font-mono tabular-nums", worse && "text-warning")}>
        {worse ? <AlertTriangle className="size-3.5" aria-label="More than now" /> : null}
        {was === now ? now : `${was} → ${now}`}
      </span>
    </span>
  );
}

/** The one way in which a proposal becomes an edit. */
export function TakeButton() {
  const { proposals } = useStudio();
  const { open } = useStore(proposals);
  if (!open) return null;
  const why = proposals.objection(open);
  return (
    <button
      type="button" disabled={why !== null} onClick={proposals.take}
      title={why ?? "Makes it one edit, which you can undo. The design itself changes when you save the board."}
      className="flex h-6 shrink-0 items-center gap-1 rounded-[4px] bg-accent px-2 text-accent-foreground hover:bg-accent-hover disabled:bg-transparent disabled:text-subtle [&>svg]:size-3.5"
    >
      <Check aria-hidden="true" />
      Take {plural(proposals.chosen(open).length, "change")}
    </button>
  );
}
