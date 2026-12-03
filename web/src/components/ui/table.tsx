import type { ReactNode } from "react";
import { cn } from "../../cn.ts";

export interface Column<R> {
  key: string;
  /** The header; also the label in front of the value when the table folds into rows. */
  header: string;
  cell: (row: R) => ReactNode;
  align?: "left" | "right";
  /** The row's name: first in the folded row, in bold. One column per table. */
  primary?: boolean;
}

/**
 * Rows with the same columns. Where it has room (40rem of its own width, not the screen's) it is a
 * table; narrower, each row becomes a block with the primary cell on top and "header: value" lines
 * under it, so nothing scrolls sideways on a phone.
 */
export function DataTable<R>({ label, columns, rows, rowKey, empty, className }: { label: string; columns: Column<R>[]; rows: R[]; rowKey: (row: R) => string | number; empty?: ReactNode; className?: string }) {
  if (rows.length === 0 && empty) return <>{empty}</>;
  const primary = columns.find((c) => c.primary) ?? columns[0];
  const rest = columns.filter((c) => c !== primary);
  return (
    <div className={cn("@container min-w-0 overflow-hidden rounded-lg border border-border bg-card", className)}>
      <table className="hidden w-full text-body @min-[40rem]:table" aria-label={label}>
        <thead>
          <tr className="border-b border-border text-small text-muted-foreground">
            {columns.map((c) => (
              <th key={c.key} scope="col" className={cn("px-4 py-2.5 font-medium", c.align === "right" ? "text-right" : "text-left")}>
                {c.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {rows.map((r) => (
            <tr key={rowKey(r)}>
              {columns.map((c) => (
                <td key={c.key} className={cn("px-4 py-3 align-top", c.align === "right" && "text-right tabular-nums", c.primary && "font-medium")}>
                  {c.cell(r)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <ul className="divide-y divide-border @min-[40rem]:hidden" aria-label={label}>
        {rows.map((r) => (
          <li key={rowKey(r)} className="space-y-1 px-4 py-3">
            {primary && <div className="text-body font-medium break-words">{primary.cell(r)}</div>}
            {rest.length > 0 && (
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-small">
                {rest.map((c) => (
                  <div key={c.key} className="contents">
                    <dt className="text-muted-foreground">{c.header}</dt>
                    <dd className="min-w-0 break-words">{c.cell(r)}</dd>
                  </div>
                ))}
              </dl>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
