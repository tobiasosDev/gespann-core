import { Check, CircleDashed, Clock, GitCommitHorizontal, GitMerge, Hourglass, type LucideIcon, Minus, SkipForward, Square, X } from "lucide-react";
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

/** The outcome's glyph in its tone, e.g. in front of a check in the report. Read out as its word. */
export function OutcomeIcon({ outcome, className }: { outcome: OutcomeKey; className?: string }) {
  const o = OUTCOMES[outcome];
  if (o.icon === "live") return <span className={cn("live-ring", className)} role="img" aria-label={o.word} />;
  const G = GLYPH[o.icon];
  return <G className={cn("size-4 shrink-0", TEXT[o.tone], className)} role="img" aria-label={o.word} />;
}

/** How a run, PR or check stands, as a small pill: its word from outcome.ts and its tone. */
export function OutcomeBadge({ outcome, className }: { outcome: OutcomeKey; className?: string }) {
  const o = OUTCOMES[outcome];
  const G = o.icon === "live" ? null : GLYPH[o.icon];
  return (
    <Badge tone={o.tone} dot={outcome === "running"} className={cn(G && "pl-2", className)}>
      {G && <G className="size-3 shrink-0" strokeWidth={2.75} aria-hidden="true" />}
      <span title={o.means}>{o.word}</span>
    </Badge>
  );
}
