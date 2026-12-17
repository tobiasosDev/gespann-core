import { Plus } from "lucide-react";
import type { Overview as Data } from "../api.ts";
import { PageState } from "../components/states.tsx";
import { Badge, Button, Card, CardHeader, DataTable, EmptyState, PageHeader, PairTrend, Section, Segmented, StatTile } from "../components/ui.tsx";
import { navigate, useResource } from "../live.ts";
import { Link } from "../nav.tsx";

const PERIODS = ["4", "12", "26"] as const;
type Period = (typeof PERIODS)[number];
const fmt = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * What gespann found across every project the user can see, over the last weeks: real bugs, verdicts, FAILs not
 * fixed yet, the trend of real bugs against environment gaps, one row per project and the latest real bugs.
 * Counted as docs/measure.md says, from the same rules as each project's weekly report.
 */
export function Overview({ weeks }: { weeks: string | null }) {
  const period: Period = PERIODS.find((p) => p === weeks) ?? "12";
  const path = `/overview?weeks=${period}`;
  const { data: o } = useResource<Data>(path);
  const pick = (
    <Segmented<Period>
      label="Period"
      size="sm"
      options={PERIODS.map((p) => ({ value: p, label: `${p} weeks` }))}
      value={period}
      onChange={(p) => navigate(p === "12" ? "/overview" : `/overview?weeks=${p}`)}
    />
  );
  if (!o) {
    return (
      <>
        <PageHeader title="Overview" meta="What gespann found in your pull requests." actions={pick} />
        <PageState path={path} what="the overview" inline />
      </>
    );
  }
  const t = o.totals;
  const bad = t.verdicts.FAIL + t.verdicts.BLOCKED;
  const span = `${fmt(o.from)} – ${fmt(o.to)}`;
  return (
    <>
      <PageHeader
        title="Overview"
        meta={`What gespann found in ${plural(o.projects_counted, "project", "projects")}, ${span} (UTC). This week is still counting.`}
        actions={pick}
      />
      {o.projects_counted === 0 ? (
        <Card>
          <EmptyState
            title="No project yet"
            action={
              <Button onClick={() => navigate("/projects/new")}>
                <Plus className="size-4" /> Add project
              </Button>
            }
          >
            Add a repository. gespann tests each pull request in a copy of your app, and what it finds shows up here.
          </EmptyState>
        </Card>
      ) : t.verdicts.total === 0 ? (
        <Card>
          <EmptyState title={`No test ended in the last ${o.weeks} weeks`}>
            gespann tests a pull request when it is opened or pushed to. Open one on {o.projects_counted === 1 ? "your repository" : "one of your repositories"}, and the bugs it finds are counted here. Pick a longer period above to see older tests.
          </EmptyState>
        </Card>
      ) : (
        <>
          <div className="mb-6 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <StatTile label="Real bugs found" value={t.causes.real_bug} of={bad} note="of FAIL and BLOCKED; a later commit fixed each" />
            <StatTile label="PRs tested" value={t.prs} note={`in ${plural(o.by_project.filter((p) => p.verdicts.total).length, "project", "projects")}`} />
            <StatTile label="Verdicts" value={t.verdicts.total} note={`PASS ${t.verdicts.PASS}, FAIL ${t.verdicts.FAIL}, BLOCKED ${t.verdicts.BLOCKED}, SKIP ${t.verdicts.SKIP}`} />
            <StatTile label="Still failing" value={t.still_failing.verdicts} note={t.still_failing.verdicts ? `FAIL in ${plural(t.still_failing.prs, "PR", "PRs")}, no later run passed yet` : "every FAIL was fixed or passed on a rerun"} />
          </div>

          <Card className="mb-6">
            <CardHeader
              title="Real bugs and environment gaps per week"
              description={`Of ${plural(bad, "FAIL or BLOCKED verdict", "FAIL and BLOCKED verdicts")}: ${plural(t.causes.real_bug, "real bug", "real bugs")}, ${plural(t.causes.environment_gap, "environment gap", "environment gaps")} (the copy lacked data, a service or a key), ${bad - t.causes.real_bug - t.causes.environment_gap} other.`}
            />
            <div className="px-4 py-4">
              <PairTrend label="Real bugs and environment gaps per week" a="Real bugs" b="Environment gaps" points={o.by_week.map((w) => ({ key: w.week, label: fmt(w.week), a: w.causes.real_bug, b: w.causes.environment_gap }))} />
            </div>
          </Card>

          <Section level={2} title="By project" description="Open a project to see the verdicts behind its numbers, week by week." className="mb-6">
            <DataTable
              label="By project"
              rowKey={(p) => p.id}
              rows={o.by_project}
              columns={[
                {
                  key: "repo",
                  header: "Project",
                  primary: true,
                  cell: (p) => (
                    <Link to={`/projects/${p.id}/report`} className="break-words underline underline-offset-4">
                      {p.repo}
                    </Link>
                  ),
                },
                { key: "prs", header: "PRs tested", align: "right", cell: (p) => p.prs },
                { key: "verdicts", header: "Verdicts", align: "right", cell: (p) => p.verdicts.total },
                { key: "bugs", header: "Real bugs", align: "right", cell: (p) => `${p.causes.real_bug} / ${p.verdicts.FAIL + p.verdicts.BLOCKED}` },
                { key: "gaps", header: "Environment gaps", align: "right", cell: (p) => `${p.causes.environment_gap} / ${p.verdicts.FAIL + p.verdicts.BLOCKED}` },
                { key: "open", header: "Still failing", align: "right", cell: (p) => p.still_failing.verdicts },
              ]}
            />
          </Section>

          <Card className="mb-6">
            <CardHeader title="Latest real bugs" description={o.latest_bugs.length ? "The tester saw these fail, and a later commit of the same PR passed." : `No real bug found in the last ${o.weeks} weeks: no FAIL was followed by a fix that passed.`} />
            {o.latest_bugs.length > 0 && (
              <ul className="divide-y divide-border">
                {o.latest_bugs.map((b) => (
                  <li key={b.run}>
                    <Link to={b.url} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-4 py-2.5 hover:bg-accent">
                      <span className="font-mono text-small text-muted-foreground">#{b.pr}</span>
                      <span className="min-w-0 flex-1 basis-40 text-body sm:truncate">{b.title ?? `PR #${b.pr}`}</span>
                      <Badge tone="bad">Real bug</Badge>
                      <span className="basis-full text-small text-muted-foreground">
                        {b.project.repo} · {fmt(b.at.slice(0, 10))}
                        {b.expected ? ` · Expected: ${b.expected}` : ""}
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </>
      )}

      <p className="text-small text-muted-foreground">
        Weeks run Monday to Sunday (UTC). A real bug counts once a later commit of the PR passed; until then a FAIL is still failing. How the causes are counted:{" "}
        <a className="underline hover:text-foreground" href="https://github.com/tobiasosDev/gespann-core/blob/main/docs/measure.md" target="_blank" rel="noreferrer">
          docs/measure.md
        </a>
        .
      </p>
    </>
  );
}
