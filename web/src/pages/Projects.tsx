import { GitPullRequest, Plus, Search } from "lucide-react";
import { useState } from "react";
import { ago, changeLabel, type ProjectRow } from "../api.ts";
import { Button, Card, Empty, Input, Mono, Select } from "../components/ui.tsx";
import { navigate, useResource } from "../live.ts";
import { landing, Link, projectsBusy, ProjectStatus, RunStatus } from "../nav.tsx";
import { result } from "../runs.ts";

// One grid for the whole list: every row is a subgrid, so PR, verdict and time line up in the same column
// from the first row to the last. Phones: the repo takes its own line, PR, verdict and time sit below it.
const row = "col-span-full grid grid-cols-subgrid items-center gap-y-1.5 px-4";

/** Where a project stands, for the counts above the list and the "needs a look first" order. */
type Standing = "attention" | "running" | "off" | "good";
const STANDING: Standing[] = ["attention", "running", "off", "good"];
const LABEL: Record<Standing, string> = { attention: "Needs a look", running: "Running", off: "Not testing", good: "All good" };

function standing(p: ProjectRow): Standing {
  if (p.setup === "failed") return "attention";
  if (p.setup === "running" || p.setup === "queued" || p.last?.status === "running" || p.last?.status === "queued") return "running";
  if (!p.active) return "off";
  const r = p.last ? result(p.last) : null;
  return r === "fail" || r === "blocked" || r === "error" ? "attention" : "good";
}

type Sort = "attention" | "recent" | "name";
const tested = (p: ProjectRow) => (p.last ? Date.parse(p.last.started ?? p.last.created) : 0);
const SORT: Record<Sort, (a: ProjectRow, b: ProjectRow) => number> = {
  attention: (a, b) => STANDING.indexOf(standing(a)) - STANDING.indexOf(standing(b)) || tested(b) - tested(a) || a.repo.localeCompare(b.repo),
  recent: (a, b) => tested(b) - tested(a) || a.repo.localeCompare(b.repo),
  name: (a, b) => a.repo.localeCompare(b.repo),
};
/** Below this many projects everything fits on one screen, and search and sort would only be in the way. */
const TOOLS_FROM = 6;
const owner = (repo: string) => (repo.includes("/") ? repo.slice(0, repo.indexOf("/")) : "");

export function Projects() {
  const { data, error } = useResource<{ projects: ProjectRow[] }>("/projects", projectsBusy);
  const [q, setQ] = useState("");
  const [only, setOnly] = useState<Standing | null>(null);
  const [sort, setSort] = useState<Sort>("attention");
  const all = data?.projects ?? [];
  const search = q.trim().toLowerCase();
  const found = all.filter((p) => !search || p.repo.toLowerCase().includes(search));
  const count = (s: Standing) => found.filter((p) => standing(p) === s).length;
  const shown = found.filter((p) => !only || standing(p) === only).sort(SORT[sort]);
  // Repositories under more than one GitHub owner: one block per owner, so two `api` repos stay apart.
  const owners = [...new Set(all.map((p) => owner(p.repo)))].sort((a, b) => a.localeCompare(b));
  const grouped = owners.length > 1;
  const blocks = grouped ? owners.map((o) => ({ owner: o, projects: shown.filter((p) => owner(p.repo) === o) })).filter((b) => b.projects.length) : [{ owner: "", projects: shown }];

  return (
    <>
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-[1_1_12rem]">
          <h1 className="text-title font-semibold">Projects</h1>
          <p className="text-small text-muted-foreground">Every pull request is tested in a copy of your app.</p>
        </div>
        <Button onClick={() => navigate("/projects/new")}>
          <Plus className="size-4" /> Add project
        </Button>
      </div>
      {error && <p className="mb-3 text-bad">{error}</p>}
      {all.length >= TOOLS_FROM && (
        <div className="mb-3 flex flex-col gap-3">
          <div role="search" className="flex flex-wrap gap-2">
            <div className="relative min-w-0 flex-[1_1_12rem]">
              <Search aria-hidden="true" className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a repository" aria-label="Find a repository" className="h-11 pl-8 sm:h-9" />
            </div>
            <Select value={sort} onChange={(e) => setSort(e.target.value as Sort)} aria-label="Order" className="h-11 w-auto flex-[1_1_auto] sm:h-9 sm:flex-none">
              <option value="attention">Needs a look first</option>
              <option value="recent">Tested most recently</option>
              <option value="name">A to Z</option>
            </Select>
          </div>
          {/* Where the projects stand, at a glance; each count also filters the list. */}
          {/* Phones: one row that scrolls sideways instead of three rows of counts above the list. */}
          <div className="-mx-4 flex gap-2 overflow-x-auto px-4 sm:mx-0 sm:flex-wrap sm:px-0" role="group" aria-label="Show projects">
            <Button size="sm" variant={only === null ? "default" : "outline"} aria-pressed={only === null} className="h-11 shrink-0 sm:h-8" onClick={() => setOnly(null)}>
              All <span className="tabular-nums opacity-70">{found.length}</span>
            </Button>
            {STANDING.filter((s) => count(s) > 0 || only === s).map((s) => (
              <Button key={s} size="sm" variant={only === s ? "default" : "outline"} aria-pressed={only === s} className="h-11 shrink-0 sm:h-8" onClick={() => setOnly(only === s ? null : s)}>
                {s === "attention" && <span aria-hidden="true" className="size-2 rounded-full bg-bad" />}
                {s === "running" && <span aria-hidden="true" className="size-2 rounded-full bg-info" />}
                {LABEL[s]} <span className="tabular-nums opacity-70">{count(s)}</span>
              </Button>
            ))}
          </div>
        </div>
      )}
      <Card>
        {data && all.length === 0 && <Empty>No projects yet. Add a repository to start.</Empty>}
        {data && all.length > 0 && shown.length === 0 && (
          <Empty>
            No {only ? `project that is “${LABEL[only].toLowerCase()}”` : "repository"}
            {search && <> matches “{q.trim()}”</>}.{" "}
            <button
              type="button"
              className="cursor-pointer underline underline-offset-2 hover:text-foreground"
              onClick={() => {
                setQ("");
                setOnly(null);
              }}
            >
              Show all projects
            </button>
          </Empty>
        )}
        {shown.length > 0 && (
          <div className="grid grid-cols-[auto_auto_minmax(0,1fr)] gap-x-4 sm:grid-cols-[minmax(0,1fr)_auto_auto_auto] sm:gap-x-6">
            <div className={`${row} hidden border-b border-border py-2 text-small font-medium text-muted-foreground sm:grid`}>
              <span>Repository</span>
              <span>Last PR</span>
              <span>Verdict</span>
              <span className="text-right">Tested</span>
            </div>
            {blocks.map((b) => (
              <div key={b.owner} role="group" aria-label={grouped ? b.owner : undefined} className="col-span-full grid grid-cols-subgrid border-b border-border last:border-0">
                {grouped && (
                  <h2 className="col-span-full border-b border-border bg-muted/40 px-4 pt-3 pb-1.5 text-small font-semibold [overflow-wrap:anywhere] text-foreground/80">
                    {b.owner} <span className="ml-1 font-normal text-muted-foreground tabular-nums">{b.projects.length}</span>
                  </h2>
                )}
                {b.projects.map((p) => (
                  <Link key={p.id} to={`/projects/${p.id}/${landing(p)}`} title={p.repo} className={`${row} border-b border-border py-3 last:border-0 hover:bg-accent`}>
                    {/* A long name wraps instead of pushing the row wider than a phone. */}
                    <span className="col-span-full flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 sm:col-span-1">
                      <span className="min-w-0 font-medium [overflow-wrap:anywhere]">{grouped ? p.repo.slice(b.owner.length + 1) : p.repo}</span>
                      {/* Only what is not normal shows: a project that tests every PR needs no badge. */}
                      {!p.active && <ProjectStatus p={p} />}
                    </span>
                    {p.last ? (
                      <>
                        <span className="flex items-center gap-1.5 text-body text-muted-foreground">
                          <GitPullRequest className="size-3.5" />
                          <Mono className="tabular-nums">{changeLabel(p.last)}</Mono>
                        </span>
                        <span className="flex">
                          <RunStatus run={p.last} />
                        </span>
                        <span className="text-right text-body whitespace-nowrap text-muted-foreground">{ago(p.last.started ?? p.last.created)}</span>
                      </>
                    ) : (
                      <span className="col-span-3 text-body text-muted-foreground">No runs yet</span>
                    )}
                  </Link>
                ))}
              </div>
            ))}
          </div>
        )}
      </Card>
      {shown.length > 0 && shown.length < all.length && (
        <p className="mt-3 text-body text-muted-foreground" aria-live="polite">
          Showing {shown.length} of {all.length} projects.
        </p>
      )}
    </>
  );
}
