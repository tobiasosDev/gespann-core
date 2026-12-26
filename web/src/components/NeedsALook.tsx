import { ArrowUpRight, Check, ChevronDown, ShieldQuestion, Wrench } from "lucide-react";
import { useCallback, useState } from "react";
import { ago, type Attention, type AttentionItem, type AttentionKind } from "../api.ts";
import { usePath, useResource } from "../live.ts";
import { Link } from "../nav.tsx";
import { Button, cn, Loading, OutcomeIcon } from "./ui.tsx";

/**
 * Polls every 30 seconds, and every 4 while a run or setup is under way, so the list follows runs as they finish.
 * Not while the tab is hidden: every open tab shows the sidebar, and for a lead something is nearly always busy.
 */
const always = () => true;
const busy = (d: Attention) => d.busy;

export function useAttention(on: boolean) {
  useResource<Attention>(on ? "/attention" : null, always, 30_000, true);
  return useResource<Attention>(on ? "/attention" : null, busy, 4000, true);
}

export const KIND_WORD: Record<AttentionKind, string> = { fail: "Failed", blocked: "Blocked", error: "Could not test", approval: "Waiting for approval", setup: "Setup failed" };
/** Each kind's colour as a status dot in the project list. */
export const KIND_TONE: Record<AttentionKind, "bad" | "warn" | "info" | "muted"> = { fail: "bad", setup: "bad", blocked: "warn", approval: "info", error: "muted" };
export const TONE_TEXT = { bad: "text-bad", warn: "text-warn", info: "text-info", muted: "text-muted-foreground" } as const;
/** The state's word in a row, short so the repository's name still fits in the 248 px sidebar; the full word is in the row's name. */
const ROW_WORD: Record<AttentionKind, string> = { fail: "Failed", blocked: "Blocked", error: "Not tested", approval: "Approve", setup: "Setup failed" };

export function KindIcon({ kind, className }: { kind: AttentionKind; className?: string }) {
  if (kind === "approval") return <ShieldQuestion className={cn("size-4 shrink-0 text-info", className)} role="img" aria-label={KIND_WORD.approval} />;
  if (kind === "setup") return <Wrench className={cn("size-4 shrink-0 text-bad", className)} role="img" aria-label={KIND_WORD.setup} />;
  return <OutcomeIcon outcome={kind} className={className} />;
}

/** At most this many rows until the user asks for the rest. */
const FIRST = 5;

const short = (at: string) => ago(at).replace(" ago", "");
const repoName = (repo: string) => repo.slice(repo.indexOf("/") + 1);

function href(i: AttentionItem): { to: string; external?: boolean } {
  if (i.kind === "setup") return { to: `/projects/${i.project}/setup` };
  if (i.kind === "approval") return { to: `https://github.com/${i.repo}/pull/${i.pr}`, external: true };
  return { to: `/runs/${i.run}` };
}

function Row({ item, here }: { item: AttentionItem; here: boolean }) {
  const change = item.branch ?? (item.pr !== undefined ? `#${item.pr}` : null);
  const title = item.kind === "setup" ? "Setup failed" : item.title || (item.pr !== undefined ? `Pull request #${item.pr}` : item.branch ?? "");
  const { to, external } = href(item);
  const name = `${KIND_WORD[item.kind]}: ${title}, ${item.repo}${change ? ` ${change}` : ""}, ${ago(item.at)}${external ? ", opens GitHub" : ""}`;
  // The open run carries the bar of `ui-current` on its fill, like the open page in the sidebar.
  const cls = cn("relative flex gap-2.5 rounded-md px-2 py-2 transition-colors hover:bg-accent", here && "ui-current bg-accent");
  // The state as a word in the second line, not only as the icon's shape and colour; a failed setup says it in its title.
  const body = (
    <>
      <KindIcon kind={item.kind} className="mt-1" />
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline gap-2 text-small">
          <span className="min-w-0 flex-1 truncate font-medium text-foreground">{title}</span>
          <span className="shrink-0 text-muted-foreground tabular-nums">{short(item.at)}</span>
        </span>
        <span className="flex items-center gap-1.5 text-small text-muted-foreground">
          {item.kind !== "setup" && <span className={cn("shrink-0 font-medium", TONE_TEXT[KIND_TONE[item.kind]])}>{ROW_WORD[item.kind]}</span>}
          <span className="min-w-0 truncate">{repoName(item.repo)}</span>
          {change && item.kind !== "setup" && <span className="shrink-0">{change}</span>}
          {external && <ArrowUpRight className="size-3.5 shrink-0" aria-hidden="true" />}
        </span>
      </span>
    </>
  );
  return (
    <li>
      {external ? (
        <a href={to} target="_blank" rel="noreferrer" className={cls} aria-label={name} title={name}>
          {body}
        </a>
      ) : (
        <Link to={to} className={cls} aria-label={name} title={name} aria-current={here ? "page" : undefined}>
          {body}
        </Link>
      )}
    </li>
  );
}

/**
 * "Needs a look": the runs and projects that want a person now, across projects, newest first. The heading
 * sticks to the top or bottom edge of the sidebar while the list is scrolled out of view, so the count stays
 * in sight. The phone's top bar opens the drawer with focus on `<headingId>-jump`, the heading's button.
 */
export function NeedsALook({ data, error, retry, headingId }: { data: Attention | null; error: string | null; retry: () => void; headingId: string }) {
  const [all, setAll] = useState(false);
  const path = usePath();
  const openRun = Number(path.match(/^\/runs\/(\d+)$/)?.[1] ?? NaN);
  const total = data?.total ?? 0;
  const items = data ? (all ? data.items : data.items.slice(0, FIRST)) : [];
  const hidden = (data?.items.length ?? 0) - items.length;
  // Whether the list starts below the sidebar's bottom edge, so the heading waits there as a way down to it.
  const [below, setBelow] = useState(false);
  const watchBelow = useCallback((start: HTMLElement | null) => {
    if (!start || typeof IntersectionObserver === "undefined") return;
    let root = start.parentElement;
    while (root && !/auto|scroll/.test(getComputedStyle(root).overflowY)) root = root.parentElement;
    const io = new IntersectionObserver(([e]) => setBelow(!!e?.rootBounds && !e.isIntersecting && e.boundingClientRect.top >= e.rootBounds.bottom), { root });
    io.observe(start);
    return () => io.disconnect();
  }, []);
  // The heading sits beside the section, not in it: a sticky element only moves inside its parent, and it has
  // to reach the sidebar's edge while the whole list is out of view.
  return (
    <>
      {/*
        While the list is below the fold the heading waits at the sidebar's bottom edge as a way down: a line on top,
        the rows behind it fade out, and an arrow by the count. A click brings the list up.
      */}
      <h2
        id={headingId}
        className={cn(
          "sticky top-0 bottom-0 z-10 -mx-3 border-t bg-background px-3 text-small font-medium text-foreground",
          below ? "border-border before:pointer-events-none before:absolute before:inset-x-0 before:bottom-full before:h-6 before:bg-linear-to-t before:from-background" : "border-transparent",
        )}
      >
        <Button
          id={`${headingId}-jump`}
          variant="ghost"
          size={null}
          className="h-11 w-full justify-between px-2 text-small font-medium lg:h-9"
          title={below ? "Show the list" : undefined}
          onClick={() => document.getElementById(`${headingId}-list`)?.scrollIntoView({ block: "nearest" })}
        >
          Needs a look
          <span className="flex items-center gap-1">
            {total > 0 && <span className="tabular-nums">{total}</span>}
            {below && <ChevronDown className="size-4 text-muted-foreground" aria-hidden="true" />}
          </span>
        </Button>
      </h2>
      <div ref={watchBelow} aria-hidden="true" />
      <section id={`${headingId}-list`} aria-labelledby={headingId} className="scroll-mt-12">
      {!data && error !== null && (
        <div className="space-y-1 px-2 text-small text-muted-foreground">
          <p>Could not check what needs a look.</p>
          <Button variant="ghost" size="sm" className="-ml-3 text-foreground" onClick={retry}>
            Try again
          </Button>
        </div>
      )}
      {!data && error === null && <Loading lines={2} label="Loading what needs a look" className="px-2 pt-1" />}
      {data && total === 0 && (
        <p className="flex items-center gap-2 px-2 py-1 text-small text-muted-foreground">
          <Check className="size-4 shrink-0" aria-hidden="true" />
          Nothing right now.
        </p>
      )}
      {items.length > 0 && (
        <ul className="space-y-0.5">
          {items.map((i) => (
            <Row key={`${i.kind}-${i.project}-${i.run ?? i.pr ?? ""}`} item={i} here={i.run === openRun} />
          ))}
        </ul>
      )}
      {(hidden > 0 || all) && data && data.items.length > FIRST && (
        <Button variant="ghost" size="sm" className="mt-1 ml-0.5 text-muted-foreground hover:text-foreground" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? "Show fewer" : `Show ${hidden} more`}
        </Button>
      )}
      {all && data && total > data.items.length && <p className="px-2 pt-1 text-small text-muted-foreground">The newest {data.items.length} of {total}.</p>}
      </section>
    </>
  );
}
