import type { ReactNode } from "react";
import { cn } from "../../cn.ts";

/**
 * One number with its label and a line of context, in a row of tiles (a report's head). `of` shows it as a
 * count with its total (`3 / 20`), never as a bare percentage (docs/measure.md).
 */
export function StatTile({ label, value, of, note, className }: { label: ReactNode; value: number; of?: number; note: ReactNode; className?: string }) {
  return (
    <div className={cn("rounded-lg border border-border bg-card px-4 py-3", className)}>
      <div className="text-small text-muted-foreground">{label}</div>
      <div className="mt-1 text-title font-semibold tabular-nums">
        {value}
        {of !== undefined && <span className="text-body font-normal text-muted-foreground"> / {of}</span>}
      </div>
      <div className="mt-0.5 text-small text-muted-foreground">{note}</div>
    </div>
  );
}

export interface PairPoint {
  key: string;
  /** Short, under the column ("Nov 23"). */
  label: string;
  a: number;
  b: number;
}

/**
 * Two counts per period side by side, oldest left: a trend of A against B (real bugs against environment
 * gaps). A is a solid bar in `bad`, B a striped bar in `warn`, so they differ in shape and place, not only
 * in colour; the legend shows both marks. Screen readers get the same numbers as a table. Labels thin out
 * on phones so they never overlap.
 */
export function PairTrend({ label, a, b, points, className }: { label: string; a: string; b: string; points: PairPoint[]; className?: string }) {
  const max = Math.max(1, ...points.map((p) => Math.max(p.a, p.b)));
  const narrow = Math.max(1, Math.ceil(points.length / 6));
  const wide = Math.max(1, Math.ceil(points.length / 13));
  const last = points.length - 1;
  return (
    <figure className={cn("min-w-0", className)}>
      <figcaption className="mb-3 flex flex-wrap gap-x-5 gap-y-1 text-small text-muted-foreground" aria-hidden="true">
        <span className="flex items-center gap-2">
          <span className="size-3 rounded-sm bg-bad" />
          {a}
        </span>
        <span className="flex items-center gap-2">
          <span className="ui-stripes size-3 rounded-sm bg-warn" />
          {b}
        </span>
      </figcaption>
      <div aria-hidden="true">
        <div className="flex items-end gap-1 border-b border-border sm:gap-2">
          <div className="flex h-32 w-6 shrink-0 flex-col justify-between pb-0.5 text-right text-label text-muted-foreground tabular-nums">
            <span>{max}</span>
            <span>0</span>
          </div>
          {points.map((p) => (
            <div key={p.key} className="flex h-32 min-w-0 flex-1 items-end justify-center gap-px" title={`${p.label}: ${a} ${p.a}, ${b} ${p.b}`}>
              <div className="w-full max-w-3 rounded-t-sm bg-bad" style={{ height: p.a ? `${Math.max(4, (p.a / max) * 100)}%` : 0 }} />
              <div className="ui-stripes w-full max-w-3 rounded-t-sm bg-warn" style={{ height: p.b ? `${Math.max(4, (p.b / max) * 100)}%` : 0 }} />
            </div>
          ))}
        </div>
        <div className="flex gap-1 pt-1 sm:gap-2">
          <div className="w-6 shrink-0" />
          {points.map((p, i) => {
            const onNarrow = (last - i) % narrow === 0;
            const onWide = (last - i) % wide === 0;
            return (
              <div key={p.key} className="flex min-w-0 flex-1 justify-center overflow-visible">
                <span className={cn("text-label whitespace-nowrap text-muted-foreground", onNarrow ? (onWide ? "" : "sm:hidden") : onWide ? "hidden sm:inline" : "hidden")}>{p.label}</span>
              </div>
            );
          })}
        </div>
      </div>
      <table className="sr-only">
        <caption>{label}</caption>
        <thead>
          <tr>
            <th scope="col">Week</th>
            <th scope="col">{a}</th>
            <th scope="col">{b}</th>
          </tr>
        </thead>
        <tbody>
          {points.map((p) => (
            <tr key={p.key}>
              <th scope="row">{p.label}</th>
              <td>{p.a}</td>
              <td>{p.b}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}
