import { Check, CircleDashed, Clock, GitCommitHorizontal, GitMerge, Hourglass, type LucideIcon, Minus, SkipForward, Square, X } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../../cn.ts";
import { OUTCOMES, type OutcomeIcon as IconName, type OutcomeKey, type OutcomeTone } from "../../outcome.ts";
import { Badge } from "./badge.tsx";

export const GLYPH: Record<Exclude<IconName, "live">, LucideIcon> = {
  check: Check,
  cross: X,
  dash: Minus,
  skip: SkipForward,
  untested: CircleDashed,
  split: GitMerge,
  clock: Clock,
  hourglass: Hourglass,
  replaced: GitCommitHorizontal,
  stop: Square,
};

const TEXT: Record<OutcomeTone, string> = { ok: "text-ok", bad: "text-bad", warn: "text-warn", info: "text-info", muted: "text-muted-foreground" };
const FILL: Record<OutcomeTone, string> = { ok: "bg-ok", bad: "bg-bad", warn: "bg-warn", info: "bg-info", muted: "bg-muted-foreground" };
const TINT: Record<OutcomeTone, string> = { ok: "border-ok/30 bg-ok-soft", bad: "border-bad/30 bg-bad-soft", warn: "border-warn/30 bg-warn-soft", info: "border-info/30 bg-info-soft", muted: "border-border bg-muted" };

/** The outcome's glyph in its tone, e.g. in front of a check in the report. Read out as its word. */
export function OutcomeIcon({ outcome, className }: { outcome: OutcomeKey; className?: string }) {
  const o = OUTCOMES[outcome];
  if (o.icon === "live") return <span className={cn("live-ring", className)} role="img" aria-label={o.word} />;
  const G = GLYPH[o.icon];
  return <G className={cn("size-4 shrink-0", TEXT[o.tone], className)} role="img" aria-label={o.word} />;
}

/**
 * How a run, PR or check stands, as a small pill: its word from outcome.ts and its tone. `verdict` is the
 * large version beside a run's title: the glyph and the word in Geist Pixel on the tone's soft fill.
 */
export function OutcomeBadge({ outcome, children, verdict, className }: { outcome: OutcomeKey; children?: ReactNode; verdict?: boolean; className?: string }) {
  const o = OUTCOMES[outcome];
  if (verdict) {
    const G = o.icon === "live" ? null : GLYPH[o.icon];
    return (
      <span className={cn("inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border px-2.5 whitespace-nowrap", TINT[o.tone], TEXT[o.tone], className)} title={o.means}>
        {G ? <G className="size-4 shrink-0" strokeWidth={2.5} aria-hidden="true" /> : <span className="live-ring" aria-hidden="true" />}
        <span className="font-display text-title leading-none">{children ?? o.word}</span>
      </span>
    );
  }
  const G = o.icon === "live" ? null : GLYPH[o.icon];
  return (
    <Badge tone={o.tone} dot={outcome === "running"} className={cn(G && "pl-2", className)}>
      {G && <G className="size-3 shrink-0" strokeWidth={2.75} aria-hidden="true" />}
      <span title={o.means}>{children ?? o.word}</span>
    </Badge>
  );
}

/**
 * The verdict itself, the one thing on a run that must be read first: a filled disc with the glyph
 * and the verdict in capitals (the only place capitals are used), with one sentence beside it.
 * Outcomes without a verdict (Could not test, Running) show their word in sentence case.
 */
export function VerdictMark({ outcome, children, size = "lg", className }: { outcome: OutcomeKey; children?: ReactNode; size?: "sm" | "lg"; className?: string }) {
  const o = OUTCOMES[outcome];
  const lg = size === "lg";
  const G = o.icon === "live" ? null : GLYPH[o.icon];
  return (
    <div className={cn("inline-flex max-w-full min-w-0 rounded-lg border", TINT[o.tone], lg ? "items-start gap-3 py-2 pr-4 pl-2" : "items-center gap-2 py-1 pr-3 pl-1", className)}>
      <span className={cn("grid shrink-0 place-items-center rounded-full text-background", FILL[o.tone], lg ? "size-9" : "size-6")} aria-hidden="true">
        {G ? <G className={lg ? "size-5" : "size-3.5"} strokeWidth={3} /> : <span className={cn("rounded-full bg-background", lg ? "size-2.5" : "size-2")} />}
      </span>
      <span className="min-w-0">
        <span className={cn("block font-display leading-tight", TEXT[o.tone], lg ? "text-title" : "text-body")}>{o.mark ?? o.word}</span>
        {(children ?? (lg ? o.means : null)) && <span className={cn("block text-muted-foreground", lg ? "text-small" : "text-label")}>{children ?? o.means}</span>}
      </span>
    </div>
  );
}
