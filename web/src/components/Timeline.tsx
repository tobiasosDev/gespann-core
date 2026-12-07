import type { RunSpan } from "../api.ts";
import { Card } from "./ui.tsx";

export function spanTime(ms: number | null) {
  if (ms === null) return "—";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export function Timeline({ spans }: { spans: RunSpan[] }) {
  if (!spans.length) return null;
  const points = spans.flatMap((s) => [s.started, s.ended]).filter((t): t is number => t !== null);
  const first = points.reduce((min, t) => Math.min(min, t), points[0] ?? 0);
  const width = Math.max(1, points.reduce((max, t) => Math.max(max, t), first) - first);
  const slow = spans.filter(s => s.elapsed_ms !== null).reduce<RunSpan | undefined>((a, b) => ((b.elapsed_ms ?? -1) > (a?.elapsed_ms ?? -1) ? b : a), undefined);
  return (
    <Card className="mb-4 min-w-0">
      <details>
        <summary className="min-h-11 cursor-pointer px-4 py-3 text-body font-medium focus-visible:-outline-offset-2">
          Run timeline
          {spans.some(s => s.phase === "Timing incomplete") && <span className="ml-2 text-small text-muted-foreground">Timing incomplete</span>}
          {slow && (
            <span className="ml-2 text-small font-normal text-muted-foreground">
              Longest: {slow.phase} · {spanTime(slow.elapsed_ms)}
            </span>
          )}
        </summary>
        <ol className="divide-y divide-border border-t border-border">
          {spans.filter(s => s.phase !== "Timing incomplete").map((s) => {
            const start = s.started ?? s.ended ?? first;
            const end = s.ended ?? start;
            return (
              <li
                key={s.id}
                className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 px-4 py-2 text-small sm:grid-cols-[minmax(9rem,2fr)_minmax(4rem,3fr)_6rem]"
              >
                <div className="min-w-0 break-words">
                  <span className="font-medium">{s.phase}</span>
                  {s.detail && <> · {s.detail}</>}
                  <div className="text-muted-foreground">
                    {s.attempt === 3 ? "Base comparison" : s.attempt === 2 ? "Retest" : s.attempt === 1 ? "First attempt" : "Run"} ·{" "}
                    {[s.outcome, s.ended === null ? "No end recorded" : s.started === null ? "Start unknown" : null].filter(Boolean).join(" · ")}
                    {s.cache && ` · Cache ${s.cache}`}
                  </div>
                </div>
                <div
                  aria-hidden="true"
                  className="relative col-span-2 row-start-2 h-1.5 overflow-hidden rounded-full bg-muted sm:col-span-1 sm:col-start-2 sm:row-start-auto"
                >
                  {(s.started !== null || s.ended !== null) && (
                    <div
                      className="absolute h-full min-w-px rounded-full bg-info"
                      style={{ left: `${Math.min(99.7, (100 * (start - first)) / width)}%`, width: `${(100 * Math.max(0, end - start)) / width}%` }}
                    />
                  )}
                </div>
                <span className="col-start-2 row-start-1 text-right tabular-nums sm:col-start-3 sm:row-start-auto">{spanTime(s.elapsed_ms)}</span>
              </li>
            );
          })}
        </ol>
      </details>
    </Card>
  );
}
