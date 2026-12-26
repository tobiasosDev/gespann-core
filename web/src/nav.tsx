import type { MouseEvent, ReactNode } from "react";
import type { JobRow, ProjectRow, RunRow } from "./api.ts";
import { LOCKUP_MARK_TRANSFORM, LOCKUP_VIEWBOX, LOCKUP_WORDMARK_TRANSFORM, MARK_PATH, MARK_VIEWBOX, WORDMARK_PATH } from "./brand.ts";
import { cn } from "./cn.ts";
import { Badge, OutcomeBadge } from "./components/ui.tsx";
import { navigate } from "./live.ts";
import { outcomeOf } from "./outcome.ts";

/** Projects whose setup or newest run still changes, so their list keeps reloading. */
export function projectsBusy(d: { projects: ProjectRow[] }): boolean {
  return d.projects.some((p) => p.setup === "running" || p.setup === "queued" || p.last?.status === "running" || p.last?.status === "queued");
}

/** A project opens on Setup until it tests PRs, on Runs after that. */
export function landing(p: Pick<ProjectRow, "setup" | "active">): "runs" | "setup" {
  return p.setup === "ready" && p.active ? "runs" : "setup";
}

/** Props for an anchor that navigates inside the app on an unmodified left-click. */
export const internal = (to: string) => ({
  href: to,
  onClick: (e: MouseEvent) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    navigate(to);
  },
});

/** Plain links that stay inside the app. */
export function Link({ to, className, children, ...rest }: { to: string; className?: string; children: ReactNode; "aria-current"?: "page"; "aria-label"?: string; title?: string }) {
  return (
    <a {...internal(to)} className={className} {...rest}>
      {children}
    </a>
  );
}

export function Logo({ className }: { className?: string }) {
  return (
    <svg viewBox={MARK_VIEWBOX} className={cn("size-5 shrink-0", className)} aria-hidden="true">
      <path d={MARK_PATH} fill="currentColor" />
    </svg>
  );
}

export function Lockup({ className }: { className?: string }) {
  return (
    <svg viewBox={LOCKUP_VIEWBOX} className={cn("h-5 w-auto shrink-0", className)} role="img" aria-label="gespann">
      <path d={MARK_PATH} transform={LOCKUP_MARK_TRANSFORM} fill="currentColor" />
      <path d={WORDMARK_PATH} transform={LOCKUP_WORDMARK_TRANSFORM} fill="currentColor" />
    </svg>
  );
}

/** How a run stands, in the words of outcome.ts: Passed, Failed, Could not test, Merge conflict, Queued… */
export function RunStatus({ run, verdict }: { run: Pick<RunRow, "status" | "outcome" | "conflict" | "waitingForChecks">; verdict?: boolean }) {
  return <OutcomeBadge outcome={outcomeOf(run)} verdict={verdict} />;
}

export function ProjectStatus({ p }: { p: Pick<ProjectRow, "active" | "setup"> }) {
  if (p.active) return <Badge tone="ok">active</Badge>;
  if (p.setup === "running" || p.setup === "queued") return <Badge tone="info" dot>preparing</Badge>;
  if (p.setup === "failed") return <Badge tone="bad">setup failed</Badge>;
  if (p.setup === "ready") return <Badge tone="warn">paused</Badge>;
  return <Badge>setup</Badge>;
}

/** A setup or release job. Waiting, running and stopped jobs use the run words; a finished job is Done or Failed. */
export function JobStatus({ job }: { job: Pick<JobRow, "status"> }) {
  if (job.status === "done") return <Badge tone="ok">Done</Badge>;
  if (job.status === "failed") return <Badge tone="bad">Failed</Badge>;
  return <OutcomeBadge outcome={job.status} />;
}
