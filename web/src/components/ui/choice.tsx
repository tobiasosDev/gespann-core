import { Check } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useId } from "react";
import { cn } from "../../cn.ts";
import { useControllable } from "./state.ts";
import "./ui.css";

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

/** What Segmented, Chip and RadioList take to work inside a plain form, besides the controlled `value`/`onChange`. */
interface FormProps {
  /** Submitted under this name with the form, like a native input. */
  name?: string;
  /** The id of a form the control belongs to when it sits outside it. */
  form?: string;
}

/**
 * One of a few short options, side by side: Web app / iOS app, Use / Own / Off. Picking one applies it.
 * For more than four options or options that need a sentence each, use RadioList. Controlled with
 * `value` and `onChange`, or in a plain form with `name` and `defaultValue`.
 */
export function Segmented<V extends string>({ label, options, value, defaultValue = null, onChange, name, form, disabled, size = "md", className }: { label: string; options: Option<V>[]; value?: V | null; defaultValue?: V | null; onChange?: (v: V) => void; disabled?: boolean; size?: "sm" | "md"; className?: string } & FormProps) {
  const [current, set] = useControllable<V | null>(value, defaultValue, onChange as ((v: V | null) => void) | undefined);
  const focusable = options.find((o) => o.value === current && !o.disabled)?.value ?? options.find((o) => !o.disabled)?.value;
  return (
    <div
      role="radiogroup"
      aria-label={label}
      className={cn("inline-flex max-w-full shrink-0 flex-wrap rounded-md border border-border bg-background p-0.5", className)}
      onKeyDown={(e) => {
        const el = moveFocus(e, "[role=radio]");
        const v = el?.dataset.value as V | undefined;
        if (v && !disabled) set(v);
      }}
    >
      {name && <input type="hidden" name={name} value={current ?? ""} form={form} />}
      {options.map((o) => {
        const on = current === o.value;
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
            onClick={() => !on && set(o.value)}
            className={cn(
              "ui-hit relative inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-[5px] whitespace-nowrap transition-colors disabled:cursor-not-allowed disabled:opacity-40",
              size === "sm" ? "h-7 px-2.5 text-small" : "h-8 px-3 text-body",
              on ? "ui-selected bg-accent font-medium text-foreground" : "text-muted-foreground hover:text-foreground",
            )}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

/**
 * A choice that can be on together with others: a branch, a screen size. Shows a tick when on.
 * Controlled with `on` and `onChange`, or in a plain form with `name`, `value` and `defaultOn`: like
 * a checkbox, the form gets `name=value` only while it is on.
 */
export function Chip({ on, defaultOn = false, onChange, name, form, value = "on", disabled, children, className }: { on?: boolean; defaultOn?: boolean; onChange?: (on: boolean) => void; value?: string; disabled?: boolean; children: ReactNode; className?: string } & FormProps) {
  const [current, set] = useControllable(on, defaultOn, onChange);
  return (
    <button
      type="button"
      aria-pressed={current}
      disabled={disabled}
      onClick={() => set(!current)}
      className={cn(
        "ui-hit relative inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md border px-3 text-body whitespace-nowrap transition-colors disabled:cursor-not-allowed disabled:opacity-60",
        current ? "border-foreground/40 bg-accent font-medium text-foreground" : "border-border text-muted-foreground hover:border-muted-foreground/50 hover:text-foreground",
        className,
      )}
    >
      {name && current && <input type="hidden" name={name} value={value} form={form} />}
      {current && <Check className="size-3.5" strokeWidth={3} aria-hidden="true" />}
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
 * Controlled with `value` and `onChange`, or in a plain form with `name`, `defaultValue` and `required`.
 * `tiles`: two or three options side by side, each with its own border, for a question asked in place.
 */
export function RadioList<V extends string>({ label, options, value, defaultValue = null, onChange, name, form, required, disabled, tiles, className }: { label: string; options: RadioOption<V>[]; tiles?: boolean; value?: V | null; defaultValue?: V | null; onChange?: (v: V) => void; required?: boolean; disabled?: boolean; className?: string } & FormProps) {
  const autoName = useId();
  const [current, set] = useControllable<V | null>(value, defaultValue, onChange as ((v: V | null) => void) | undefined);
  return (
    <fieldset className={cn("min-w-0", tiles ? "grid gap-3 sm:grid-cols-2" : "divide-y divide-border overflow-hidden rounded-lg border border-border bg-card", className)}>
      <legend className="sr-only">{label}</legend>
      {options.map((o) => {
        const on = current === o.value;
        const off = disabled || o.disabled;
        return (
          <label
            key={o.value}
            className={cn(
              "flex min-w-0 cursor-pointer flex-wrap items-start gap-x-3 gap-y-1 px-4 py-3 transition-colors has-focus-visible:outline-2 has-focus-visible:-outline-offset-2 has-focus-visible:outline-info",
              tiles && "rounded-lg border bg-card",
              tiles ? (on ? "border-primary ring-1 ring-primary" : "border-border hover:bg-accent/60") : on ? "bg-accent" : "hover:bg-accent/60",
              off && "cursor-not-allowed opacity-50",
            )}
          >
            <input type="radio" className="peer sr-only" name={name ?? autoName} form={form} required={required} value={o.value} checked={on} disabled={off} onChange={() => set(o.value)} />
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
