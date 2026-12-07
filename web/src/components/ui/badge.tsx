import type { ReactNode } from "react";
import { cn } from "../../cn.ts";
import type { OutcomeTone } from "../../outcome.ts";

export type Tone = OutcomeTone;

/** Text, border and fill of a tone, for badges and inline marks: the tone on its soft fill (4.5:1 or more in both themes). */
export const toneClass: Record<Tone, string> = {
  ok: "text-ok border-ok/25 bg-ok-soft",
  bad: "text-bad border-bad/25 bg-bad-soft",
  warn: "text-warn border-warn/25 bg-warn-soft",
  info: "text-info border-info/25 bg-info-soft",
  muted: "text-muted-foreground border-border bg-muted",
};

/**
 * A short state next to a name: "in the recipe", "off on this instance". For how a run or PR
 * stands use OutcomeBadge, which takes its word from outcome.ts. `dot` marks something that changes now.
 */
export function Badge({ tone = "muted", children, dot, className }: { tone?: Tone; children: ReactNode; dot?: boolean; className?: string }) {
  return (
    <span className={cn("inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-label font-semibold whitespace-nowrap", toneClass[tone], className)}>
      {dot && <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-current motion-reduce:animate-none" aria-hidden="true" />}
      {children}
    </span>
  );
}
