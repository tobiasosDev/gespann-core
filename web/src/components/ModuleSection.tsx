import { useState } from "react";
import { api, type SettingsButton, type SettingsRow, type SettingsSection } from "../api.ts";
import { moduleLink } from "../module-link.ts";
import { Rows, SettingsPane } from "./settings.tsx";
import { Badge, Button, cn, Input, LinkButton } from "./ui.tsx";

/** What a module action answers: leave for a URL (a checkout, a billing portal), show an error, or reload. */
type ActionResult = { redirect?: string; error?: string };

/** Runs a module action; true when it went through (no error). */
type Run = (action: string, body: unknown) => Promise<boolean>;
/** The lines that share one bordered box. */
type BoxRow = Extract<SettingsRow, { kind: "text" | "meter" | "button" | "number" | "field" }>;

/** A summary's or a table's button: it POSTs to its action, or opens its link (https: or mailto: only; anything else is not shown). */
function ActionButton({ b, busy, run }: { b: SettingsButton; busy: boolean; run: Run }) {
  const variant = b.primary ? "default" : b.danger ? "danger" : "outline";
  if (b.action) {
    const action = b.action;
    return (
      <Button variant={variant} disabled={busy} onClick={() => void run(action, {})}>
        {b.label}
      </Button>
    );
  }
  const href = moduleLink(b.href);
  if (!href) return null;
  return (
    <LinkButton variant={variant} href={href} {...(href.startsWith("https:") ? { target: "_blank", rel: "noreferrer" } : {})}>
      {b.label}
    </LinkButton>
  );
}

function Bar({ value, max, label }: { value: number; max: number; label: string }) {
  const pct = max > 0 ? Math.min(100, (value / max) * 100) : 0;
  return (
    <div className="h-1.5 overflow-hidden rounded-full bg-muted" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={max} aria-valuenow={Math.min(value, max)}>
      <div className={cn("h-full rounded-full", pct >= 100 ? "bg-warn" : "bg-info")} style={{ width: `${pct.toFixed(1)}%` }} />
    </div>
  );
}

function Summary({ row, busy, run }: { row: Extract<SettingsRow, { kind: "summary" }>; busy: boolean; run: Run }) {
  return (
    <div className="rounded-lg border border-border bg-card px-5 py-4">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
        <div className="min-w-0">
          <p className="text-title font-semibold">{row.title}</p>
          {row.text && <p className={cn("mt-0.5 text-body", row.tone === "bad" ? "text-bad" : row.tone === "warn" ? "text-warn" : "text-muted-foreground")}>{row.text}</p>}
        </div>
        {row.button && <ActionButton b={row.button} busy={busy} run={run} />}
      </div>
      {row.meter && (
        <div className="mt-4">
          <Bar value={row.meter.value} max={row.meter.max} label={row.meter.label} />
          <div className="mt-2 flex flex-wrap justify-between gap-x-4 text-small text-muted-foreground tabular-nums">
            <span>{row.meter.label}</span>
            {row.meter.aside && <span>{row.meter.aside}</span>}
          </div>
        </div>
      )}
    </div>
  );
}

function Table({ row, busy, run }: { row: Extract<SettingsRow, { kind: "table" }>; busy: boolean; run: Run }) {
  const align = (i: number) => (row.columns[i]?.align === "right" ? "text-right" : "text-left");
  const buttons = row.rows.some((r) => r.button);
  return (
    <div className="@container overflow-hidden rounded-lg border border-border bg-card focus-inset">
      {/* In a narrow section (a phone, a tablet beside the sidebars) each row becomes a block: the first cell, the others under their column's name, the button beside. */}
      <ul className="divide-y divide-border @min-[40rem]:hidden">
        {row.rows.map((r, i) => (
          <li key={i} className={cn("flex items-center justify-between gap-3 px-4 py-3", r.current && "bg-muted/60")}>
            <div className="min-w-0">
              <p className="font-medium">
                {r.cells[0]}
                {r.tag && <span className="ml-2 text-small font-normal text-info">{r.tag}</span>}
              </p>
              <p className="text-small text-muted-foreground tabular-nums">
                {r.cells.slice(1).map((cell, j) => (
                  <span key={j} className="mr-3 inline-block">
                    {row.columns[j + 1]?.label}: <span className="text-foreground">{cell}</span>
                  </span>
                ))}
              </p>
            </div>
            {r.button && <ActionButton b={r.button} busy={busy} run={run} />}
          </li>
        ))}
      </ul>
      <table className="hidden w-full text-body tabular-nums @min-[40rem]:table">
        <thead>
          <tr>
            {row.columns.map((c, i) => (
              <th key={i} scope="col" className={cn("whitespace-nowrap px-4 py-3 text-small font-normal text-muted-foreground", align(i))}>
                {c.label}
              </th>
            ))}
            {buttons && <th aria-hidden="true" />}
          </tr>
        </thead>
        <tbody>
          {row.rows.map((r, i) => (
            <tr key={i} className={cn("border-t border-border", r.current && "bg-muted/60")}>
              {r.cells.map((cell, j) => (
                <td key={j} className={cn("whitespace-nowrap px-4 py-3.5", align(j), j === 0 && "font-medium")}>
                  {cell}
                  {j === 0 && r.tag && <span className="ml-2 text-small font-normal text-info">{r.tag}</span>}
                </td>
              ))}
              {buttons && <td className="w-px whitespace-nowrap px-4 py-2.5 text-right">{r.button && <ActionButton b={r.button} busy={busy} run={run} />}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The section's lines in order: following box lines share one box; summaries and tables get their own; headings and notes stand free. */
function groups(rows: SettingsRow[]): (Exclude<SettingsRow, BoxRow> | BoxRow[])[] {
  const out: (Exclude<SettingsRow, BoxRow> | BoxRow[])[] = [];
  for (const row of rows) {
    if (row.kind === "text" || row.kind === "meter" || row.kind === "button" || row.kind === "number" || row.kind === "field") {
      const last = out.at(-1);
      if (Array.isArray(last)) last.push(row);
      else out.push([row]);
    } else out.push(row);
  }
  return out;
}

function Row({ row, busy, run }: { row: BoxRow; busy: boolean; run: Run }) {
  const saved = row.kind === "number" ? String(row.value) : "";
  const [value, setValue] = useState(saved);
  // A new value from the server replaces what is typed; the same value on the next poll leaves it alone.
  const [seen, setSeen] = useState(saved);
  if (seen !== saved) {
    setSeen(saved);
    setValue(saved);
  }
  if (row.kind === "text")
    return <p className={cn("text-body", row.tone === "muted" ? "text-muted-foreground" : row.tone === "warn" ? "text-warn" : row.tone === "bad" ? "text-bad" : undefined)}>{row.text}</p>;
  if (row.kind === "meter")
    return (
      <div className="space-y-1.5">
        <p className="text-body tabular-nums">{row.label}</p>
        <Bar value={row.value} max={row.max} label={row.label} />
      </div>
    );
  if (row.kind === "button")
    return (
      <div>
        <Button variant={row.primary ? "default" : row.danger ? "danger" : "outline"} disabled={busy} onClick={() => void run(row.action, {})}>
          {row.label}
        </Button>
      </div>
    );
  if (row.kind === "field")
    return (
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void run(row.action, { [row.name]: value.trim() }).then((ok) => ok && setValue(""));
        }}
      >
        <label className="grid min-w-0 flex-1 basis-64 gap-1.5 text-body">
          <span className="text-muted-foreground">{row.label}</span>
          <Input type={row.type ?? "text"} autoComplete="off" spellCheck={false} placeholder={row.placeholder} value={value} onChange={(e) => setValue(e.target.value)} required />
        </label>
        <Button type="submit" variant="outline" disabled={busy || !value.trim()}>
          {row.button}
        </Button>
      </form>
    );
  return (
    <form
      className="flex flex-wrap items-center gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        void run(row.action, { [row.name]: Number(value) });
      }}
    >
      <label className="flex items-center gap-2 text-body">
        <span className="text-muted-foreground">{row.label}</span>
        {row.prefix && <span>{row.prefix}</span>}
        <Input className="w-24 tabular-nums" type="number" inputMode="decimal" min={row.min} max={row.max} step={row.step ?? "any"} value={value} onChange={(e) => setValue(e.target.value)} required />
      </label>
      <Button type="submit" variant="outline" disabled={busy || value === String(row.value)}>
        {row.button}
      </Button>
    </form>
  );
}

/** A section the instance's server module adds to Settings (a plan and its usage, for example), opened as `/settings#<id>`. */
export function ModuleSection({ s, reload }: { s: SettingsSection; reload: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const run = async (action: string, body: unknown): Promise<boolean> => {
    // A module may only point its actions at the API: the same CSRF header and sign-in check guard them.
    if (!action.startsWith("/api/")) {
      setFailed(`not an API path: ${action}`);
      return false;
    }
    setBusy(true);
    setFailed(null);
    try {
      const r = await api<ActionResult>(action.slice(4), body);
      if (r.redirect) {
        location.href = r.redirect;
        return true;
      }
      // On an error the section stays as it is, so a value typed into a field can be corrected.
      if (r.error) setFailed(r.error);
      else await reload();
      setBusy(false);
      return !r.error;
    } catch (err) {
      setFailed((err as Error).message);
      setBusy(false);
      return false;
    }
  };
  const parts = groups(s.rows);
  return (
    <SettingsPane title={s.title} lead={s.description} action={s.badge && <Badge tone={s.badge.tone}>{s.badge.text}</Badge>}>
      <div>
        {parts.map((part, i) => {
          // A note sits close under the box before it, a box close under its heading; other parts keep a block's distance.
          const prev = parts[i - 1];
          const gap = i === 0 ? "" : !Array.isArray(part) && part.kind === "note" ? "mt-2.5" : prev && !Array.isArray(prev) && prev.kind === "heading" ? "mt-2.5" : "mt-6";
          const key = `${s.id}-${i}`;
          if (Array.isArray(part))
            return (
              <Rows key={key} className={gap}>
                <div className="space-y-3 px-4 py-4">
                  {part.map((row, j) => (
                    <Row key={`${key}-${j}`} row={row} busy={busy} run={run} />
                  ))}
                </div>
              </Rows>
            );
          if (part.kind === "summary")
            return (
              <div key={key} className={gap}>
                <Summary row={part} busy={busy} run={run} />
              </div>
            );
          if (part.kind === "table")
            return (
              <div key={key} className={gap}>
                <Table row={part} busy={busy} run={run} />
              </div>
            );
          if (part.kind === "heading")
            return (
              <h3 key={key} className={cn("text-body font-semibold", gap)}>
                {part.text}
              </h3>
            );
          return (
            <p key={key} className={cn("text-small text-muted-foreground", gap)}>
              {part.text}
            </p>
          );
        })}
        {failed && <p className="mt-3 text-body text-bad">{failed}</p>}
      </div>
    </SettingsPane>
  );
}
