import { spanTime } from "../components/Timeline.tsx";
import { ChevronLeft, ChevronRight } from "lucide-react";
import type { Cause, Outcome, WeeklyReport } from "../api.ts";
import { PageState } from "../components/states.tsx";
import { Badge, Card, CardHeader, EmptyState, OutcomeIcon, PageHeader } from "../components/ui.tsx";
import { OUTCOMES as OUTCOME_WORDS, verdictKey } from "../outcome.ts";
import { useResource } from "../live.ts";
import { Link } from "../nav.tsx";

const DAY = 86_400_000;
const shift = (week: string, days: number) => new Date(Date.parse(`${week}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);
const fmt = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" });

const CAUSES: { id: Cause; label: string; one: string; tone: "bad" | "warn" | "info" | "muted"; about: string }[] = [
  { id: "real_bug", label: "Real bugs", one: "Real bug", tone: "bad", about: "a later commit of the PR passed" },
  { id: "environment_gap", label: "Environment gaps", one: "Environment gap", tone: "warn", about: "the copy lacked data, a service or a key" },
  { id: "false_alarm", label: "False alarms", one: "False alarm", tone: "info", about: "the same head passed on a rerun" },
  { id: "other", label: "Run broke", one: "Run broke", tone: "muted", about: "no valid verdict: timeout, crash" },
  { id: "unclear", label: "Not clear yet", one: "Not clear yet", tone: "muted", about: "no fix and no passing rerun yet" },
];
const OUTCOMES: { id: Outcome; tone: string }[] = [
  { id: "PASS", tone: "bg-ok" },
  { id: "FAIL", tone: "bg-bad" },
  { id: "BLOCKED", tone: "bg-warn" },
  { id: "SKIP", tone: "bg-muted-foreground/40" },
];
// The bar's parts are told apart by the gap between them and by the legend's glyphs, not only by colour.
const BAR: Record<(typeof CAUSES)[number]["tone"], string> = { bad: "bg-bad", warn: "bg-warn", info: "bg-info", muted: "bg-muted-foreground/40" };

function Tile({ label, value, of, note }: { label: string; value: number; of?: number; note: string }) {
  return (
    <div className="rounded-lg border border-border bg-card px-4 py-3">
      <div className="text-small text-muted-foreground">{label}</div>
      <div className="mt-1 text-title font-semibold tabular-nums">
        {value}
        {of !== undefined && <span className="text-body font-normal text-muted-foreground"> / {of}</span>}
      </div>
      <div className="mt-0.5 text-small text-muted-foreground">{note}</div>
    </div>
  );
}

/** A project's weekly report: what gespann tested and why tests failed, counted as docs/measure.md says. */
export function Report({ id, week }: { id: number; week: string | null }) {
  const path = `/projects/${id}/report${week ? `?week=${week}` : ""}`;
  const { data: r } = useResource<WeeklyReport>(path);
  if (!r) return <PageState path={path} what="the weekly report" />;
  const v = r.verdicts;
  const bad = v.FAIL + v.BLOCKED;
  const h = r.healed;
  const link = (w: string) => `/projects/${id}/report?week=${w}`;
  return (
    <>
      <PageHeader
        title="Weekly report"
        actions={
        <div className="flex items-center gap-1">
          <Link to={link(shift(r.week, -7))} className="rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground" aria-label="Week before" title="Week before">
            <ChevronLeft className="size-4" />
          </Link>
          <span className="min-w-40 text-center font-mono text-small">
            {fmt(r.week)} – {fmt(r.end)}
          </span>
          {r.partial ? (
            <span className="p-1.5 opacity-30" aria-hidden="true">
              <ChevronRight className="size-4" />
            </span>
          ) : (
            <Link to={link(shift(r.week, 7))} className="rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground" aria-label="Week after" title="Week after">
              <ChevronRight className="size-4" />
            </Link>
          )}
          {r.partial && <Badge tone="info">so far</Badge>}
        </div>
        }
      />

      {r.timing && <Card className="mb-6">
        <CardHeader title="Push to verdict" description={r.timing.samples ? `Median ${spanTime(r.timing.median_ms)} · p90 ${spanTime(r.timing.p90_ms)} · ${r.timing.samples} measured ${r.timing.samples === 1 ? "push" : "pushes"}` : "No measured pushes this week."} />
        {!!r.timing.slowest.length && <div className="px-4 py-3 text-small text-muted-foreground">Most time spent: {r.timing.slowest.map(s => `${s.phase} (${spanTime(s.ms)})`).join(" · ")}</div>}
      </Card>}
      {r.runs === 0 ? (
        <Card>
          <EmptyState title="No test ended this week">{r.merged ? `${r.merged} ${r.merged === 1 ? "PR was" : "PRs were"} merged. ` : ""}Tests run when a pull request is opened or pushed to; pick an earlier week with the arrows above.</EmptyState>
        </Card>
      ) : (
        <>
          <div className="mb-6 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Tile label="PRs tested" value={r.prs} note={`${r.merged} merged this week`} />
            <Tile label="Verdicts" value={v.total} note={`${r.errors + r.conflicts} more runs did not test`} />
            <Tile label="Real bugs found" value={r.causes.real_bug} of={bad} note="of FAIL and BLOCKED" />
            <Tile label="Gaps gespann fixed" value={h.fixed} of={h.tried} note={h.tried ? "of repairs tried" : "no repair needed"} />
          </div>

          <Card className="mb-6">
            <CardHeader title="Verdicts" description={`${r.runs} runs ended: ${v.total} with a verdict, ${r.errors} could not test, ${r.conflicts} had a merge conflict.`} />
            <div className="px-4 py-4">
              {v.total > 0 && (
                <div className="mb-3 flex h-2.5 gap-0.5 overflow-hidden rounded-full bg-muted" aria-hidden="true">
                  {OUTCOMES.map((o) => (v[o.id] ? <div key={o.id} className={o.tone} title={`${OUTCOME_WORDS[verdictKey(o.id)].word}: ${v[o.id]}`} style={{ width: `${(v[o.id] / v.total) * 100}%` }} /> : null))}
                </div>
              )}
              <div className="flex flex-wrap gap-x-6 gap-y-2 text-body">
                {OUTCOMES.map((o) => (
                  <span key={o.id} className="flex items-center gap-2">
                    <OutcomeIcon outcome={verdictKey(o.id)} className="size-3.5" />
                    <span className="font-mono text-small">{o.id}</span>
                    <span className="font-mono tabular-nums">{v[o.id]}</span>
                  </span>
                ))}
              </div>
            </div>
          </Card>

          <Card className="mb-6">
            <CardHeader
              title="Why tests failed or were blocked"
              description={bad ? `Each of the ${bad} FAIL and BLOCKED verdicts gets one cause, from its checks and the PR's later runs.` : "No FAIL or BLOCKED verdict this week."}
            />
            {bad > 0 && (
              <>
                <ul className="divide-y divide-border">
                  {CAUSES.map((c) => (
                    <li key={c.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 px-4 py-2.5 sm:grid-cols-[12rem_minmax(0,1fr)_auto]">
                      <span className="text-body font-medium">{c.label}</span>
                      <span className="order-3 col-span-2 flex h-1.5 overflow-hidden rounded-full bg-muted sm:order-none sm:col-span-1" aria-hidden="true">
                        <span className={BAR[c.tone]} style={{ width: `${(r.causes[c.id] / bad) * 100}%` }} />
                      </span>
                      <span className="text-right font-mono tabular-nums">
                        {r.causes[c.id]} / {bad}
                      </span>
                      <span className="order-4 col-span-2 text-small text-muted-foreground sm:col-span-3">{c.about}</span>
                    </li>
                  ))}
                </ul>
                <div className="border-t border-border">
                  <ul className="divide-y divide-border">
                    {r.items.map((i) => {
                      const cause = CAUSES.find((c) => c.id === i.cause);
                      return (
                        <li key={i.run}>
                          <Link to={`/runs/${i.run}`} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-4 py-2.5 hover:bg-accent">
                            <span className="font-mono text-small text-muted-foreground">#{i.pr}</span>
                            <span className="min-w-0 flex-1 basis-40 text-body sm:truncate">{i.title ?? `PR #${i.pr}`}</span>
                            <Badge tone={i.outcome === "FAIL" ? "bad" : "warn"}>{i.outcome}</Badge>
                            <Badge tone={cause?.tone ?? "muted"}>{cause?.one}</Badge>
                            <span className="basis-full text-small text-muted-foreground">{i.evidence}</span>
                          </Link>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              </>
            )}
          </Card>

          <Card className="mb-6">
            <CardHeader title="Gaps gespann fixed itself" description="When a check was blocked because the copy lacked something, gespann's repair added it and tested again." />
            <div className="px-4 py-4 text-body">
              {h.tried ? (
                <>
                  <p>
                    Fixed <span className="font-mono tabular-nums">{h.fixed}</span> of <span className="font-mono tabular-nums">{h.tried}</span> {h.tried === 1 ? "try" : "tries"}
                    {h.data ? `, ${h.data} with data set up for that run only` : ""}.
                  </p>
                  {h.fixed > 0 && (
                    <p className="mt-1 text-muted-foreground">
                      After the fix: PASS {h.after.PASS}, FAIL {h.after.FAIL}, BLOCKED {h.after.BLOCKED}, SKIP {h.after.SKIP}, could not test {h.after.error}.
                    </p>
                  )}
                </>
              ) : (
                <p className="text-muted-foreground">No repair this week.</p>
              )}
            </div>
          </Card>
        </>
      )}

      <p className="text-small text-muted-foreground">
        Acceptance time per PR is not measured: gespann does not see how long someone tests a PR by hand. Weeks run Monday to Sunday (UTC). How the causes are counted:{" "}
        <a className="underline hover:text-foreground" href="https://github.com/tobiasosDev/gespann-core/blob/main/docs/measure.md" target="_blank" rel="noreferrer">
          docs/measure.md
        </a>
        . The owner gets this report by mail every Monday (Settings → Mail).
      </p>
    </>
  );
}
