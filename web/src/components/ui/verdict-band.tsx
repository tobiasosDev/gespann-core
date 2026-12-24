import { Check, ChevronRight, Clock, GitCommitHorizontal, GitMerge, Hourglass, type LucideIcon, Minus, SkipForward, Square, X } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { cn } from "../../cn.ts";
import { OUTCOMES, type OutcomeIcon as IconName, type OutcomeKey } from "../../outcome.ts";

import type { BandForm } from "../../run-state.ts";

const GLYPH: Partial<Record<IconName, LucideIcon>> = {
  check: Check,
  cross: X,
  dash: Minus,
  skip: SkipForward,
  split: GitMerge,
  clock: Clock,
  hourglass: Hourglass,
  replaced: GitCommitHorizontal,
  stop: Square,
};

const SURFACE = {
  ok: "border-ok/30 bg-ok-soft",
  bad: "border-bad/30 bg-bad-soft",
  warn: "border-warn/40 bg-warn-soft",
  info: "border-info/30 bg-info-soft",
  muted: "border-border bg-muted",
} as const;
const TEXT = { ok: "text-ok", bad: "text-bad", warn: "text-warn", info: "text-info", muted: "text-foreground" } as const;
const FILL = { ok: "bg-ok", bad: "bg-bad", warn: "bg-warn", info: "bg-info", muted: "bg-muted-foreground" } as const;

/**
 * The top of a run: the verdict word in Geist Pixel (the page's h1, so it is read first and "Skip to
 * content" lands on it), one sentence on whose problem it is, the counts, the reason, and the next
 * step on the right. Form and words carry the meaning as well as the colour: see `BandForm`.
 */
export function VerdictBand({
  outcome,
  form,
  word,
  kicker,
  counts,
  detail,
  reason,
  notes,
  actions,
  level = 1,
  className,
}: {
  outcome: OutcomeKey;
  form: BandForm;
  word: string;
  kicker: ReactNode;
  counts?: ReactNode;
  /** What the band knows beyond the counts, before the tester's own words: what the copy lacked, why a report was not accepted. */
  detail?: ReactNode;
  reason?: ReactNode;
  notes?: ReactNode;
  actions?: ReactNode;
  /** 1 on a run's page, where the verdict is the page's title; 2 where several bands sit on one page. */
  level?: 1 | 2;
  className?: string;
}) {
  /** Nothing but the word and its sentence: they share one line, so the page's own first screen starts sooner. */
  const slim = !counts && !detail && !reason && form === "verdict";
  const o = OUTCOMES[outcome];
  const H = level === 1 ? "h1" : "h2";
  const id = useId();
  const tone = form === "untested" ? "muted" : form === "copy" ? "warn" : o.tone;
  const G = GLYPH[o.icon];
  const disc =
    o.icon === "live" ? (
      <span className="grid size-10 shrink-0 place-items-center" aria-hidden="true">
        <span className="live-ring" />
      </span>
    ) : form === "untested" ? (
      // Hollow and dashed: nothing was judged. The same ring as the comment's "untested" icon.
      <span className="grid size-10 shrink-0 place-items-center rounded-full border-2 border-dashed border-muted-foreground text-muted-foreground" aria-hidden="true">
        {G && o.icon !== "untested" ? <G className="size-4" strokeWidth={2.5} /> : null}
      </span>
    ) : form === "live" ? (
      <span className="grid size-10 shrink-0 place-items-center rounded-full border-2 border-muted-foreground text-muted-foreground" aria-hidden="true">
        {G ? <G className="size-5" strokeWidth={2.5} /> : null}
      </span>
    ) : (
      <span className={cn("grid size-10 shrink-0 place-items-center rounded-full text-background", FILL[tone])} aria-hidden="true">
        {G ? <G className="size-5" strokeWidth={3} /> : null}
      </span>
    );
  return (
    <section
      aria-labelledby={id}
      data-form={form}
      data-outcome={outcome}
      className={cn(
        "relative min-w-0 overflow-hidden rounded-xl",
        form === "untested" ? "border-2 border-dashed border-input bg-muted" : form === "live" && o.tone !== "info" ? "border border-border bg-card" : cn("border", SURFACE[tone]),
        // Forced colours drop the hatch and the filled disc: the forms keep apart by their borders instead.
        form === "copy" && "forced-colors:border-l-8 forced-colors:border-double",
        form === "verdict" && "forced-colors:border-2",
        className,
      )}
    >
      {form === "copy" && (
        // Hazard tape on the leading edge: the test copy got in the way, not the code.
        <span aria-hidden="true" className="absolute inset-y-0 left-0 w-2 bg-[repeating-linear-gradient(135deg,var(--color-warn)_0_5px,transparent_5px_10px)] sm:w-2.5" />
      )}
      <div className={cn("grid gap-x-8 gap-y-4 p-4 lg:grid-cols-[minmax(0,1fr)_auto]", slim ? "sm:px-5 sm:py-3.5 lg:items-center" : "sm:p-6", form === "copy" && "pl-6 sm:pl-9")}>
        <div className="min-w-0">
          <div className={cn("flex items-center gap-3", slim && "flex-wrap gap-y-1")}>
            {disc}
            <H id={id} className={cn("min-w-0 font-display text-display break-words", TEXT[tone])}>
              {word}
            </H>
            {slim && <p className="min-w-0 text-body text-foreground sm:ml-1">{kicker}</p>}
          </div>
          {!slim && <p className="mt-3 max-w-[68ch] text-body font-semibold text-foreground">{kicker}</p>}
          {counts && <p className="mt-1 max-w-[68ch] text-body text-foreground">{counts}</p>}
          {detail && <div className="mt-3 max-w-[72ch] space-y-2 text-body text-foreground">{detail}</div>}
          {reason && <p className="mt-3 max-w-[72ch] text-body break-words text-muted-foreground">{reason}</p>}
          {notes && <div className="mt-3 max-w-[72ch] space-y-1.5 text-small text-foreground">{notes}</div>}
        </div>
        {actions && <div className="flex flex-wrap items-start gap-2 max-sm:[&>*]:flex-1 lg:max-w-md lg:justify-end print:hidden">{actions}</div>}
      </div>
    </section>
  );
}

/**
 * A part of a page that starts closed and says what it holds: "27 passed checks". It opens for
 * printing, and a caller can open it (a link to something inside). `open` and `onOpenChange` make it
 * controlled; without them it keeps its own state.
 */
export function Fold({
  id,
  title,
  meta,
  open,
  defaultOpen = false,
  onOpenChange,
  className,
  children,
}: {
  id?: string;
  title: ReactNode;
  meta?: ReactNode;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  className?: string;
  children: ReactNode;
}) {
  const [own, setOwn] = useState(defaultOpen);
  const shown = open ?? own;
  return (
    <details
      ref={openForPrint}
      id={id}
      open={shown}
      onToggle={(e) => {
        const next = e.currentTarget.open;
        if (next === shown) return;
        if (open === undefined) setOwn(next);
        onOpenChange?.(next);
      }}
      className={cn("group min-w-0 scroll-mt-4 rounded-lg border border-border bg-card", className)}
    >
      <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2.5 rounded-lg px-4 py-2.5 text-body font-medium hover:bg-accent focus-visible:-outline-offset-2 [&::-webkit-details-marker]:hidden">
        <ChevronRight className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-90 motion-reduce:transition-none" aria-hidden="true" />
        <span className="min-w-0">{title}</span>
        {meta && <span className="ml-auto shrink-0 text-small font-normal text-muted-foreground">{meta}</span>}
      </summary>
      <div className="border-t border-border">{children}</div>
    </details>
  );
}

/** Folds that belong together, as one box with a line between them: a page's details in a place of their own. */
export function FoldGroup({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn("min-w-0 rounded-lg border border-border bg-card [&>details]:rounded-none [&>details]:border-0 [&>details+details]:border-t [&>details:first-child]:rounded-t-lg [&>details:last-child]:rounded-b-lg", className)}>{children}</div>;
}

/** Printing shows what is folded; afterwards the fold goes back to how it was. A ref, so it needs no effect. */
function openForPrint(el: HTMLDetailsElement | null) {
  if (!el) return;
  let was: boolean | null = null;
  const before = () => {
    was = el.open;
    el.open = true;
  };
  const after = () => {
    if (was !== null) el.open = was;
    was = null;
  };
  window.addEventListener("beforeprint", before);
  window.addEventListener("afterprint", after);
  return () => {
    window.removeEventListener("beforeprint", before);
    window.removeEventListener("afterprint", after);
  };
}
