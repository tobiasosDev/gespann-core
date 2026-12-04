import { Check, ChevronRight, Clapperboard, ExternalLink, type LucideIcon, Minus, Search, X } from "lucide-react";
import { type ReactNode, useState } from "react";
import { ago, api, attempt, changeLabel, duration, type RunRow, type RunsPage } from "../api.ts";
import { debounce, navigate, useResource } from "../live.ts";
import { Link, RunStatus } from "../nav.tsx";
import { type ClosedPr, counts, groupByPr, keepWithOlder, mergeRuns, type PrGroup, type PrState, result, type RunResult, total, usualSeconds } from "../runs.ts";
import { Button, Card, cn, EmptyState, ErrorState, Input, LinkButton, Loading, Mono, Notice, Select, Toolbar } from "./ui.tsx";

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

const SQUARE: Record<RunResult, string> = {
  pass: "bg-ok",
  fail: "bg-bad",
  blocked: "bg-warn",
  skip: "bg-muted-foreground/50",
  conflict: "bg-muted-foreground/25",
  error: "bg-bad/30",
  running: "border-2 border-info",
  queued: "border-2 border-muted-foreground/60",
  cancelled: "border border-muted-foreground/40",
};
/** The verdicts carry their badge's glyph inside the square, so they differ by shape and not only by colour. */
const GLYPH: Partial<Record<RunResult, LucideIcon>> = { pass: Check, fail: X, blocked: Minus };
const WORD: Record<RunResult, string> = { pass: "PASS", fail: "FAIL", blocked: "BLOCKED", skip: "SKIP", conflict: "merge conflict", error: "gespann error", running: "running", queued: "queued", cancelled: "cancelled" };

/** The PR's runs as squares, oldest on the left. Each opens its run. */
function History({ runs }: { runs: RunRow[] }) {
  const shown = [...runs].reverse();
  return (
    // Stops the click here so a square opens its own run, not the row's.
    <span className="flex w-32 flex-wrap items-center gap-1" onClick={(e) => e.stopPropagation()}>
      {shown.map((r) => {
        const res = result(r);
        const G = GLYPH[res];
        return (
          <Link key={r.id} to={`/runs/${r.id}`} className={cn("grid size-3 shrink-0 place-items-center rounded-[3px] text-card hover:opacity-70", SQUARE[res])} title={`${WORD[res]}, ${r.head.slice(0, 7)}, ${ago(r.started ?? r.created)}`} aria-label={`Run ${r.id}: ${WORD[res]}`}>
            {G && <G className="size-2.5" strokeWidth={4} aria-hidden="true" />}
          </Link>
        );
      })}
    </span>
  );
}

function Progress({ run, usual }: { run: RunRow; usual: number | null }) {
  if (run.status === "queued") return <span className="text-small text-muted-foreground sm:text-body">{run.waitingForChecks ? "Waiting for CI." : "Waiting for a sandbox."}</span>;
  // Never below zero, even when this device's clock trails the server's.
  const elapsed = run.started ? Math.max(0, (Date.now() - Date.parse(run.started)) / 1000) : 0;
  return (
    <div className="min-w-0">
      {usual && (
        <div className="h-1.5 overflow-hidden rounded-full bg-muted" role="progressbar" aria-label="Time used of a usual run" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(Math.min(100, (elapsed / usual) * 100))}>
          <div className="h-full rounded-full bg-info" style={{ width: `${Math.min(100, (elapsed / usual) * 100)}%` }} />
        </div>
      )}
      <div className="mt-1.5 flex flex-wrap justify-between gap-x-3 gap-y-0.5 text-small text-muted-foreground sm:text-body">
        <Mono className="whitespace-nowrap">{duration(run.started, null)}</Mono>
        {usual && <span>{usual < 60 ? "usually under a minute" : `usually about ${Math.round(usual / 60)} min`}</span>}
      </div>
    </div>
  );
}

const SECTION: Record<PrState, (n: number) => ReactNode> = {
  running: (n) => plural(n, "pull request"),
  attention: (n) => `${plural(n, "pull request")} whose latest run failed or was blocked`,
  error: (n) => `${plural(n, "pull request")} gespann broke off before the tester gave a verdict; open the run for the reason, then test again`,
  conflict: (n) => `${plural(n, "pull request")} not tested: ${n === 1 ? "it does" : "they do"} not merge onto the base until ${n === 1 ? "its" : "their"} agent updates the branch`,
  passing: (n) => plural(n, "pull request"),
  cancelled: (n) => `${plural(n, "pull request")} whose runs were all cancelled`,
  closed: (n) => `${plural(n, "pull request")} no longer open; ${n === 1 ? "its" : "their"} runs stay for reference`,
};
const TITLE: Record<PrState, string> = { running: "Running", attention: "Needs a look", error: "Could not test", conflict: "Merge conflict", passing: "Passing", cancelled: "Cancelled", closed: "Merged or closed" };

/**
 * `heading`: under a result filter every open PR lands in one section, named after the filter: "Needs a look"
 * would claim a PR still fails when only an older run of it did.
 */
function Section({ state, groups, heading }: { state: PrState; groups: PrGroup<RunRow>[]; heading?: string }) {
  if (groups.length === 0) return null;
  const named = heading !== undefined && state !== "closed";
  return (
    // Running PRs sit in the side panel on wide screens and in a strip above the table below that.
    <tbody className={state === "running" ? "hidden panel:table-row-group" : undefined}>
      <tr className="border-b border-border">
        <th colSpan={7} scope="colgroup" className="px-4 pt-4 pb-2 text-left font-semibold">
          {named ? heading : TITLE[state]} <span className="ml-1.5 font-normal text-muted-foreground">{named ? plural(groups.length, "pull request") : SECTION[state](groups.length)}</span>
        </th>
      </tr>
      {groups.map((g) => (
        <tr
          key={g.pr}
          className={cn("cursor-pointer border-b border-border last:border-0 hover:bg-accent", state === "closed" && "text-muted-foreground")}
          onClick={(e) => {
            // The title is a link that navigates itself; navigating here too would push the run page twice, so Back would need two steps.
            if ((e.target as HTMLElement).closest("a")) return;
            navigate(`/runs/${g.latest.id}`);
          }}
        >
          <td className="px-4 py-2.5">
            <RunStatus run={g.latest} />
          </td>
          <td className="w-full max-w-0 truncate px-4 py-2.5">
            {/* The title is the row's link, so keyboard users reach every row. */}
            <Link to={`/runs/${g.latest.id}`} className="hover:underline" aria-label={`${changeLabel(g.latest)} ${g.title ?? ""}, open the latest run`}>
              <Mono className="text-muted-foreground">{changeLabel(g.latest)}</Mono> {g.title}
            </Link>
            {g.latest.clip && (
              <span className="ml-2 text-muted-foreground" role="img" aria-label="Has a video of just the change" title="Has a video of just the change">
                <Clapperboard className="inline size-3.5 align-[-2px]" />
              </span>
            )}
            {state === "closed" && g.closed && <span className="ml-2 text-small">{g.closed}</span>}
          </td>
          <td className="px-4 py-2.5">
            <History runs={g.runs} />
          </td>
          {/* Commit is the first column to go: the run page shows it, and below 1536 px the title needs the room. */}
          <td className="hidden px-4 py-2.5 2xl:table-cell">
            <Mono>{g.latest.head.slice(0, 7)}</Mono>
          </td>
          <td className="hidden px-4 py-2.5 text-right font-mono text-small whitespace-nowrap text-muted-foreground md:table-cell">{duration(g.latest.started, g.latest.finished)}</td>
          <td className="px-4 py-2.5 text-right whitespace-nowrap text-muted-foreground">{ago(g.latest.started ?? g.latest.created)}</td>
          <td className="py-2.5 pr-3 text-right text-muted-foreground" aria-hidden="true">
            <ChevronRight className="inline size-4" />
          </td>
        </tr>
      ))}
    </tbody>
  );
}

/** The result filter's choices, what needs a look first. */
const FILTER_ORDER: RunResult[] = ["fail", "blocked", "error", "conflict", "pass", "skip", "running", "queued", "cancelled"];
/** Below this many runs the list fits on a screen or two, and the filters would only be in the way. */
const FILTER_FROM = 10;
const n = (x: number) => x.toLocaleString("en-US");
const pageBusy = (d: RunsPage) => d.runs.some((r) => r.status === "running" || r.status === "queued");

/**
 * The project's runs as one row per pull request, grouped by where each PR stands. `runs` are the newest
 * runs the project page polls; older ones and filtered ones come page by page from `/projects/:id/runs`,
 * and the footer says how many of how many are shown, so nothing drops off the list unnoticed.
 */
export function PrRuns({ projectId, runs: newest, counts: all, closed, header, branches }: { projectId: number; runs: RunRow[]; counts: Partial<Record<RunResult, number>>; closed: ClosedPr[]; header: ReactNode; branches?: boolean }) {
  const [want, setWant] = useState<RunResult | "">("");
  /** What the field shows, at once; `search` follows it once typing pauses, and only `search` asks the server. */
  const [q, setQ] = useState("");
  const [search, setSearch] = useState("");
  const [later] = useState(() => debounce((v: string) => setSearch(v.trim()), 250));
  /** Runs kept by "Show older runs", for the filter they were loaded under (keepWithOlder). */
  const [older, setOlder] = useState<{ key: string; runs: RunRow[]; more: boolean } | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const params = new URLSearchParams({ ...(want ? { result: want } : {}), ...(search ? { q: search } : {}) });
  const key = params.toString();
  const filtered = key !== "";
  const page = useResource<RunsPage>(filtered ? `/projects/${projectId}/runs?${key}` : null, pageBusy);
  // While the next filter loads, the last answer stays on screen (dimmed) instead of a blank "Loading…".
  const [shownPage, setShownPage] = useState<RunsPage | null>(null);
  if (filtered && page.data && page.data !== shownPage) setShownPage(page.data);
  if (!filtered && shownPage) setShownPage(null);
  const data = filtered ? (page.data ?? shownPage) : null;
  const stale = filtered && !page.data && !page.error;
  const failed = filtered && !page.data && !!page.error;
  const extra = older?.key === key ? older : null;
  const first = filtered ? (data?.runs ?? newest) : newest;
  const runs = extra ? mergeRuns(first, extra.runs) : first;
  // Counts follow the search but not the result filter, so each choice says how many runs it would show.
  const facets = filtered ? (data?.counts ?? all) : all;
  const matching = want ? (facets[want] ?? 0) : total(facets);
  const more = extra ? extra.more : filtered ? !!data?.more : total(all) > newest.length;

  const groups = groupByPr(runs, closed);
  const usual = usualSeconds(runs);
  const of = (s: PrState) => groups.filter((g) => g.state === s);
  const running = of("running");
  // One strip per running or queued run, not per PR: a new push can queue a run while the last one still runs.
  const live = runs.filter((r) => r.status === "running" || r.status === "queued");

  const loadOlder = async () => {
    const last = runs[runs.length - 1];
    if (!last) return;
    const at = key;
    const onScreen = runs;
    setLoading(true);
    setLoadError(null);
    const next = new URLSearchParams(params);
    next.set("before", String(last.id));
    next.set("limit", "100");
    const r = await attempt(api<RunsPage>(`/projects/${projectId}/runs?${next}`));
    setLoading(false);
    if (r.error !== undefined) setLoadError(r.error);
    else setOlder({ key: at, runs: keepWithOlder(onScreen, r.value.runs), more: r.value.more });
  };
  const type = (v: string) => {
    setQ(v);
    // An emptied field shows every run at once; there is nothing to wait for.
    if (v.trim() === "") {
      later.cancel();
      setSearch("");
    } else later(v);
  };
  const clear = () => {
    later.cancel();
    setWant("");
    setQ("");
    setSearch("");
  };
  const what = want ? `${PHONE[want].word.toLowerCase()} runs` : "runs";
  const heading = want ? `${PHONE[want].word} runs` : undefined;
  const typed = q.trim();
  // Typing has not paused yet, or the answer for what was typed is on its way.
  const busy = stale || typed !== search;

  return (
    <Card>
      {header}
      {(filtered || q !== "" || total(all) > FILTER_FROM) && (
        <Toolbar className="border-b border-border px-4 py-3">
          <div role="search" className="relative min-w-0 flex-1 basis-56">
            <Search aria-hidden="true" className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              type="search"
              value={q}
              onChange={(e) => type(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && later.now()}
              placeholder={branches ? "Branch name" : "PR number or title"}
              aria-label={branches ? "Find a branch" : "Find a pull request by number or title"}
              className="pl-8"
            />
          </div>
          <Select value={want} onChange={(e) => setWant(e.target.value as RunResult | "")} aria-label="Show runs that ended as" wrapperClassName="w-auto max-w-full grow sm:grow-0">
            <option value="">All results ({n(total(facets))})</option>
            {FILTER_ORDER.filter((r) => (facets[r] ?? 0) > 0 || r === want).map((r) => (
              <option key={r} value={r}>
                {PHONE[r].word} ({n(facets[r] ?? 0)})
              </option>
            ))}
          </Select>
        </Toolbar>
      )}
      {failed ? (
        <ErrorState className="m-4" status={page.status} detail={page.error} what="the runs for this search" onRetry={page.reload} />
      ) : runs.length === 0 ? (
        busy ? (
          <Loading lines={4} label="Loading runs" className="p-4" />
        ) : filtered ? (
          <EmptyState
            title={`No ${what} ${search ? `match “${search}”` : "yet"}`}
            action={
              <Button variant="outline" onClick={clear}>
                Show all runs
              </Button>
            }
          />
        ) : (
          <EmptyState title="No runs yet">Open or push to a pull request, and its run shows here.</EmptyState>
        )
      ) : (
        // Dimmed while the next search loads; the fade waits a moment, so a fast answer never flickers.
        <div aria-busy={busy || undefined} className={cn("transition-opacity motion-reduce:transition-none", busy && "opacity-50 delay-150")}>
          {live.map((r) => (
            <div key={r.id} className="hidden grid-cols-[auto_1fr_auto] items-center gap-x-4 gap-y-2 border-b border-border px-4 py-3 sm:grid panel:hidden md:grid-cols-[auto_minmax(0,1fr)_16rem_auto]">
              <RunStatus run={r} />
              <Link to={`/runs/${r.id}`} className="truncate hover:underline">
                <Mono className="text-muted-foreground">{changeLabel(r)}</Mono> {r.title}
              </Link>
              <div className="order-last col-span-3 md:order-none md:col-span-1">
                <Progress run={r} usual={usual} />
              </div>
              <Button size="sm" variant="outline" className="md:order-last" onClick={() => navigate(`/runs/${r.id}`)}>
                Open run
              </Button>
            </div>
          ))}
          <PhoneList groups={groups} live={live} usual={usual} heading={heading} />
          <div className="hidden overflow-x-auto sm:block">
            <table className="w-full text-body">
              <thead className="text-left text-small whitespace-nowrap text-muted-foreground">
                <tr className="border-b border-border">
                  <th className="w-28 px-4 py-2 font-medium">Latest</th>
                  <th className="px-4 py-2 font-medium">{runs.some((r) => r.branch) ? "Branch" : "Pull request"}</th>
                  <th className="w-36 px-4 py-2 font-medium">Runs, oldest first</th>
                  <th className="hidden w-24 px-4 py-2 font-medium 2xl:table-cell">Commit</th>
                  <th className="hidden w-24 px-4 py-2 text-right font-medium md:table-cell">Took</th>
                  <th className="w-24 px-4 py-2 text-right font-medium">When</th>
                  <th className="w-9" />
                </tr>
              </thead>
              <Section state="running" groups={running} heading={heading} />
              <Section state="attention" groups={of("attention")} heading={heading} />
              <Section state="error" groups={of("error")} heading={heading} />
              <Section state="conflict" groups={of("conflict")} heading={heading} />
              <Section state="passing" groups={of("passing")} heading={heading} />
              <Section state="cancelled" groups={of("cancelled")} heading={heading} />
              <Section state="closed" groups={of("closed")} heading={heading} />
            </table>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-border px-4 py-3 text-body text-muted-foreground">
            <p aria-live="polite">
              {busy
                ? `Looking for ${what}${typed ? ` matching “${typed}”` : ""}…`
                : `${more ? `Showing the newest ${n(runs.length)} of ${n(Math.max(matching, runs.length))} ${what}` : `All ${n(runs.length)} ${what}`}${search ? ` matching “${search}”` : ""}, in ${n(groups.length)} ${branches ? (groups.length === 1 ? "branch" : "branches") : groups.length === 1 ? "pull request" : "pull requests"}.`}
            </p>
            {more && !busy && (
              <Button variant="outline" className="w-full text-foreground sm:w-auto" disabled={loading} onClick={() => void loadOlder()}>
                {loading ? "Loading…" : "Show older runs"}
              </Button>
            )}
            {loadError && (
              <Notice
                tone="bad"
                className="basis-full"
                action={
                  <Button variant="outline" size="sm" disabled={loading} onClick={() => void loadOlder()}>
                    Try again
                  </Button>
                }
              >
                Older runs did not load: {loadError}
              </Notice>
            )}
          </div>
        </div>
      )}
    </Card>
  );
}

/** Phones: what the stripe and the word show per result. Neutral results get a grey that still reads on the card. */
const PHONE: Record<RunResult, { word: string; stripe: string; text: string }> = {
  pass: { word: "Passed", stripe: "bg-ok", text: "text-ok" },
  fail: { word: "Failed", stripe: "bg-bad", text: "text-bad" },
  blocked: { word: "Blocked", stripe: "bg-warn", text: "text-warn" },
  skip: { word: "Skipped", stripe: "bg-muted-foreground/70", text: "text-muted-foreground" },
  conflict: { word: "Merge conflict", stripe: "bg-muted-foreground/70", text: "text-muted-foreground" },
  // gespann broke off: not the PR's fault, but it needs a new test, so the stripe pulls more than grey and less than a FAIL.
  error: { word: "Error", stripe: "bg-bad/70", text: "text-foreground" },
  running: { word: "Running", stripe: "bg-info", text: "text-info" },
  queued: { word: "Queued", stripe: "bg-muted-foreground/70", text: "text-muted-foreground" },
  cancelled: { word: "Cancelled", stripe: "bg-muted-foreground/70", text: "text-muted-foreground" },
};
const DOT: Record<RunResult, string> = { ...SQUARE, running: "bg-info", queued: "bg-muted-foreground/60", cancelled: "bg-muted-foreground/30" };

/** "2", or "1, queued 1" when runs wait behind: a queued run is not running yet. */
function runningCount(live: RunRow[]): string {
  const queued = live.filter((r) => r.status === "queued").length;
  const running = live.length - queued;
  return queued === 0 ? String(running) : `${running}, queued ${queued}`;
}

/** Phones: what needs the developer comes first, what runs next, what is done last. */
const PHONE_ORDER: PrState[] = ["attention", "error", "conflict", "running", "passing", "cancelled", "closed"];

function PhoneRow({ run, group, usual, commit }: { run: RunRow; group: PrGroup<RunRow> | undefined; usual: number | null; commit?: boolean }) {
  const res = result(run);
  const look = PHONE[res];
  const done = !!group?.closed && res !== "running" && res !== "queued";
  // The group keeps a title an earlier run knew, so prefer it.
  const named = group?.title || run.title || null;
  const title = named ?? (run.branch ? `Branch ${run.branch}` : `Pull request #${run.pr}`);
  const live = res === "running" || res === "queued";
  const when = ago(run.started ?? run.created);
  // Running rows skip the squares: the other live run of the PR is the row next to it.
  const runs = !live && group && group.runs.length > 1 ? group.runs : null;
  // Oldest first, at most the last eight, so a long history never runs off the row.
  const history = runs ? [...runs].reverse() : [];
  const squares = history.slice(-8);
  const wait = run.status === "queued" ? (run.waitingForChecks ? "waiting for CI" : "waiting for a sandbox") : null;
  return (
    <li>
      <Link
        to={`/runs/${run.id}`}
        className="relative flex min-h-14 items-center gap-3 py-3 pr-4 pl-5 focus-visible:-outline-offset-2 active:bg-accent"
        aria-label={[
          title,
          look.word,
          named && changeLabel(run),
          commit && `commit ${run.head.slice(0, 7)}`,
          runs && `${plural(runs.length, "run")}: ${history.map((r) => PHONE[result(r)].word).join(", then ")}`,
          run.clip && "has a video of just the change",
          group?.closed,
          res === "running" ? `running for ${duration(run.started, null)}${usual ? `, usually about ${Math.max(1, Math.round(usual / 60))} min` : ""}` : when,
          wait,
        ]
          .filter(Boolean)
          .join(", ")}
      >
        <span aria-hidden="true" className={cn("absolute inset-y-3 left-0 w-1 rounded-r-full", look.stripe, done && "opacity-40")} />
        <div className="min-w-0 flex-1">
          <span className={cn("block leading-snug wrap-anywhere", done && "text-muted-foreground")}>{title}</span>
          <span className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-small whitespace-nowrap text-muted-foreground">
            <span className={cn("font-medium", done ? "text-muted-foreground" : look.text)}>{look.word}</span>
            {named && <span className="tabular-nums">{changeLabel(run)}</span>}
            {run.clip && <Clapperboard aria-hidden="true" className="size-3.5" />}
            {/* Two live runs of one PR: the commit tells the two pushes apart. */}
            {commit && <Mono>{run.head.slice(0, 7)}</Mono>}
            {/* Earlier runs as small squares, oldest first, so a fail that later passed stays visible. */}
            {runs && (
              <span className="flex items-center gap-1">
                {history.length > squares.length && <span className="mr-0.5">+{history.length - squares.length}</span>}
                {squares.map((r) => (
                  <span key={r.id} className={cn("size-2 rounded-[2px]", DOT[result(r)])} />
                ))}
              </span>
            )}
            {group?.closed && <span>{group.closed}</span>}
            {/* A running run shows its elapsed time under the bar instead. */}
            {res !== "running" && <span className="ml-auto">{when}</span>}
          </span>
          {live && (
            // The link's label already says this; the bar would only repeat it.
            <div className="mt-2" aria-hidden="true">
              <Progress run={run} usual={usual} />
            </div>
          )}
        </div>
        <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
      </Link>
    </li>
  );
}

/**
 * Phones only: one row per PR, each a single link over its whole width, so a tap opens the run once and
 * Back returns in one step. Running shows one row per running or queued run, like the strip on wider screens,
 * so a run that a newer push queued behind does not hide the one still running.
 */
function PhoneList({ groups, live, usual, heading }: { groups: PrGroup<RunRow>[]; live: RunRow[]; usual: number | null; heading?: string }) {
  return (
    // Clips the last row's press highlight to the card's rounded corners.
    <div className="overflow-hidden rounded-b-lg sm:hidden">
      {PHONE_ORDER.map((state) => {
        const shown = state === "running" ? [...live].sort((a, b) => Number(b.status === "running") - Number(a.status === "running")).map((r) => ({ run: r, group: groups.find((g) => g.pr === r.pr) })) : groups.filter((g) => g.state === state).map((g) => ({ run: g.latest, group: g }));
        if (shown.length === 0) return null;
        return (
          <section key={state} aria-label={heading !== undefined && state !== "closed" ? heading : TITLE[state]} className="border-t border-border first:border-t-0">
            <h3 className="px-4 pt-4 pb-1.5 text-small font-semibold text-foreground/80">
              {heading !== undefined && state !== "closed" ? heading : TITLE[state]} <span className="ml-1 font-normal text-muted-foreground tabular-nums">{state === "running" ? runningCount(live) : shown.length}</span>
            </h3>
            <ul className="divide-y divide-border">
              {shown.map(({ run, group }) => (
                <PhoneRow key={run.id} run={run} group={group} usual={usual} commit={state === "running" && live.filter((r) => r.pr === run.pr).length > 1} />
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

const LEGEND: { key: RunResult; label: string; bar: string; text: string }[] = [
  { key: "pass", label: "Passed", bar: "bg-ok", text: "text-ok" },
  { key: "fail", label: "Failed", bar: "bg-bad", text: "text-bad" },
  { key: "blocked", label: "Blocked", bar: "bg-warn", text: "text-warn" },
  { key: "skip", label: "Skipped", bar: "bg-muted-foreground/50", text: "text-muted-foreground" },
  { key: "conflict", label: "Merge conflict", bar: "bg-muted-foreground/25", text: "text-muted-foreground" },
  { key: "error", label: "gespann error", bar: "bg-bad/30", text: "text-muted-foreground" },
  { key: "running", label: "Running", bar: "bg-info", text: "text-info" },
  { key: "queued", label: "Queued", bar: "bg-muted-foreground/30", text: "text-muted-foreground" },
  { key: "cancelled", label: "Cancelled", bar: "bg-muted-foreground/20", text: "text-muted-foreground" },
];

/** Wide screens only: what runs right now and how the recent runs ended. */
export function RunsPanel({ runs, repo }: { runs: RunRow[]; repo: string }) {
  if (runs.length === 0) return null;
  const usual = usualSeconds(runs);
  const live = runs.filter((r) => r.status === "running" || r.status === "queued");
  const c = counts(runs);
  const shown = LEGEND.filter((l) => c[l.key] > 0);
  const oldest = runs[runs.length - 1];
  return (
    <aside className="hidden w-[380px] shrink-0 flex-col gap-5 panel:flex">
      {live.length > 0 && (
        <Card className="p-4">
          <h2 className="text-body font-semibold">Running now</h2>
          {live.map((r) => (
            <div key={r.id} className="mt-3 border-t border-border pt-3 first-of-type:border-0 first-of-type:pt-0">
              <p className="text-body leading-snug">
                <Mono className="text-muted-foreground">{changeLabel(r)}</Mono> {r.title}
              </p>
              <div className="mt-3">
                <Progress run={r} usual={usual} />
              </div>
              <div className="mt-3 flex gap-2">
                <Button size="sm" onClick={() => navigate(`/runs/${r.id}`)}>
                  Open run
                </Button>
                {!r.branch && (
                  <LinkButton size="sm" variant="outline" href={`https://github.com/${repo}/pull/${r.pr}`} target="_blank" rel="noreferrer">
                    Pull request <ExternalLink className="size-3.5" />
                  </LinkButton>
                )}
              </div>
            </div>
          ))}
        </Card>
      )}
      <Card className="p-4">
        <h2 className="text-body font-semibold">Last {plural(runs.length, "run")}</h2>
        <div className="mt-3 flex h-2.5 gap-0.5 overflow-hidden rounded-full" role="img" aria-label={shown.map((l) => `${c[l.key]} ${l.label.toLowerCase()}`).join(", ")}>
          {shown.map((l) => (
            <span key={l.key} className={l.bar} style={{ flex: c[l.key] }} />
          ))}
        </div>
        <dl className="mt-3 grid grid-cols-[1fr_auto] gap-y-1.5 text-body">
          {shown.map((l) => (
            <div key={l.key} className="contents">
              <dt className={cn("flex items-center gap-2", l.text)}>
                <span className={cn("size-2 rounded-full", l.bar)} />
                {l.label}
              </dt>
              <dd className="text-right font-mono">{c[l.key]}</dd>
            </div>
          ))}
        </dl>
        {oldest && <p className="mt-3 text-body text-muted-foreground">The oldest of them started {ago(oldest.started ?? oldest.created)}.</p>}
      </Card>
    </aside>
  );
}
