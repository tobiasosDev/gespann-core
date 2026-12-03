import { Check } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useId } from "react";
import { cn } from "../../cn.ts";

/** Arrow keys, Home and End move between the options of a group, as in a native radio group. */
export function moveFocus(e: KeyboardEvent<HTMLElement>, selector: string, vertical = false): HTMLElement | null {
  const next = vertical ? ["ArrowDown"] : ["ArrowRight", "ArrowDown"];
  const prev = vertical ? ["ArrowUp"] : ["ArrowLeft", "ArrowUp"];
  if (![...next, ...prev, "Home", "End"].includes(e.key)) return null;
  const items = [...e.currentTarget.querySelectorAll<HTMLElement>(selector)].filter((el) => !el.hasAttribute("disabled"));
  const at = items.indexOf(document.activeElement as HTMLElement);
  const to = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1 : next.includes(e.key) ? (at + 1) % items.length : (at - 1 + items.length) % items.length;
  const el = items[to];
  if (!el) return null;
  e.preventDefault();
  el.focus();
  return el;
}

export interface Option<V extends string> {
  value: V;
  label: ReactNode;
  /** Shown as a tooltip and read by screen readers. */
  title?: string;
  disabled?: boolean;
}

/**
 * One of a few short options, side by side: Web app / iOS app, Use / Own / Off. Picking one applies it.
 * For more than four options or options that need a sentence each, use RadioList.
 */
export function Segmented<V extends string>({ label, options, value, onChange, disabled, size = "md", className }: { label: string; options: Option<V>[]; value: V | null; onChange: (v: V) => void; disabled?: boolean; size?: "sm" | "md"; className?: string }) {
  const focusable = options.find((o) => o.value === value && !o.disabled)?.value ?? options.find((o) => !o.disabled)?.value;
  return (
    <div
      role="radiogroup"
      aria-label={label}
      className={cn("inline-flex max-w-full shrink-0 flex-wrap rounded-md border border-border bg-background p-0.5", className)}
      onKeyDown={(e) => {
        const el = moveFocus(e, "[role=radio]");
        const v = el?.dataset.value as V | undefined;
        if (v && !disabled) onChange(v);
      }}
    >
      {options.map((o) => {
        const on = value === o.value;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={on}
            data-value={o.value}
            title={o.title}
            tabIndex={o.value === focusable ? 0 : -1}
            disabled={disabled || o.disabled}
            onClick={() => !on && onChange(o.value)}
            className={cn(
              "inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-[5px] whitespace-nowrap transition-colors disabled:cursor-not-allowed disabled:opacity-40",
              size === "sm" ? "h-7 px-2.5 text-small" : "h-8 px-3 text-body",
              on ? "bg-accent font-medium text-foreground shadow-[inset_0_0_0_1px_var(--color-border)]" : "text-muted-foreground hover:text-foreground",
            )}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

/** A choice that can be on together with others: a branch, a screen size. Shows a tick when on. */
export function Chip({ on, onChange, disabled, children, className }: { on: boolean; onChange: (on: boolean) => void; disabled?: boolean; children: ReactNode; className?: string }) {
  return (
    <button
      type="button"
      aria-pressed={on}
      disabled={disabled}
      onClick={() => onChange(!on)}
      className={cn(
        "inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md border px-3 text-body whitespace-nowrap transition-colors disabled:cursor-not-allowed disabled:opacity-60",
        on ? "border-foreground/40 bg-accent font-medium text-foreground" : "border-border text-muted-foreground hover:border-muted-foreground/50 hover:text-foreground",
        className,
      )}
    >
      {on && <Check className="size-3.5" strokeWidth={3} aria-hidden="true" />}
      {children}
    </button>
  );
}

export interface RadioOption<V extends string> {
  value: V;
  label: ReactNode;
  description?: ReactNode;
  /** Small facts on the right, e.g. price or score; wraps under the label on phones. */
  aside?: ReactNode;
  disabled?: boolean;
}

/**
 * One of several options that each need a line of explanation, as rows in a bordered list: the
 * model, the sign-in. Native radios underneath, so arrow keys and screen readers work as usual.
 */
export function RadioList<V extends string>({ label, options, value, onChange, disabled, className }: { label: string; options: RadioOption<V>[]; value: V | null; onChange: (v: V) => void; disabled?: boolean; className?: string }) {
  const name = useId();
  return (
    <fieldset className={cn("min-w-0 divide-y divide-border overflow-hidden rounded-lg border border-border bg-card", className)}>
      <legend className="sr-only">{label}</legend>
      {options.map((o) => {
        const on = value === o.value;
        const off = disabled || o.disabled;
        return (
          <label
            key={o.value}
            className={cn(
              "flex min-w-0 cursor-pointer flex-wrap items-start gap-x-3 gap-y-1 px-4 py-3 transition-colors has-focus-visible:outline-2 has-focus-visible:-outline-offset-2 has-focus-visible:outline-info",
              on ? "bg-accent" : "hover:bg-accent/60",
              off && "cursor-not-allowed opacity-50",
            )}
          >
            <input type="radio" className="peer sr-only" name={name} value={o.value} checked={on} disabled={off} onChange={() => onChange(o.value)} />
            <span className={cn("mt-1 grid size-4 shrink-0 place-items-center rounded-full border-[1.5px]", on ? "border-foreground" : "border-muted-foreground/60")} aria-hidden="true">
              {on && <span className="size-2 rounded-full bg-foreground" />}
            </span>
            <span className="min-w-0 flex-1 basis-48">
              <span className="block text-body font-medium">{o.label}</span>
              {o.description && <span className="block text-small text-muted-foreground">{o.description}</span>}
            </span>
            {o.aside && <span className="w-full pl-7 text-small text-muted-foreground tabular-nums sm:w-auto sm:pl-0 sm:text-right">{o.aside}</span>}
          </label>
        );
      })}
    </fieldset>
  );
}
