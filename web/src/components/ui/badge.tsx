import type { ReactNode } from "react";
import { cn } from "../../cn.ts";
import type { OutcomeTone } from "../../outcome.ts";

export type Tone = OutcomeTone;

/** Text and border colour of a tone, for badges and inline marks. Tokens only. */
export const toneClass: Record<Tone, string> = {
  ok: "text-ok border-ok/30 bg-ok/10",
  bad: "text-bad border-bad/30 bg-bad/10",
  warn: "text-warn border-warn/30 bg-warn/10",
  info: "text-info border-info/30 bg-info/10",
  muted: "text-muted-foreground border-border bg-muted",
};

/**
 * A short state next to a name: "in the recipe", "off on this instance". For how a run or PR
 * stands use OutcomeBadge, which takes its word from outcome.ts. `dot` marks something that changes now.
 */
export function Badge({ tone = "muted", children, dot, className }: { tone?: Tone; children: ReactNode; dot?: boolean; className?: string }) {
  return (
    <span className={cn("inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full border px-2.5 font-mono text-label font-medium whitespace-nowrap", toneClass[tone], className)}>
      {dot && <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-current motion-reduce:animate-none" aria-hidden="true" />}
      {children}
    </span>
  );
}
