import { ChevronDown } from "lucide-react";
import { createContext, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes, useContext, useId } from "react";
import { cn } from "../../cn.ts";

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

export function Input({ className, ...p }: InputHTMLAttributes<HTMLInputElement>) {
  return <input className={cn(field, "h-9", className)} {...useField(p)} />;
}

export function Select({ className, children, ...p }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <span className={cn("relative inline-flex w-full min-w-0", className)}>
      <select className={cn(field, "h-9 cursor-pointer appearance-none pr-8")} {...useField(p)}>
        {children}
      </select>
      <ChevronDown className="pointer-events-none absolute top-1/2 right-2.5 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
    </span>
  );
}

export function Textarea({ className, ...p }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea className={cn(field, "min-h-28 py-2 font-mono leading-relaxed", className)} {...useField(p)} />;
}

type ToggleProps = { checked: boolean; onChange: (checked: boolean) => void; disabled?: boolean; label: ReactNode; description?: ReactNode; className?: string };

/** A box to tick inside a form or list, saved with the rest. For a setting that applies at once, use Switch. */
export function Checkbox({ checked, onChange, disabled, label, description, className }: ToggleProps) {
  return (
    <label className={cn("flex min-w-0 cursor-pointer items-start gap-2.5 has-disabled:cursor-not-allowed", className)}>
      <span className="relative mt-1 grid size-4 shrink-0 place-items-center">
        <input
          type="checkbox"
          className="peer size-4 cursor-pointer appearance-none rounded-sm border-[1.5px] border-muted-foreground/60 bg-background transition-colors checked:border-foreground checked:bg-foreground disabled:cursor-not-allowed disabled:opacity-50"
          checked={checked}
          disabled={disabled}
          onChange={(e) => onChange(e.target.checked)}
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
 * The label says what is on; the switch never needs a "Turn on" button next to it.
 */
export function Switch({ checked, onChange, disabled, label, description, className }: ToggleProps) {
  const id = useId();
  return (
    <div className={cn("flex min-w-0 items-start justify-between gap-4", className)}>
      <span className="min-w-0">
        <label htmlFor={id} className={cn("block cursor-pointer text-body font-medium", disabled && "cursor-not-allowed")}>
          {label}
        </label>
        {description && (
          <span id={`${id}-d`} className="block text-small text-muted-foreground">
            {description}
          </span>
        )}
      </span>
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        aria-describedby={description ? `${id}-d` : undefined}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className={cn(
          "group relative mt-0.5 inline-flex h-6 w-10 shrink-0 cursor-pointer items-center rounded-full border transition-colors disabled:cursor-not-allowed disabled:opacity-40",
          checked ? "border-foreground bg-foreground" : "border-input bg-muted",
        )}
      >
        <span className={cn("size-4 rounded-full transition-transform motion-reduce:transition-none", checked ? "translate-x-5 bg-background" : "translate-x-1 bg-muted-foreground")} />
      </button>
    </div>
  );
}
