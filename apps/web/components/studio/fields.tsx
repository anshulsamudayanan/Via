"use client";

/** Fields for values of the board: rows of the properties panel, and the short ones in the row under the toolbar. */

import { cn } from "@via/ui";
import { type KeyboardEvent, useId, useState } from "react";

import { Prop } from "./parts";

const LABEL = "w-24 shrink-0 text-muted";
const INPUT = "h-6 w-full min-w-0 rounded-[4px] border bg-background px-1.5 text-xs text-foreground";

interface Typed {
  value: string;
  /** What is wrong with a text, or null. */
  check?: (text: string) => string | null;
  onCommit: (text: string) => void;
}

interface TextFieldProps extends Typed {
  label: string;
  editable: boolean;
  /** How it reads when it can't be edited, if that is different. */
  shown?: string;
  unit?: string;
  /** Texts to choose from. */
  options?: readonly string[];
  mono?: boolean;
  /** Says why the field is empty, for instance because several objects have different values. */
  placeholder?: string;
}

/** On one line and without what can't be seen, which KiCad's files have no place for. `_one_line` in via_opt/changes.py refuses it. */
const clean = (text: string) => text.replace(/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]+/gu, " ").trim();

/** Takes the text over on Enter or when the field is left. Escape puts the old one back. */
function useTyped({ value, check, onCommit }: Typed) {
  /** What is being typed. Null: nothing, the field shows the board's value. */
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const wrong = () => {
    const typed = text === null ? value : clean(text);
    return typed === value ? null : (check?.(typed) ?? null);
  };
  const take = () => {
    if (text === null) return;
    const problem = wrong();
    setError(problem);
    if (problem) return; // stays as it was typed, with the reason under it
    setText(null);
    if (clean(text) !== value) onCommit(clean(text));
  };
  return {
    error,
    input: {
      value: text ?? value,
      autoComplete: "off",
      spellCheck: false,
      "aria-invalid": error ? true : undefined,
      onChange: (e: { target: { value: string } }) => {
        setText(e.target.value);
        setError(null);
      },
      onBlur: take,
      onKeyDown: (e: KeyboardEvent<HTMLInputElement>) => {
        if (e.key === "Enter") {
          const problem = wrong();
          if (problem) setError(problem);
          else e.currentTarget.blur(); // which takes it over
        } else if (e.key === "Escape") {
          if (text === null) e.currentTarget.blur();
          setText(null);
          setError(null);
        }
      },
    },
  };
}

/** A row of the properties panel. Without `editable` it reads like the others. */
export function TextField({ label, value, editable, shown, check, onCommit, unit, options, mono = true, placeholder }: TextFieldProps) {
  const id = useId();
  const { error, input } = useTyped({ value, check, onCommit });
  if (!editable) return <Prop label={label} value={shown ?? value} mono={mono} />;
  return (
    <div className="px-3 py-0.5 text-xs">
      <div className="flex min-h-6 items-center gap-3">
        <dt className={cn(LABEL, "truncate")} title={label}><label htmlFor={id}>{label}</label></dt>
        <dd className="relative min-w-0 flex-1">
          <input
            {...input}
            id={id}
            placeholder={placeholder}
            list={options ? `${id}-options` : undefined}
            aria-describedby={error ? `${id}-error` : undefined}
            className={cn(INPUT, "placeholder:text-subtle", error ? "border-danger" : "border-border hover:border-border-strong", mono && "font-mono tabular-nums", unit && "pr-8")}
          />
          {unit ? <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 right-1.5 flex items-center text-[11px] text-subtle">{unit}</span> : null}
          {options ? <datalist id={`${id}-options`}>{options.map((o) => <option key={o} value={o} />)}</datalist> : null}
        </dd>
      </div>
      {error ? <p id={`${id}-error`} role="alert" className="pb-0.5 pl-27 text-danger">{error}</p> : null}
    </div>
  );
}

/** A short field with its label in front, for the row under the toolbar. What is wrong is in its tooltip and read out. */
export function SmallField({ label, unit, value, check, onCommit, ...rest }: Typed & { label: string; unit: string; "data-track-width"?: string }) {
  const id = useId();
  const { error, input } = useTyped({ value, check, onCommit });
  return (
    <span className="relative flex shrink-0 items-center" title={error ?? undefined}>
      <input
        {...rest}
        {...input}
        aria-label={label}
        aria-describedby={error ? `${id}-error` : undefined}
        inputMode="decimal"
        className={cn("h-6 w-19 rounded-[4px] border bg-background pr-7 pl-1.5 font-mono text-xs text-foreground tabular-nums", error ? "border-danger" : "border-border hover:border-border-strong")}
      />
      <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 right-1.5 flex items-center text-[11px] text-subtle">{unit}</span>
      {error ? <span id={`${id}-error`} role="alert" className="ml-1.5 text-danger">{error}</span> : null}
    </span>
  );
}

/** `cant`: why it can't be changed, for a setting that only some boards have. `checked` null: some are and some aren't. */
export function CheckField({ label, checked, onChange, cant }: { label: string; checked: boolean | null; onChange: (on: boolean) => void; cant?: string }) {
  return (
    <label title={cant} className={cn("flex min-h-6 items-center gap-2 px-3 text-xs", cant && "text-subtle")}>
      <input
        type="checkbox"
        ref={(el) => {
          if (el) el.indeterminate = checked === null;
        }}
        checked={checked ?? false}
        disabled={Boolean(cant)}
        onChange={(e) => onChange(e.target.checked)}
        className="accent-[var(--color-accent)]"
      />
      {label}
    </label>
  );
}

/** `value` null: several objects have different ones. */
export function SelectField<T extends string>({ label, value, options, onChange }: { label: string; value: T | null; options: readonly (readonly [T, string])[]; onChange: (value: T) => void }) {
  const id = useId();
  return (
    <div className="flex min-h-6 items-center gap-3 px-3 py-0.5 text-xs">
      <dt className={LABEL}><label htmlFor={id}>{label}</label></dt>
      <dd className="min-w-0 flex-1">
        <select id={id} value={value ?? ""} onChange={(e) => onChange(e.target.value as T)} className={cn(INPUT, "cursor-pointer border-border hover:border-border-strong")}>
          {value === null ? <option value="" disabled>Different</option> : null}
          {options.map(([v, text]) => <option key={v} value={v}>{text}</option>)}
        </select>
      </dd>
    </div>
  );
}

/** Name and value of something new. `check` looks at the name. */
export function AddField({ label, check, onAdd }: { label: string; check: (name: string) => string | null; onAdd: (name: string, value: string) => void }) {
  const [typed, setTyped] = useState<{ name: string; value: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (!typed) return <button type="button" onClick={() => setTyped({ name: "", value: "" })} className="mx-3 my-1 text-xs text-accent hover:underline">{label}</button>;
  const close = () => {
    setTyped(null);
    setError(null);
  };
  return (
    <form
      className="space-y-1 px-3 py-1 text-xs"
      onSubmit={(e) => {
        e.preventDefault();
        const [name, value] = [clean(typed.name), clean(typed.value)];
        const problem = check(name) ?? (value ? null : "Give it a value.");
        setError(problem);
        if (problem) return;
        onAdd(name, value);
        close();
      }}
      onKeyDown={(e) => e.key === "Escape" && close()}
    >
      <div className="flex gap-1.5">
        <input autoFocus aria-label="Field name" placeholder="Name" value={typed.name} onChange={(e) => setTyped({ ...typed, name: e.target.value })} className={cn(INPUT, "border-border")} />
        <input aria-label="Field value" placeholder="Value" value={typed.value} onChange={(e) => setTyped({ ...typed, value: e.target.value })} className={cn(INPUT, "border-border")} />
      </div>
      {error ? <p role="alert" className="text-danger">{error}</p> : null}
      <div className="flex gap-3">
        <button type="submit" className="text-accent hover:underline">Add</button>
        <button type="button" onClick={close} className="text-muted hover:text-foreground">Cancel</button>
      </div>
    </form>
  );
}
