import { ChevronDown } from "lucide-react";
import { type ChangeEvent, createContext, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes, useContext, useId } from "react";
import { cn } from "../../cn.ts";
import "./ui.css";

interface FieldIds {
  id: string;
  describedBy: string | undefined;
  invalid: boolean;
}
const FieldContext = createContext<FieldIds | null>(null);

/** The id, description and error state a control inside a Field takes over, unless it sets its own. */
function useField<P extends { id?: string; "aria-describedby"?: string; "aria-invalid"?: InputHTMLAttributes<HTMLInputElement>["aria-invalid"] }>(p: P): P {
  const f = useContext(FieldContext);
  if (!f) return p;
  return { ...p, id: p.id ?? f.id, "aria-describedby": p["aria-describedby"] ?? f.describedBy, "aria-invalid": p["aria-invalid"] ?? (f.invalid || undefined) };
}

/**
 * A label above one control, an optional hint under it and the error when saving failed. The control
 * inside (Input, Select, Textarea) gets its id and description from here, so screen readers read all three.
 */
export function Field({ label, hint, error, className, children }: { label: ReactNode; hint?: ReactNode; error?: ReactNode; className?: string; children: ReactNode }) {
  const id = useId();
  const hintId = hint ? `${id}-hint` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  const describedBy = [hintId, errorId].filter(Boolean).join(" ") || undefined;
  return (
    <FieldContext.Provider value={{ id, describedBy, invalid: !!error }}>
      <div className={cn("min-w-0 space-y-1.5", className)}>
        <label htmlFor={id} className="block text-small font-medium">
          {label}
        </label>
        {children}
        {hint && (
          <p id={hintId} className="text-small text-muted-foreground">
            {hint}
          </p>
        )}
        {error && (
          <p id={errorId} className="text-small text-bad">
            {error}
          </p>
        )}
      </div>
    </FieldContext.Provider>
  );
}

const field =
  "w-full min-w-0 rounded-md border border-input bg-background px-2.5 text-body text-foreground placeholder:text-muted-foreground transition-colors focus:border-info/60 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-bad/60";
/** 44 px to touch on phones, 36 px from `sm` up; the same as a `md` Button, so they line up in a Toolbar. */
const height = "h-11 sm:h-9";

export function Input({ className, ...p }: InputHTMLAttributes<HTMLInputElement>) {
  return <input className={cn(field, height, className)} {...useField(p)} />;
}

/**
 * A native select with the app's look. `className` styles the select itself (height, font);
 * `wrapperClassName` places it in the layout (width, flex), since the chevron sits in a wrapper.
 */
export function Select({ className, wrapperClassName, children, ...p }: SelectHTMLAttributes<HTMLSelectElement> & { wrapperClassName?: string }) {
  return (
    <span className={cn("relative inline-flex w-full min-w-0", wrapperClassName)}>
      <select className={cn(field, height, "cursor-pointer appearance-none pr-8", className)} {...useField(p)}>
        {children}
      </select>
      <ChevronDown className="pointer-events-none absolute top-1/2 right-2.5 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
    </span>
  );
}

export function Textarea({ className, ...p }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea className={cn(field, "min-h-28 py-2 font-mono leading-relaxed", className)} {...useField(p)} />;
}

/**
 * Checkbox and Switch are native checkboxes, so they work both ways: controlled (`checked` and
 * `onChange`) or inside a plain form (`name`, `value`, `defaultChecked`, `required`, `form`), which
 * submits them like any checkbox. Every other input attribute reaches the input too.
 */
type ToggleProps = Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "onChange" | "children"> & {
  onChange?: (checked: boolean, e: ChangeEvent<HTMLInputElement>) => void;
  label: ReactNode;
  description?: ReactNode;
};

/** A box to tick inside a form or list, saved with the rest. For a setting that applies at once, use Switch. */
export function Checkbox({ onChange, label, description, className, ...p }: ToggleProps) {
  return (
    <label className={cn("ui-hit relative flex min-w-0 cursor-pointer items-start gap-2.5 has-disabled:cursor-not-allowed", className)}>
      <span className="relative mt-1 grid size-4 shrink-0 place-items-center">
        <input
          {...p}
          type="checkbox"
          className="peer size-4 cursor-pointer appearance-none rounded-sm border-[1.5px] border-muted-foreground/60 bg-background transition-colors checked:border-foreground checked:bg-foreground disabled:cursor-not-allowed disabled:opacity-50"
          onChange={onChange && ((e) => onChange(e.target.checked, e))}
        />
        <svg viewBox="0 0 16 16" className="pointer-events-none absolute size-3 text-background opacity-0 peer-checked:opacity-100" aria-hidden="true">
          <path d="M3.5 8.5l3 3 6-7" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </span>
      <span className="min-w-0">
        <span className="block text-body font-medium">{label}</span>
        {description && <span className="block text-small text-muted-foreground">{description}</span>}
      </span>
    </label>
  );
}

/**
 * On or off for something that takes effect when flipped: a mail, the merge gate, testing PRs.
 * The label says what is on; the switch never needs a "Turn on" button next to it. A native checkbox
 * with the switch role: Space flips it, screen readers say "switch, on", and a form submits it.
 */
export function Switch({ onChange, label, description, className, id: ownId, ...p }: ToggleProps) {
  const autoId = useId();
  const id = ownId ?? autoId;
  return (
    <div className={cn("flex min-w-0 items-start justify-between gap-4", className)}>
      <span className="min-w-0">
        <label htmlFor={id} className={cn("block cursor-pointer text-body font-medium", p.disabled && "cursor-not-allowed")}>
          {label}
        </label>
        {description && (
          <span id={`${id}-d`} className="block text-small text-muted-foreground">
            {description}
          </span>
        )}
      </span>
      {/* A second label around the control: it has no text, so the name stays the one above, and it carries the 44 px hit area. */}
      <label className={cn("ui-hit relative mt-0.5 grid shrink-0 cursor-pointer", p.disabled && "cursor-not-allowed")}>
        <input
          aria-describedby={description ? `${id}-d` : undefined}
          {...p}
          id={id}
          type="checkbox"
          role="switch"
          className="peer col-start-1 row-start-1 h-6 w-10 cursor-pointer appearance-none rounded-full border border-input bg-muted transition-colors checked:border-foreground checked:bg-foreground disabled:cursor-not-allowed disabled:opacity-40"
          onChange={onChange && ((e) => onChange(e.target.checked, e))}
        />
        <span
          className="pointer-events-none col-start-1 row-start-1 size-4 translate-x-1 self-center rounded-full bg-muted-foreground transition-transform peer-checked:translate-x-5 peer-checked:bg-background peer-disabled:opacity-40 motion-reduce:transition-none"
          aria-hidden="true"
        />
      </label>
    </div>
  );
}
